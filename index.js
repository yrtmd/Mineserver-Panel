/**
 * Точка входа бота: запуск long polling, регистрация хендлеров,
 * фоновый цикл мониторинга.
 */
require('dotenv').config();
const { createBot } = require('./src/bot');
const { monitorLoop } = require('./src/monitor');
const { registerHandlers } = require('./src/handlers');
const { createServer } = require('./src/web');
const { rescheduleJokes } = require('./src/jokes');
const { log } = require('./src/log');

async function main() {
  const token = process.env.BOT_TOKEN;
  if (!token) {
    console.error('BOT_TOKEN не задан (переменная окружения / .env)');
    process.exit(1);
  }

  const bot = createBot(token);
  registerHandlers(bot);

  // HTTP-сервер для Mini App (графики). Если WEBAPP_URL не задан —
  // кнопка Панель всё равно появится, но откроется заглушка; сервер
  // нужен в любом случае, чтобы bothost видел «живой» порт.
  createServer();

  // ВАЖНО: startPolling() резолвится только при ОСТАНОВКЕ бота — не await-ить,
  // иначе monitorLoop никогда не выполнится (уведомления и история не работают).
  bot.startPolling().catch(e => log.error('polling остановлен:', e?.message ?? e));
  monitorLoop();        // фоновый цикл мониторинга (не ждём)
  rescheduleJokes();    // планировщик анекдотов

  log.info('Бот запущен');
}

// Независимые сбои (сеть, API) не должны ронять процесс
process.on('unhandledRejection', (e) => log.error('unhandledRejection:', e?.message ?? e));
process.on('uncaughtException', (e) => log.error('uncaughtException:', e?.message ?? e));

main();
