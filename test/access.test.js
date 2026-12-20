/**
 * Тест доступа: не-владелец и настройки анекдотов.
 * Запуск: node test/access.test.js
 */
const assert = require('node:assert');
const Module = require('module');

const state = { replies: [], jokesOpen: true, users: [111, 222] };

const orig = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === './ptero' || id.endsWith('src/ptero.js')) {
    return {
      getStats: async () => ({ ok: true, stats: { cpu: 5, memUsed: 1, memLimit: 2, diskUsed: 3, diskLimit: 4, uptimeSec: 100, state: 'running' } }),
      getQuery: async () => ({ ok: true, query: { players: 1, maxPlayers: 20, names: ['Steve'] } }),
      sendCommand: async () => ({ ok: true, status: 204 }),
      sendPower: async () => ({}),
      readLogTail: async () => ({ ok: false }),
      getApiUsage: () => ({ count: 0, limit: 300, remaining: 300, byEndpoint: {} }),
    };
  }
  if (id === 'node-telegram-bot-api') {
    class MockApi {
      sendMessage(p) { state.replies.push(p.text ?? ''); return Promise.resolve({ message_id: 1 }); }
      answerCallbackQuery() { return Promise.resolve({}); }
      deleteMessage() { return Promise.resolve({}); }
    }
    class MockBot {
      constructor() { this.api = new MockApi(); this.handlers = {}; }
      command() {}
      on(h, f) { this.handlers[h] = f; }
      catch() {}
      startPolling() { return new Promise(() => {}); }
    }
    return { Api: MockApi, Bot: MockBot };
  }
  return orig.apply(this, arguments);
};

process.env.BOT_TOKEN = '12345:dummy';
process.env.DATA_DIR = './data-test';

const { store } = require('../src/store.js');
const { createBot } = require('../src/bot.js');
const { registerHandlers } = require('../src/handlers.js');

const bot = createBot('12345:dummy');
const handlers = {};
bot.on = (h, f) => { handlers[h] = f; };
registerHandlers(bot);

const msgFn = (ctx) => handlers['message'](ctx);
const cbFn = (ctx) => handlers['callback_query'](ctx);
const mkCtx = (text, uid) => ({
  chat: { id: uid }, chatId: uid, from: { id: uid }, message: { text },
  reply: async (t) => { state.replies.push(t); return { message_id: 1 }; },
});

let passed = 0, failed = 0;
function check(name, cond) {
  cond ? passed++ : failed++;
  console.log((cond ? '  ✔ ' : '  ✘ ') + name);
  if (!cond) process.exitCode = 1;
}
async function test(name, fn) {
  console.log('\n▶ ' + name);
  try { await fn(); }
  catch (e) { failed++; process.exitCode = 1; console.log('  ✘ исключение: ' + e.message); }
}

(async () => {
  store.setOwner(111);
  store.addAllowedUsers([222]); // второй пользователь добавлен через /allow

  await test('доступ закрыт (по умолчанию): не-владелец получает понятный отказ на кнопки анекдотов', async () => {
    store.setJokesOpenToAll(false);
    state.replies.length = 0;
    await msgFn(mkCtx('🎭 Анекдоты', 222));
    check('меню показывает «закрыты владельцем»', state.replies.at(-1).includes('закрыты владельцем'));
    state.replies.length = 0;
    await msgFn(mkCtx('❌ Включить анекдоты', 222));
    check('тумблер: отказ вместо «Не понял»', state.replies.at(-1).includes('закрыты владельцем'));
    state.replies.length = 0;
    await msgFn(mkCtx('🎲 Анекдот сейчас', 222));
    check('тестовый прогон: отказ вместо «Не понял»', state.replies.at(-1).includes('закрыты владельцем'));
  });

  await test('доступ открыт: не-владелец пользуется настройками анекдотов', async () => {
    store.setJokesOpenToAll(true);
    state.replies.length = 0;
    await msgFn(mkCtx('🎭 Анекдоты', 222));
    check('меню анекдотов открылось', state.replies.at(-1).includes('Анекдоты в игровой чат'));
    state.replies.length = 0;
    store.saveJokes({ enabled: true }); // фиксируем исходное состояние
    await msgFn(mkCtx('❌ Включить анекдоты', 222));
    check('тумблер работает у не-владельца (выключил)', store.getJokes().enabled === false);
    await msgFn(mkCtx('✅ Включить анекдоты', 222));
    check('и обратно включил', store.getJokes().enabled === true);
    store.saveJokes({ enabled: true });
    await msgFn(mkCtx('🎨 Цвет ника: по умолч.', 222));
    check('палитра открылась у не-владельца', state.replies.at(-1).includes('Выберите цвет'));
    await cbFn({ callbackQuery: { id: 'c1', data: 'color:p:red', message: { chat: { id: 222 } } }, from: { id: 222 }, api: bot.api });
    check('цвет применён не-владельцем через палитру', store.getJokes().personaColor === 'red');
    state.replies.length = 0;
    await msgFn(mkCtx('📝 Промпты', 222));
    check('пул промптов доступен не-владельцу', state.replies.at(-1).includes('Пул промптов'));
  });

  await test('админ-меню всегда только для владельца (даже при открытом доступе)', async () => {
    state.replies.length = 0;
    await msgFn(mkCtx('🛡 Админ', 222));
    check('админ-меню не-владельцу закрыто', state.replies.at(-1).includes('только владельцу'));
    await msgFn(mkCtx('🔓 Доступ к анекдотам для всех', 222));
    check('тумблер админа не-владельцу недоступен', store.jokesOpenToAll() === true); // не сменился
  });

  await test('владелец не затронут', async () => {
    state.replies.length = 0;
    await msgFn(mkCtx('🎭 Анекдоты', 111));
    check('меню у владельца работает', state.replies.at(-1).includes('Анекдоты в игровой чат'));
  });

  console.log('\n══════════════════════════');
  console.log(`ИТОГО: ${passed} OK, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
