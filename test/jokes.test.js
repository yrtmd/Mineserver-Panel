/**
 * Тесты анекдотов: модельная совместимость, judge, цвета, палитра.
 * Запуск: node test/jokes.test.js
 */
const assert = require('node:assert');
const Module = require('module');

// ---------- Моки ----------
const state = {
  replies: [],
  cmds: [],
  llmRequests: [],
  llmScript: [],
  stats: { cpu: 5, memUsed: 1e9, memLimit: 12e9, diskUsed: 8e9, diskLimit: 8e10, uptimeSec: 3600, state: 'running' },
  players: 2,
};

const orig = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === './ptero' || id.endsWith('src/ptero.js')) {
    return {
      getStats: async () => ({ ok: true, stats: state.stats }),
      getQuery: async () => ({ ok: true, query: { players: state.players, maxPlayers: 20, names: state.players ? ['Steve'] : [] } }),
      sendCommand: async (cmd) => { state.cmds.push(cmd); return { ok: true, status: 204 }; },
      sendPower: async () => ({}),
      readLogTail: async () => ({ ok: false }),
      getApiUsage: () => ({ count: 0, limit: 300, remaining: 300, byEndpoint: {} }),
    };
  }
  if (id === 'node-telegram-bot-api') {
    class MockApi {
      sendMessage(params) {
        assert(params && typeof params === 'object' && 'chat_id' in params && 'text' in params,
          'sendMessage обязан получать один объект {chat_id, text}');
        state.replies.push(params.text);
        return Promise.resolve({ message_id: 1 });
      }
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

global.fetch = async (url, opts = {}) => {
  if (String(url).includes('cometapi')) {
    const body = JSON.parse(opts.body);
    state.llmRequests.push({ temperature: body.temperature, maxTokens: body.max_tokens, model: body.model });
    const resp = state.llmScript.shift() ?? { content: 'Запасной анекдот.' };
    if (resp.error) return { ok: false, status: resp.status ?? 400, text: async () => JSON.stringify(resp.error) };
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: resp.content ?? '', reasoning_content: resp.reasoning }, finish_reason: resp.finish ?? 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: resp.out ?? 50 },
      }),
    };
  }
  throw new Error('неожиданный fetch: ' + url);
};

process.env.BOT_TOKEN = '12345:dummy';
process.env.DATA_DIR = './data-test';

const { store } = require('../src/store.js');
const { buildTellraw, MC_COLORS } = require('../src/jokes.js');
const { createBot } = require('../src/bot.js');
const { registerHandlers } = require('../src/handlers.js');

const bot = createBot('12345:dummy');
const handlers = {};
bot.on = (h, f) => { handlers[h] = f; };
registerHandlers(bot);

