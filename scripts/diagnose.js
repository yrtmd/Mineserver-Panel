/**
 * Диагностика YourControl API: проверяет ключ и варианты идентификатора
 * сервера по всем известным эндпоинтам. Запуск:
 *
 *   node scripts/diagnose.js
 *
 * Перед запуском заполните в .env:
 *   PTERO_KEY=ваш API-ключ (панель → Account → API)
 *   SERVER_ID=UUID сервера из URL панели (или оставьте пустым —
 *             тогда скрипт сам спросит список серверов через /api/client)
 *   PANEL_BASE=https://gcp.pterohost.com   (если панель по другому адресу — поправьте)
 */
require('dotenv').config();

const PANEL = process.env.PANEL_BASE || 'https://gcp.pterohost.com';
const KEY = process.env.PTERO_KEY || '';
const SERVER_ID = process.env.SERVER_ID || '';

const H = { Accept: 'application/json', Authorization: `Bearer ${KEY}` };

async function req(path) {
  const res = await fetch(`${PANEL}${path}`, { headers: H });
  let body = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) { try { body = await res.json(); } catch {} }
  else { try { body = (await res.text()).slice(0, 300); } catch {} }
  return { status: res.status, body, rate: res.headers.get('x-ratelimit-remaining') };
}

function line(label, r) {
  const short = JSON.stringify(r.body)?.slice(0, 200);
  console.log(`${r.status === 200 ? '✅' : r.status === 404 ? '❌' : '⚠️ '} [${r.status}] ${label}${r.rate != null ? ` (rate-remaining: ${r.rate})` : ''}`);
  if (r.status !== 200 && short && short !== 'undefined') console.log(`     ${short}`);
  return r;
}

(async () => {
  console.log(`Панель: ${PANEL}`);
  console.log(`Ключ:   ${KEY ? `${KEY.slice(0, 6)}…${KEY.slice(-4)} (длина ${KEY.length})` : 'НЕ ЗАДАН — заполните PTERO_KEY в .env'}\n`);
  if (!KEY) process.exit(1);

  // 1. Список серверов — заодно покажет правильный идентификатор
  const list = await req('/api/client');
  line('GET /api/client (список серверов)', list);
  const servers = list.body?.data ?? [];
  for (const s of servers) {
    const a = s.attributes ?? {};
    console.log(`     сервер: id=${a.identifier ?? a.uuid} | short=${(a.uuid ?? '').slice(0, 8)} | name="${a.name}"`);
  }

  // 2. Если SERVER_ID не задан — берём первый из списка
  const sid = SERVER_ID || servers[0]?.attributes?.identifier || servers[0]?.attributes?.uuid || '';
  console.log(`\nИдентификатор для теста: ${sid || 'НЕ НАЙДЕН'}\n`);
  if (!sid) process.exit(1);

  const enc = encodeURIComponent(sid);

  // 3. Эндпоинты YourControl developer-API
  line(`GET /api/client/servers/${sid}/developer/stats`, await req(`/api/client/servers/${enc}/developer/stats`));
  line(`GET /api/client/servers/${sid}/developer/query`, await req(`/api/client/servers/${enc}/developer/query`));

  // 4. Стандартные Pterodactyl-эндпоинты (power/command/webrtc)
  line(`GET /api/client/servers/${sid}/resources`, await req(`/api/client/servers/${enc}/resources`));
  line(`GET /api/client/servers/${sid}/files/contents?file=logs/latest.log`,
    await req(`/api/client/servers/${enc}/files/contents?file=${encodeURIComponent('logs/latest.log')}`));

  console.log('\nГотово. Если developer/* = 404, а resources = 200 — бот будет работать через fallback.');
  console.log('Если всё 404 — проверьте SERVER_ID (должен совпадать с identifier выше).');
})();
