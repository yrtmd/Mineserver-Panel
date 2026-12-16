/**
 * Мониторинг: сбор метрик + уведомления о смене состояния и игроках.
 * Работа с Telegram — через Api-клиент (бот.токен), не через ctx.
 */
const { Api } = require('node-telegram-bot-api');
const { config } = require('./config');
const { store } = require('./store');
const { getStats, getQuery } = require('./ptero');
const { STATE_RU, esc } = require('./fmt');
const { log } = require('./log');

let apiClient = null;
function api() {
  if (!apiClient) apiClient = new Api(process.env.BOT_TOKEN ?? '');
  return apiClient;
}

/** Один цикл сбора. Возвращает { ok, point?, stats?, query?, error? }. */
async function collectOnce() {
  const s = await getStats();
  if (!s.ok) return { ok: false, error: s.error, status: s.status };
  const st = s.stats;

  // Игроки: если сервер запущен — шлём `list` в консоль, ответ появится
  // в логе, getQuery() прочитает его. На цикл — 1 запрос (+1 чтение лога).
  if (st.state === 'running') {
    const { sendCommand } = require('./ptero');
    await sendCommand('list').catch(() => {});
  }

  const q = await getQuery();
  const query = q.ok ? q.query : null;

  const point = {
    t: Math.floor(Date.now() / 1000),
    cpu: st.cpu,
    memPct: st.memLimit ? Math.round((st.memUsed / st.memLimit) * 100) : 0,
    memUsed: st.memUsed,
    memLimit: st.memLimit,
    diskPct: st.diskLimit ? Math.round((st.diskUsed / st.diskLimit) * 100) : 0,
    players: query?.players ?? 0,
    maxPlayers: query?.maxPlayers ?? 0,
    state: st.state,
    uptime: st.uptimeSec,
  };
  return { ok: true, point, stats: st, query };
}

/** Полный тик: сбор + история + уведомления + ожидания команд. */
let firstTickDone = false;

async function monitorTick() {
  const res = await collectOnce();
  if (!res.ok) {
    log.warn('monitorTick failed:', res.error);
    return null;
  }
  const { point, stats, query } = res;

  // Состояние и игроки сравниваются ДО записи истории: prev-значения
  // восстановим из последней точки истории (переживает рестарт контейнера).
  const prevPoint = store.getHistory().at(-1) ?? null;

  checkStateChange(stats.state, prevPoint);
  if (query) checkPlayerEvents(query);

  store.pushMetricPoint(point);
  if (!firstTickDone) {
    firstTickDone = true;
    log.info(`первый тик: state=${point.state}, cpu=${point.cpu}%, игроков=${point.players} — цикл мониторинга жив`);
  }
  await checkCommandWaits();

  return point;
}

/** Уведомление о смене state (bit 1).
 *  prevPoint — точка из истории: если бот перезапустился, берём
 *  предыдущее состояние оттуда, чтобы не пропустить смену. */
function checkStateChange(state, prevPoint) {
  const rt = store.runtime;
  let prev = rt.prevState;
  if (prev === null && prevPoint) prev = prevPoint.state;
  rt.prevState = state;
  if (prev === null || prev === state) return;

  const msg = prev === 'running' && state === 'offline' ? '🔴 Сервер остановлен'
    : prev === 'offline' && state === 'running' ? '🟢 Сервер запущен'
    : `⚡️ Состояние сервера: ${STATE_RU[state] ?? state} (было: ${STATE_RU[prev] ?? prev})`;

  log.info(`state: ${prev} -> ${state}`);
  store.chatsWith(1).forEach(chatId => sendSafe(chatId, msg));
}

/** Вход/выход игроков по диффу ников (bit 2). prevPlayers тоже
 *  восстанавливаем из истории — переживает рестарт бота. */
