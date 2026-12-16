/**
 * Статические настройки. Секреты (токены) — в переменных окружения,
 * см. .env.example / панель bothost.
 */
const config = {
  // Панель YourControl (Pterohost)
  panel: {
    baseUrl: 'https://gcp.pterohost.com',
    // UUID сервера из URL панели: https://gcp.pterohost.com/server/<UUID>
    // Задаётся в env (SERVER_ID), чтобы не светить его в публичном репозитории
    serverId: process.env.SERVER_ID || 'PUT_YOUR_SERVER_UUID_HERE',
  },

  // Статус-страница Pterohost (Uptime Kuma, открытый JSON)
  statusPage: {
    name: 'Pterohost',
    configUrl: 'https://status.pterohost.com/api/status-page/uptime',
    heartbeatUrl: 'https://status.pterohost.com/api/status-page/heartbeat/uptime',
    pageUrl: 'https://status.pterohost.com/status/uptime',
  },

  monitor: {
    // Период фонового опроса, сек. YourControl: 300 запросов/час на ключ.
    // 120 сек → 30 циклов/час × 2 запроса (stats+query) = 60 запросов/час.
    pollIntervalSec: 120,
    // Период опроса статус-страницы, сек
    kumaIntervalSec: 15 * 60,
    historyPoints: 360, // точек истории (1 точка = 1 опрос; 360 × 2 мин ≈ 12 ч)
  },

  commands: {
    tps: 'spark tps',
    backup: 'simplebackups backup start',
  },

  log: {
    file: 'logs/latest.log',
    tailBytes: 32 * 1024,
  },

  // Где хранить персистентные данные (на bothost — постоянный том,
  // смонтируйте /app/data как Volume в панели)
  dataDir: process.env.DATA_DIR || './data',
};

module.exports = { config };