const msgFn = (ctx) => handlers['message'](ctx);
const cbFn = (ctx) => handlers['callback_query'](ctx);
const mkCtx = (text, uid = 111) => ({
  chat: { id: uid }, chatId: uid, from: { id: uid }, message: { text },
  reply: async (t, o) => { state.replies.push(t); state.lastKb = o?.reply_markup; return { message_id: 1 }; },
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
  store.saveJokes({ enabled: true, apiKey: 'test-key-123' });

  await test('buildTellraw: форматы с цветами и без', () => {
    const plain = JSON.parse(buildTellraw('Steve', 'Шутка').replace('tellraw @a ', ''));
    assert.deepStrictEqual(plain.with, ['Steve', 'Шутка']);
    const colored = JSON.parse(buildTellraw('Steve', 'Шутка', 'gold', 'white').replace('tellraw @a ', ''));
    assert.strictEqual(colored.with[0].color, 'gold');
    assert.strictEqual(colored.with[1].color, 'white');
    check('простой формат без цветов и объектный с цветами', true);
  });

  await test('generateText: temperature опускается для не поддерживающих моделей', async () => {
    state.llmScript = [
      { status: 400, error: { message: "Unsupported value: 'temperature' does not support 0.3" } },
      { content: 'Анекдот после ретрая.' },
    ];
    const { generateText } = require('../src/jokes.js');
    const r = await generateText('тест', { apiKey: 'k', model: 'm', temperature: 0.3 });
    assert.strictEqual(r.ok, true, 'ретрай должен succeed');
    assert.strictEqual(state.llmRequests.at(-1).temperature, undefined, 'ретрай без temperature');
    check('ретрай без temperature после 400', true);
  });

  await test('generateText: max_tokens по умолчанию 8000 (thinking-запас)', async () => {
    state.llmScript = [{ content: 'Анекдот.' }];
    const { generateText } = require('../src/jokes.js');
    await generateText('тест', { apiKey: 'k', model: 'm' });
    assert.strictEqual(state.llmRequests.at(-1).maxTokens, 8000);
    check('max_tokens 8000', true);
  });

  await test('sendJokeNow: нет игроков → LLM не вызывается', async () => {
    state.players = 0;
    const llmBefore = state.llmRequests.length;
    const { sendJokeNow } = require('../src/jokes.js');
    const r = await sendJokeNow();
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(state.llmRequests.length, llmBefore, 'LLM не должен был вызываться');
    check('skip без игроков, деньги не тратятся', true);
  });

  await test('sendJokeNow: сервер остановлен → LLM не вызывается', async () => {
    state.stats.state = 'offline';
    const llmBefore = state.llmRequests.length;
    const { sendJokeNow } = require('../src/jokes.js');
    const r = await sendJokeNow();
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(state.llmRequests.length, llmBefore);
    state.stats.state = 'running';
    check('skip при остановленном сервере', true);
  });

  await test('sendJokeNow: judge-режим без temperature у судьи', async () => {
    state.players = 3;
    store.saveJokes({ judgeMode: true });
    state.llmScript = [
      { content: '1. Первый вариант про крипперов и шахты\n2. Второй вариант про эндерменов и зелья\n3. Третий вариант про редстоун-схемы' },
      { content: '2' },
    ];
    const { sendJokeNow } = require('../src/jokes.js');
    const r = await sendJokeNow();
    assert.strictEqual(r.ok, true, 'judge-цикл должен succeed: ' + (r.error ?? ''));
    assert.strictEqual(r.joke.includes('эндерменов'), true);
    assert.strictEqual(state.llmRequests.at(-1).temperature, undefined, 'судья без temperature');
    assert.strictEqual(state.cmds.at(-1).startsWith('tellraw @a'), true);
    check('пачка + судья без temperature, tellraw ушёл', true);
    store.saveJokes({ judgeMode: false });
  });

  await test('палитра: inline-клавиатура без hex-кодов, цветные квадратики', async () => {
    state.replies.length = 0;
    await msgFn(mkCtx('🎨 Цвет ника: по умолч.'));
    const last = state.replies.at(-1); const lastKb = state.lastKb;
    const kbText = JSON.stringify(state.lastKb ?? {});
    check('нет hex-кодов в кнопках', !kbText.includes('#FFFFFF') && !kbText.includes('#AAAAAA'));
    check('цветные квадратики есть', kbText.includes('🟥') && kbText.includes('🟨'));
  });

  await test('callback color: объектный sendMessage (не падает с s.addEventListener)', async () => {
    state.replies.length = 0;
    await cbFn({ callbackQuery: { id: '1', data: 'color:p:gold', message: { chat: { id: 111 } } }, from: { id: 111 }, api: bot.api });
    assert.strictEqual(store.getJokes().personaColor, 'gold');
    check('цвет применён через callback без ошибок сериализации', true);
  });

  await test('callback back:jokes возвращает меню анекдотов', async () => {
    state.replies.length = 0;
    await cbFn({ callbackQuery: { id: '2', data: 'back:jokes', message: { chat: { id: 111 } } }, from: { id: 111 }, api: bot.api });
    check('меню анекдотов пришло', state.replies.at(-1).includes('Анекдоты в игровой чат'));
  });

  console.log('\n══════════════════════════');
  console.log(`ИТОГО: ${passed} OK, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);

  // helpers (hoisted usage)
  async function msgFn(ctx) { await handlers['message'](ctx); }
  async function cbFn(ctx) { await handlers['callback_query'](ctx); }
  function mkCtx(text, uid = 111) {
    return { chat: { id: uid }, chatId: uid, from: { id: uid }, message: { text },
      reply: async (t, o) => { state.replies.push(t); state.lastKb = o?.reply_markup; return { message_id: 1 }; } };
  }
})();
