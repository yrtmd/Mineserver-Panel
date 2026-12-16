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
    return {
      ok: res.ok,
      status: res.status,
      data,
      rateRemaining: Number(res.headers.get('x-ratelimit-remaining')) || null,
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

function mapStats(d) {
  return {
    cpu: num(d.cpu),
    memUsed: num(d.memory?.current),
    memLimit: num(d.memory?.limit),
    diskUsed: num(d.disk?.current),
    diskLimit: num(d.disk?.limit),
    rx: num(d.network?.rx_bytes),
    tx: num(d.network?.tx_bytes),
    uptimeSec: num(d.uptime),
    state: d.state ?? 'unknown',
  };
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

/** Стандартный Pterodactyl /resources. */
async function getResources() {
  const alt = await request('GET', `/api/client/servers/${panel.serverId}/resources`);
  if (!alt.ok) return alt;
  const a = alt.data?.attributes ?? {};
  return { ...alt, stats: mapStats({
    cpu: a.resources?.cpu_absolute,
    memory: { current: a.resources?.memory_bytes, limit: a.resources?.memory_limit_bytes },
    disk: { current: a.resources?.disk_bytes, limit: a.resources?.disk_limit_bytes },
    network: { rx_bytes: a.resources?.network_rx_bytes, tx_bytes: a.resources?.network_tx_bytes },
    uptime: a.resources?.uptime,
    state: a.current_state,
  }) };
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
  // (или "...players online" без ников). Vanilla/RCON-формат, понимается и модами.
  let names = [];
  let players = 0;
  let maxPlayers = 0;
  const listMatches = [...text.matchAll(/There are (\d+) of a max of (\d+) players online[:\s]*([^\n]*)/gi)];
  const last = listMatches[listMatches.length - 1];
  if (last) {
    players = Number(last[1]);
    maxPlayers = Number(last[2]);
    names = last[3].split(',').map(s => s.trim()).filter(s => s && s.toLowerCase() !== 'none');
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

/** Хвост файла лога. */
async function readLogTail() {
  const p = encodeURIComponent(config.log.file);
  const r = await request('GET', `/api/client/servers/${panel.serverId}/files/contents?file=${p}`);
  if (!r.ok) return r;
  const text = typeof r.data === 'string' ? r.data : '';
  return { ...r, text: text.length > config.log.tailBytes ? text.slice(-config.log.tailBytes) : text };
}

module.exports = { getStats, getQuery, sendPower, sendCommand, readLogTail };
