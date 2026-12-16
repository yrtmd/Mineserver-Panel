/**
 * Мониторинг: сбор метрик + уведомления о смене состояния и игроках.
 * Работа с Telegram — через Api-клиент (бот.токен), не через ctx.
 */
const { Api } = require('node-telegram-bot-api');
const { config } = require('./config');
const { store } = require('./store');
const { getStats, getQuery } = require('./ptero');
const { STATE_RU, esc } = require('./fmt');
const { widgetDataFrom } = require('./widget');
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

/** Полный тик: сбор + история + уведомления + виджеты + ожидания команд. */
async function monitorTick() {
  const res = await collectOnce();
  if (!res.ok) {
    log.warn('monitorTick failed:', res.error);
    return null;
  }
  const { point, stats, query } = res;
  store.pushMetricPoint(point);

  checkStateChange(stats.state);
  if (query) checkPlayerEvents(query);

  await checkCommandWaits();
  await refreshWidgets();

  return point;
}

/** Уведомление о смене state (bit 1). */
function checkStateChange(state) {
  const rt = store.runtime;
  const prev = rt.prevState;
  rt.prevState = state;
  if (prev === null || prev === state) return;

  const msg = prev === 'running' && state === 'offline' ? '🔴 Сервер остановлен'
    : prev === 'offline' && state === 'running' ? '🟢 Сервер запущен'
    : `⚡️ Состояние сервера: ${STATE_RU[state] ?? state} (было: ${STATE_RU[prev] ?? prev})`;

  store.chatsWith(1).forEach(chatId => sendSafe(chatId, msg));
}

/** Вход/выход игроков по диффу ников (bit 2). */
function checkPlayerEvents(query) {
  const rt = store.runtime;
  const prev = rt.prevPlayers;
  rt.prevPlayers = query.names;
  if (prev === null) return;

  const prevSet = new Set(prev);
  const nowSet = new Set(query.names);
  const lines = [];
  for (const n of query.names) if (!prevSet.has(n)) lines.push(`🟢 <b>${esc(n)}</b> зашёл на сервер`);
  for (const n of prev) if (!nowSet.has(n)) lines.push(`⚫️ <b>${esc(n)}</b> вышел`);
  if (lines.length) store.chatsWith(2).forEach(chatId => sendSafe(chatId, lines.join('\n')));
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
    const lr = await readLogTail();
    if (!lr.ok) continue;

    if (wait.kind === 'backup') {
      const b = parseBackupResult(lr.text);
      if (b) {
        store.runtime.commandWaits.delete(chatId);
        const lines = ['💾 <b>Бэкап завершён</b>'];
        if (b.size) lines.push(`Размер: <b>${e2(b.size)}</b>`);
        if (b.took) lines.push(`Время: ${e2(b.took)}`);
        sendSafe(chatId, lines.join('\n'));
      }
    } else if (wait.kind === 'tps') {
      const t = parseSparkTps(lr.text);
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

/** Обновить chat_data виджетов свежими данными. */
async function refreshWidgets() {
  const widgets = store.getWidgets();
  if (!Object.keys(widgets).length) return;
  const hist = store.getHistory();
  const data = widgetDataFrom(hist, hist.at(-1) ?? null, null);
  for (const [chatId, w] of Object.entries(widgets)) {
    try {
      await api().editMessageWidgetData({ chat_id: Number(chatId), message_id: w.messageId, chat_data: data });
    } catch (e) {
      const m = String(e?.message ?? e);
      if (!m.includes('not modified')) log.warn(`widget ${chatId}:`, m);
    }
  }
}

/** Отправка, глотающая ошибки (заблокирован бот и т.п.). */
async function sendSafe(chatId, text) {
  try {
    await api().sendMessage(chatId, text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    log.warn(`send ${chatId} failed:`, e?.message ?? e);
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
