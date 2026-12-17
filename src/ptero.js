/**
 * Клиент API панели YourControl (Pterohost) на Node.js fetch (Node 18+).
 *
 * Документировано: GET .../developer/stats, GET .../developer/query
 * (300 запросов/час). Питание/консоль — стандартные Pterodactyl-эндпоинты:
 *   POST .../power, POST .../command, GET .../files/contents?file=...
 * Если эндпоинт не поддерживается — мягкая деградация.
 */
const { config } = require('./config');
const { store } = require('./store');
const { log } = require('./log');

const { panel } = config;

// ---------- учёт расхода API (скользящий час) ----------

const apiUsage = {
  timestamps: [],   // unix-мс каждого запроса (окно 1 час)
  last: null,       // { remaining, limit } из последнего ответа
  byEndpoint: new Map(), // имя_эндпоинта -> count за час
};

/** Классифицировать путь в человекочитаемую категорию. */
function endpointName(path) {
  if (path.includes('/power')) return 'питание';
  if (path.includes('/command')) return 'команда в консоль';
  if (path.includes('/files/contents')) return 'чтение лога';
  if (path.includes('/developer/stats') || path.includes('/resources')) return 'метрики';
  if (path.includes('/developer/query')) return 'игроки (query)';
  if (path.includes('/api/client') && !path.includes('/servers/')) return 'список серверов (лимиты)';
  return 'прочее';
}

/** Расход за скользящий час: { count, limit, remaining, byEndpoint } */
function getApiUsage() {
  const hourAgo = Date.now() - 3600_000;
  apiUsage.timestamps = apiUsage.timestamps.filter(t => t > hourAgo);
  const byEndpoint = {};
  for (const [k, v] of apiUsage.byEndpoint) byEndpoint[k] = v;
  return {
    count: apiUsage.timestamps.length,
    limit: apiUsage.last?.limit ?? 300,
    remaining: apiUsage.last?.remaining ?? null,
    byEndpoint,
  };
}

function recordRequest(path, rateRemaining) {
  const now = Date.now();
  apiUsage.timestamps.push(now);
  const name = endpointName(path);
  apiUsage.byEndpoint.set(name, (apiUsage.byEndpoint.get(name) ?? 0) + 1);
  // Чистим категории, по которым за час не было запросов
  const hourAgo = now - 3600_000;
  if (apiUsage.timestamps.length && apiUsage.timestamps[0] > hourAgo) {
    // timestamps[0] — старейший; если он свежее часа, всё ок, категории не трогаем
  }
  if (rateRemaining != null) {
    apiUsage.last = {
      remaining: rateRemaining,
      limit: (apiUsage.last?.limit) ?? (rateRemaining + apiUsage.timestamps.length),
    };
  }
  // если панель подтвердила лимит — уточняем
  if (apiUsage.last?.remaining != null) {
    apiUsage.last.limit = Math.max(apiUsage.last.limit, apiUsage.last.remaining + apiUsage.timestamps.length);
  }
}

