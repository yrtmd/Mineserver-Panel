/**
 * Мини-вебсервер для Mini App: статика (webapp/) + JSON-эндпоинт метрик.
 *
 * Безопасность: /api/metrics требует валидный Telegram initData
 * (подпись HMAC-SHA256 ключом "WebAppData" от ботового токена) —
 * метрики видит только пользователь, открывший приложение из бота.
 * API-ключ YourControl наружу не отдаётся — только агрегаты.
 *
 * Зависимости: только node:http (встроенный).
 */
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { config } = require('./config');
const { store } = require('./store');
const { log } = require('./log');

const WEBAPP_DIR = path.join(__dirname, '..', 'webapp');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** Валидация initData из Telegram WebApp (официальный алгоритм). */
function validateInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) {
    log.warn('initData: нет hash');
    return null;
  }
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData')
    .update(process.env.BOT_TOKEN ?? '')
    .digest();
  const computed = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');

  // защита от подбора тайминга
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    // Подпись не совпала: почти всегда = BOT_TOKEN в env не тот, которым
    // Telegram подписал initData (бот пересоздавался в BotFather?).
    log.warn(`initData: подпись не совпала (hash=${hash.slice(0, 8)}…, computed=${computed.slice(0, 8)}…) — проверьте BOT_TOKEN`);
    return null;
  }

  // initData живёт недолго — не принимаем старше суток
  const authDate = Number(params.get('auth_date') ?? 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    log.warn(`initData: устарел (auth_date=${authDate})`);
    return null;
  }

  try { return JSON.parse(params.get('user') ?? 'null'); } catch { return null; }
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  // защита от path traversal
  const file = path.normalize(path.join(WEBAPP_DIR, rel));
  if (!file.startsWith(WEBAPP_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  });
}

/** Обзор из истории метрик для Mini App. */
function metricsPayload() {
  const hist = store.getHistory();
  const last = hist.at(-1) ?? null;
  const kuma = store.runtime.kumaMonitors ?? [];
  const waits = [...store.runtime.commandWaits.entries()]
    .map(([chatId, w]) => ({ chatId, kind: w.kind, startedAt: w.startedAt }));
  return {
    at: Math.floor(Date.now() / 1000),
    points: hist,           // [{t, cpu, memPct, memUsed, memLimit, diskPct, players, maxPlayers, state, uptime}]
    last,
    services: kuma.map(m => ({ name: m.name, ok: m.ok, ping: m.ping, up24: m.up24 })),
    waits,
  };
}

function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/metrics') {
      const user = validateInitData(url.searchParams.get('initData') ?? '');
      if (!user) return json(res, 401, { error: 'unauthorized' });
      if (!store.getAllowedUsers().includes(Number(user.id))) {
        return json(res, 403, { error: 'forbidden' });
      }
      return json(res, 200, metricsPayload());
    }

    return serveStatic(res, url.pathname);
  });

  const port = Number(process.env.PORT || 3000);
  // onlyListen: true — не стартуем автоматически (для тестов)
  if (process.env.WEB_AUTOSTART !== 'false') {
    server.listen(port, () => log.info(`Mini App server: http://0.0.0.0:${port}`));
  }
  return server;
}

module.exports = { createServer };
