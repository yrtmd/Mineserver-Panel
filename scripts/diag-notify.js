/**
 * Диагностика уведомлений на хостинге. Запуск в консоли bothost (или SSH):
 *
 *   node scripts/diag-notify.js
 *
 * Проверяет по цепочке:
 *  1. BOT_TOKEN валиден (getMe)
 *  2. data/: кто владелец, кто в allowed, какие подписки (subs.json)
 *  3. Состояние сервера из истории (последняя точка)
 *  4. Отправка тестового сообщения владельцу (можно отменить флагом --no-send)
 */
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

const dataDir = process.env.DATA_DIR || './data';
const read = (name) => {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')); }
  catch (e) { return null; }
};

(async () => {
  const noSend = process.argv.includes('--no-send');

  // 1. Токен бота
  const token = process.env.BOT_TOKEN ?? '';
  console.log(`1) BOT_TOKEN: ${token ? `${token.slice(0, 8)}… (длина ${token.length})` : 'ОТСУТСТВУЕТ'}`);
  let botName = null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const j = await res.json();
    if (j.ok) { botName = j.result.username; console.log(`   ✅ getMe: @${botName} (id ${j.result.id})`); }
    else console.log(`   ❌ getMe: ${j.error_code} ${j.description}`);
  } catch (e) { console.log(`   ❌ getMe: ${e.message}`); }

  // 2. Персистентные данные
  const settings = read('settings.json');
  const subs = read('subs.json');
  const history = read('history.json');
  console.log(`\n2) ${dataDir}/:`);
  console.log(`   settings.json:`, settings ?? 'ОТСУТСТВУЕТ');
  console.log(`   subs.json:`, subs ?? 'ОТСУТСТВУЕТ  ← уведомления никому не отправятся!');
  console.log(`   история: ${history ? `${history.length} точек, последняя: state=${history.at(-1)?.state} t=${history.at(-1)?.t}` : 'ОТСУТСТВУЕТ'}`);

  if (!subs || Object.keys(subs).length === 0) {
    console.log('\n⇒ ВЫВОД: подписок нет. Откройте 🔔 Уведомления и включите кнопки (нажатие = ✅).');
    return;
  }

  // 3. Кому с битом 1 (старт/стоп)
  const chats1 = Object.entries(subs).filter(([, m]) => m & 1).map(([id]) => id);
  console.log(`\n3) Подписаны на старт/стоп (bit 1): ${chats1.join(', ') || 'НИКТО'}`);

  // 4. Тестовая отправка
  if (noSend || !botName) {
    console.log(`\n4) Отправка пропущена (${noSend ? '--no-send' : 'токен невалиден'}).`);
    return;
  }
  const target = Number(chats1[0]);
  console.log(`\n4) Шлю тестовое сообщение в чат ${target}…`);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text: '🔧 Тест уведомлений от diag-notify' }),
    });
    const j = await res.json();
    if (j.ok) console.log('   ✅ Доставлено. Цепочка работает — если «не приходят», смотрите, что state реально менялся (логи).');
    else console.log(`   ❌ Ошибка: ${j.error_code} ${j.description}`, j.parameters ?? '');
  } catch (e) { console.log(`   ❌ ${e.message}`); }
})();
