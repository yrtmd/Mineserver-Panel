/**
 * Персистентное хранилище: JSON-файлы в dataDir (постоянный том bothost).
 *
 * Файлы:
 *   data/settings.json   — owner, allowed_users, ptero API-ключ
 *   data/subs.json       — { chatId: notifyBitmask }
 *   data/widgets.json    — { chatId: { messageId } }
 *   data/history.json    — массив точек метрик (периодически сбрасывается)
 *
 * Записи редкие (раз в 2 мин максимум), поэтому пишем целиком атомарно
 * (tmp + rename). Чтение — из кэша в памяти.
 */
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { log } = require('./log');

const dir = path.resolve(config.dataDir);
fs.mkdirSync(dir, { recursive: true });

const cache = new Map();

function file(name) {
  return path.join(dir, name);
}

function read(name, fallback) {
  if (cache.has(name)) return cache.get(name);
  try {
    const raw = fs.readFileSync(file(name), 'utf8');
    const val = JSON.parse(raw);
    cache.set(name, val);
    return val;
  } catch {
    cache.set(name, fallback);
    return fallback;
  }
}

function write(name, value) {
  cache.set(name, value);
  const tmp = file(`${name}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file(name));
  } catch (e) {
    log.error(`write ${name} failed:`, e.message);
  }
}

// ---------- settings ----------

function getSettings() {
  return read('settings.json', {});
}

function saveSettings(patch) {
  const s = { ...getSettings(), ...patch };
  write('settings.json', s);
  return s;
}

function setApiToken(token) {
  saveSettings({ pteroToken: String(token).trim() });
}

function getApiToken() {
  return getSettings().pteroToken ?? null;
}

function isOwner(userId) {
  return getSettings().ownerId === Number(userId);
}

function setOwner(userId) {
  const s = getSettings();
  if (s.ownerId == null) saveSettings({ ownerId: Number(userId), allowedUsers: [Number(userId)] });
}

function getAllowedUsers() {
  return getSettings().allowedUsers ?? [];
}

function addAllowedUsers(ids) {
  const merged = [...new Set([...getAllowedUsers(), ...ids.map(Number)])];
  saveSettings({ allowedUsers: merged });
  return merged;
}

// ---------- подписки ----------

// биты: 1 = старт/стоп сервера, 2 = вход/выход игроков, 4 = статус сервисов
function getSubs() {
  return read('subs.json', {});
}

function getNotify(chatId) {
  return getSubs()[Number(chatId)] ?? 0;
}

function toggleNotify(chatId, bit) {
  const subs = getSubs();
  const cur = subs[Number(chatId)] ?? 0;
  subs[Number(chatId)] = cur ^ bit;
  write('subs.json', subs);
  return subs[Number(chatId)];
}

function chatsWith(bit) {
  const subs = getSubs();
  return Object.entries(subs)
    .filter(([, mask]) => (mask & bit) !== 0)
    .map(([id]) => Number(id));
}

// ---------- виджеты ----------

function getWidgets() {
  return read('widgets.json', {});
}

function setWidget(chatId, messageId) {
  const w = getWidgets();
  w[Number(chatId)] = { messageId };
  write('widgets.json', w);
}

function deleteWidget(chatId) {
  const w = getWidgets();
  delete w[Number(chatId)];
  write('widgets.json', w);
}

// ---------- история метрик ----------

function getHistory() {
  return read('history.json', []);
}

function pushMetricPoint(point) {
  const h = getHistory();
  h.push(point);
  while (h.length > config.monitor.historyPoints) h.shift();
  write('history.json', h);
}

// ---------- runtime-состояние (не персистится) ----------

const runtime = {
  prevState: null,       // последнее известное состояние сервера
  prevPlayers: null,     // последний список ников
  kumaMonitors: null,    // последняя сводка сервисов
  commandWaits: new Map(), // chatId -> { kind, startedAt }
};

const store = {
  setApiToken, getApiToken,
  isOwner, setOwner, getAllowedUsers, addAllowedUsers,
  getNotify, toggleNotify, chatsWith,
  getWidgets, setWidget, deleteWidget,
  getHistory, pushMetricPoint,
  runtime,
};
module.exports = { store };
