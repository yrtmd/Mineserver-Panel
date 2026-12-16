/**
 * Точка входа бота: запуск long polling, регистрация хендлеров,
 * фоновый цикл мониторинга.
 */
require('dotenv').config();
const { createBot } = require('./src/bot');
const { monitorLoop } = require('./src/monitor');
const { registerHandlers } = require('./src/handlers');
const { log } = require('./src/log');

async function main() {
  const token = process.env.BOT_TOKEN;
  if (!token) {
    console.error('BOT_TOKEN не задан (переменная окружения / .env)');
    process.exit(1);
  }

  const bot = createBot(token);
  registerHandlers(bot);

  await bot.startPolling(); // long polling, авто-рестарт при сетевых сбоях
  monitorLoop(bot);         // фоновый цикл, не ждём

  log.info('Бот запущен');
}

// Независимые сбои (сеть, API) не должны ронять процесс
process.on('unhandledRejection', (e) => log.error('unhandledRejection:', e?.message ?? e));
process.on('uncaughtException', (e) => log.error('uncaughtException:', e?.message ?? e));

main();