function checkPlayerEvents(query) {
  const rt = store.runtime;
  let prev = rt.prevPlayers;
  if (prev === null) {
    const lastPoint = store.getHistory().at(-1);
    // Из истории имён нет (только счётчик), но если счётчик совпадает с
    // текущим — скорее всего состав не менялся: не спамим «зашёл» всем.
    if (lastPoint && lastPoint.players === query.names.length) {
      rt.prevPlayers = query.names;
      return;
    }
  }
  rt.prevPlayers = query.names;
  if (prev === null) return;

  const prevSet = new Set(prev);
  const nowSet = new Set(query.names);
  const lines = [];
  for (const n of query.names) if (!prevSet.has(n)) lines.push(`🟢 <b>${esc(n)}</b> зашёл на сервер`);
  for (const n of prev) if (!nowSet.has(n)) lines.push(`⚫️ <b>${esc(n)}</b> вышел`);
  if (lines.length) {
    log.info(`players: ${lines.length} event(s)`);
    store.chatsWith(2).forEach(chatId => sendSafe(chatId, lines.join('\n')));
  }
}

/** Ожидания результатов команд (бэкап/TPS): читаем хвост лога. */
async function checkCommandWaits() {
  const { parseBackupResult, parseSparkTps, esc: e2 } = require('./fmt');
  const { readLogTail } = require('./ptero');

  for (const [chatId, wait] of store.runtime.commandWaits) {
    // TTL 10 минут
    if (Date.now() / 1000 - wait.startedAt > 600) {
      store.runtime.commandWaits.delete(chatId);
      sendSafe(chatId, `⌛️ Не дождался вывода (${wait.kind}) за 10 минут. Проверьте консоль в панели.`);
      continue;
    }
    const lr = await readLogTail({ withOffset: true });
    if (!lr.ok) continue;

    // Только строки, появившиеся ПОСЛЕ запуска команды (иначе найдём
    // результат прошлого бэкапа/TPS в старом хвосте лога).
    let newText = lr.text;
    if (wait.logOffset && lr.totalLength > wait.logOffset) {
      const cut = lr.text.length - (lr.totalLength - wait.logOffset);
      newText = cut > 0 ? lr.text.slice(cut) : lr.text;
    }

    if (wait.kind === 'backup') {
      const b = parseBackupResult(newText);
      if (b) {
        store.runtime.commandWaits.delete(chatId);
        const lines = ['💾 <b>Бэкап завершён</b>'];
        if (b.size) lines.push(`Размер нового бэкапа: <b>${e2(b.size)}</b>`);
        if (b.took) lines.push(`Время: ${e2(b.took)}`);
        sendSafe(chatId, lines.join('\n'));
      }
    } else if (wait.kind === 'tps') {
      const t = parseSparkTps(newText);
      if (t) {
        store.runtime.commandWaits.delete(chatId);
        const lines = ['🧮 <b>TPS сервера</b>'];
        if (t.tps) lines.push(`1м/5м/15м: <b>${t.tps.join(' / ')}</b>`);
        if (t.ms != null) lines.push(`Средний тик: ${t.ms} мс`);
        sendSafe(chatId, lines.join('\n'));
      }
    }
  }
}

/** Отправка, глотающая ошибки (заблокирован бот и т.п.).
 *  ВАЖНО: в node-telegram-bot-api v2 методы принимают ОДИН объект params:
 *  api.sendMessage({ chat_id, text, ... }), а не (chatId, text, opts). */
async function sendSafe(chatId, text) {
  try {
    await api().sendMessage({
      chat_id: Number(chatId),
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    // 403 = бот заблокирован пользователем — это норма, без стека
    if (e?.message?.includes('403')) {
      log.warn(`send ${chatId}: пользователь заблокировал бота`);
    } else {
      log.warn(`send ${chatId} failed:`, e?.message ?? e, '\n', e?.stack?.split('\n').slice(0, 4).join('\n'));
    }
  }
}

/** Фоновый цикл мониторинга. */
function monitorLoop() {
  const tick = async () => {
    try { await monitorTick(); }
    catch (e) { log.error('monitor loop:', e?.message ?? e); }
  };
  tick();
  setInterval(tick, config.monitor.pollIntervalSec * 1000);

  // Статус-страница Pterohost
  const { pollStatusPage } = require('./kuma');
  const kuma = async () => {
    try { await pollStatusPage(); }
    catch (e) { log.warn('kuma loop:', e?.message ?? e); }
  };
  kuma();
  setInterval(kuma, config.monitor.kumaIntervalSec * 1000);
}

module.exports = { collectOnce, monitorTick, monitorLoop, sendSafe };