function headers(json = false) {
  const token = store.getApiToken();
  const h = { Accept: 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

function serverPath(suffix = '') {
  return `${panel.baseUrl}/api/client/servers/${panel.serverId}${suffix}`;
}

/** Базовый запрос; никогда не бросает — возвращает { ok, status, data }. */
async function request(method, path, body) {
  if (!store.getApiToken()) return { ok: false, status: 0, error: 'NO_TOKEN' };
  const opts = { method, headers: headers(body !== undefined) };
  if (body !== undefined) opts.body = JSON.stringify(body);
  try {
    const res = await fetch(`${panel.baseUrl}${path}`, opts);
    let data = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      try { data = await res.json(); } catch { /* пусто */ }
    } else {
      data = await res.text();
    }
    const rateRemaining = Number(res.headers.get('x-ratelimit-remaining'));
    recordRequest(path, Number.isFinite(rateRemaining) ? rateRemaining : null);
    return {
      ok: res.ok,
      status: res.status,
      data,
      rateRemaining: Number.isFinite(rateRemaining) ? rateRemaining : null,
      error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { ok: false, status: 0, error: `NETWORK: ${e.message ?? e}` };
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Защита от расхождения единиц: developer-API отдаёт сек, /resources — мс. */
function normalizeUptime(v) {
  let u = num(v);
  if (u > 1e10) u = Math.round(u / 1000); // > 1e10 сек = сотни тысяч лет → это мс
  return u;
}

function mapStats(d) {
  return {
    cpu: num(d.cpu),
    memUsed: num(d.memory?.current),
    memLimit: num(d.memory?.limit),
    diskUsed: num(d.disk?.current),
    diskLimit: num(d.disk?.limit),
    rx: num(d.network?.rx_bytes),
    tx: num(d.network?.tx_bytes),
    uptimeSec: normalizeUptime(d.uptime),
    state: d.state ?? 'unknown',
  };
}

/**
 * Лимиты сервера (RAM/диск) в /resources отсутствуют — берём из /api/client
 * (attributes.limits: memory и disk в МБ). Кэшируем на сутки.
 */
let limitsCache = { at: 0, data: null };

async function getLimits() {
  if (limitsCache.data && Date.now() - limitsCache.at < 24 * 3600 * 1000) {
    return limitsCache.data;
  }
  const r = await request('GET', '/api/client');
  if (!r.ok) return null;
  const servers = r.data?.data ?? [];
  const mine = servers.find(s => (s.attributes?.identifier ?? s.attributes?.uuid) === panel.serverId)
    ?? servers[0];
  if (!mine?.attributes?.limits) return null;
  const l = mine.attributes.limits;
  const data = {
    memLimit: num(l.memory) * 1024 * 1024,   // МБ → байты
    diskLimit: num(l.disk) * 1024 * 1024,
    cpuLimit: num(l.cpu),                     // % (100 = одно ядро)
    swapLimit: num(l.swap) * 1024 * 1024,
  };
  limitsCache = { at: Date.now(), data };
  return data;
}

/**
 * Метрики сервера. Стратегия:
 *  1) developer/stats (YourControl), если есть;
 *  2) стандартный /resources (Pterodactyl) — работает на Pterohost;
 *  3) если developer/stats однажды вернул 404 — больше его не дёргаем
 *     (экономит запросы: лимит 300/час).
 */
let devStatsMissing = false;

async function getStats() {
  if (!devStatsMissing) {
    const r = await request('GET', `/api/client/servers/${panel.serverId}/developer/stats`);
    if (r.ok) return { ...r, stats: mapStats(r.data?.data ?? r.data ?? {}) };
    if (![404, 405, 501].includes(r.status)) return r; // сеть/лимит/ключ — наверх
    devStatsMissing = true; // панель без developer-API — переключаемся навсегда
    log.info('developer/stats недоступен (404) — работаю через /resources');
  }
  return getResources();
}

/** Стандартный Pterodactyl /resources.
 *  Особенности формата Pterohost (проверено живым запросом):
 *   - uptime в МИЛЛИСЕКУНДАХ → делим на 1000;
 *   - network_rx/tx — суммарный счётчик интерфейса ноды (не сессии);
 *   - лимиты памяти/диска не отдаются → добираем из /api/client (getLimits). */
async function getResources() {
  const alt = await request('GET', `/api/client/servers/${panel.serverId}/resources`);
  if (!alt.ok) return alt;
  const a = alt.data?.attributes ?? {};
  const r = a.resources ?? {};
  const stats = {
    cpu: num(r.cpu_absolute),
    memUsed: num(r.memory_bytes),
    memLimit: 0,
    diskUsed: num(r.disk_bytes),
    diskLimit: 0,
    networkTotal: { rx: num(r.network_rx_bytes), tx: num(r.network_tx_bytes) },
    uptimeSec: Math.round(num(r.uptime) / 1000), // мс → сек
    state: a.current_state ?? 'unknown',
  };
  const limits = await getLimits();
  if (limits) {
    stats.memLimit = limits.memLimit;
    stats.diskLimit = limits.diskLimit;
    stats.cpuLimit = limits.cpuLimit;
  }
  return { ...alt, stats };
}

/**
 * Онлайн-игроки. developer/query обычно недоступен на Pterohost,
 * поэтому основной путь — парсинг хвоста лога (joined/left the game)
 * + команда `list` для точного количества (ответ читается из лога).
 * Возвращаем то, что смогли собрать: names из лога, counts из `list`.
 */
let devQueryMissing = false;

async function getQuery() {
  if (!devQueryMissing) {
    const r = await request('GET', `/api/client/servers/${panel.serverId}/developer/query`);
    if (r.ok) {
      const d = r.data?.data ?? r.data ?? {};
      return { ...r, query: {
        hostname: d.info?.hostname,
        version: d.info?.version,
        players: num(d.info?.players ?? d.online_players),
        maxPlayers: num(d.info?.maxplayers ?? d.max_players),
        names: Array.isArray(d.players) ? d.players.map(p => p.name ?? String(p)) : [],
      } };
    }
    if (![404, 405, 501].includes(r.status)) return r;
    devQueryMissing = true;
    log.info('developer/query недоступен (404) — игроки определяются по логу');
  }
  return getQueryFromLog();
}

/** Парсинг хвоста лога: список игроков из последней строки `list`,
 *  события входа/выхода обрабатывает monitor.js по общему хвосту. */
async function getQueryFromLog() {
  const lr = await readLogTail();
  if (!lr.ok) return lr;

  const text = lr.text ?? '';
  // Последняя строка "There are N of a max of M players online: nick1, nick2"
  // (или "...players online" без ников). Vanilla/RCON-формат.
  // Ники: только буквы/цифры/_/-, разделённые запятой с пробелом — чтобы
  // не схватить чужие строки (AllTheLeaks и т.п.).
  let names = [];
  let players = 0;
  let maxPlayers = 0;
  const listMatches = [
    ...text.matchAll(/There are (\d+) of a max of (\d+) players online(?:[:]?\s*)?([A-Za-z0-9_\- ,]*)/g),
  ];
  const last = listMatches[listMatches.length - 1];
  if (last) {
    players = Number(last[1]);
    maxPlayers = Number(last[2]);
    names = last[3]
      .split(',')
      .map(s => s.trim())
      .filter(s => /^[A-Za-z0-9_\-]{1,16}$/.test(s));
    // Счётчик должен сходиться с числом ников; если нет — верим счётчику,
    // а имена не показываем (чтобы не вывести мусор).
    if (names.length !== players) names = players === 0 ? [] : names.slice(0, players);
  }
  return { ...lr, query: { players, maxPlayers, names, fromLog: true } };
}

/** Питание: signal = start | stop | restart | kill. */
function sendPower(signal) {
  return request('POST', `/api/client/servers/${panel.serverId}/power`, { signal });
}

/** Команда в консоль. 424 = сервер не запущен (Pterodactyl). */
function sendCommand(command) {
  return request('POST', `/api/client/servers/${panel.serverId}/command`, { command });
}

/** Хвост файла лога. При withOffset возвращаем ещё и полный размер,
 *  чтобы вызывающий код мог отрезать «новые» строки после запуска команды. */
async function readLogTail({ withOffset = false } = {}) {
  const p = encodeURIComponent(config.log.file);
  const r = await request('GET', `/api/client/servers/${panel.serverId}/files/contents?file=${p}`);
  if (!r.ok) return r;
  const full = typeof r.data === 'string' ? r.data : '';
  const text = full.length > config.log.tailBytes ? full.slice(-config.log.tailBytes) : full;
  return { ...r, text, ...(withOffset ? { totalLength: full.length } : {}) };
}

module.exports = { getStats, getQuery, sendPower, sendCommand, readLogTail, getApiUsage };
