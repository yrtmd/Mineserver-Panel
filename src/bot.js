/**
 * Инициализация бота (long polling) — node-telegram-bot-api v2 (ctx-стиль).
 */
const { Bot } = require('node-telegram-bot-api');
const { log } = require('./log');

function createBot(token) {
  const bot = new Bot(token);
  bot.catch((err) => log.error('handler error:', err?.message ?? err));
  return bot;
}

module.exports = { createBot };
