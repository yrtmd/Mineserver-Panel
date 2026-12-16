/**
 * Статус-страница Pterohost (Uptime Kuma, открытый JSON) + алерты.
 */
const { config } = require('./config');
const { store } = require('./store');
const { esc } = require('./fmt');

/** Опрос статус-страницы: возвращает текст-сводку, шлёт алерты при диффе. */
async function pollStatusPage() {
  const cfgRes = await fetch(config.statusPage.configUrl);
  if (!cfgRes.ok) throw new Error(`HTTP ${cfgRes.status} (config)`);
  const cfg = await cfgRes.json();

  const hbRes = await fetch(config.statusPage.heartbeatUrl);
  if (!hbRes.ok) throw new Error(`HTTP ${hbRes.status} (heartbeat)`);
  const hb = await hbRes.json();

  const monitors = [];
  for (const group of cfg.publicGroupList ?? []) {
    for (const m of group.monitorList ?? []) {
      const list = hb.heartbeatList?.[String(m.id)] ?? [];
      const last = list[list.length - 1];
      let up24 = null;
      if (list.length) {
        const okCount = list.filter(x => x.status === 1).length;
        up24 = Math.round((okCount / list.length) * 100);
      }
      monitors.push({
        id: m.id,
        name: m.name,
        ok: last ? last.status === 1 : null,
        ping: last && last.status === 1 ? last.ping : null,
        up24,
      });
    }
  }

  const prev = store.runtime.kumaMonitors;
  store.runtime.kumaMonitors = monitors;

  if (prev) sendKumaAlerts(prev, monitors);

  return formatSummary(monitors);
}

function formatSummary(monitors) {
  const lines = [`<b>${config.statusPage.name} — статус сервисов</b>`];
  for (const m of monitors) {
    const icon = m.ok === null ? '⚪️' : (m.ok ? '🟢' : '🔴');
    const ping = m.ping != null ? ` · ${m.ping} мс` : '';
    const up = m.up24 != null ? ` · аптайм ${m.up24}%` : '';
    lines.push(`${icon} ${esc(m.name)}${ping}${up}`);
  }
  return lines.join('\n');
}

/** Алерты о падении/восстановлении сервисов (bit 4). */
function sendKumaAlerts(prev, now) {
  const prevById = Object.fromEntries(prev.map(m => [m.id, m.ok]));
  const msgs = [];
  for (const m of now) {
    const was = prevById[m.id];
    if (was == null || m.ok == null) continue;
    if (was && !m.ok) msgs.push(`🔴 <b>${esc(m.name)}</b> — недоступен`);
    if (!was && m.ok) msgs.push(`🟢 <b>${esc(m.name)}</b> — восстановлен`);
  }
  if (msgs.length) {
    const { sendSafe } = require('./monitor');
    store.chatsWith(4).forEach(chatId => sendSafe(chatId, msgs.join('\n')));
  }
}

module.exports = { pollStatusPage, formatSummary };
