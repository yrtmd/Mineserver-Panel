/**
 * Форматирование (HTML parse_mode), парсеры вывода spark и SimpleBackups.
 */

const STATE_RU = {
  running: '🟢 Запущен',
  offline: '🔴 Остановлен',
  starting: '🟡 Запускается',
  stopping: '🟠 Останавливается',
  unknown: '⚪️ Состояние неизвестно',
};

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function fmtBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d} д`);
  if (h) parts.push(`${h} ч`);
  if (m || parts.length === 0) parts.push(`${m} мин`);
  return parts.join(' ');
}

function round1(v) {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

/** Строки ресурсов для статуса. */
function resourceLines(stats) {
  if (!stats) return [];
  const memPct = stats.memLimit ? Math.round((stats.memUsed / stats.memLimit) * 100) : 0;
  const diskPct = stats.diskLimit ? Math.round((stats.diskUsed / stats.diskLimit) * 100) : 0;
  return [
    `CPU: ${round1(stats.cpu)}%`,
    `RAM: ${fmtBytes(stats.memUsed)} / ${fmtBytes(stats.memLimit)} (${memPct}%)`,
    `Диск: ${fmtBytes(stats.diskUsed)} / ${fmtBytes(stats.diskLimit)} (${diskPct}%)`,
  ];
}

/** Юникод-спарклайн. */
function sparkline(values, max) {
  if (!values || values.length < 2) return '';
  const blocks = '▁▂▃▄▅▆▇█';
  return values.map(v => blocks[Math.min(7, Math.floor((Math.min(v ?? 0, max) / max) * 8))]).join('');
}

/** Парсинг вывода `spark tps`. */
function parseSparkTps(text) {
  if (!text) return null;
  const tpsMatch = text.match(/TPS[^:]*:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/i);
  const msMatch = text.match(/Mean tick time[^:]*:\s*([\d.]+)/i);
  if (!tpsMatch && !msMatch) return null;
  return {
    tps: tpsMatch ? tpsMatch.slice(1).map(Number) : null, // 1m/5m/15m
    ms: msMatch ? Number(msMatch[1]) : null,
  };
}

/** Парсинг сообщения SimpleBackups об успешном бэкапе.
 *  Реальный формат (проверено на логе Pterohost):
 *  "Backup completed in 10.966s (286.5 MB | 5.6 GB)" — новый файл | все бэкапы. */
function parseBackupResult(text) {
  if (!text) return null;
  const okMatch = text.match(/backup (?:finished|complete[sd]?|created)/i)
    || text.match(/(бэкап|резервн\w+ копи\w+).*(заверш|готов|создан)/i);
  if (!okMatch) return null;
  // Берём ПОСЛЕДНЕЕ совпадение — самая свежая строка бэкапа в хвосте лога
  const sizeMatches = [...text.matchAll(/in [\d.]+s \(([\d.]+) (KB|MB|GB|B)/gi)];
  const sizeMatch = sizeMatches[sizeMatches.length - 1];
  const timeMatches = [...text.matchAll(/(?:finished in|completed in|took)\s*([\d.]+)\s*(ms|s|sec|seconds)?/gi)];
  const timeMatch = timeMatches[timeMatches.length - 1];
  return {
    size: sizeMatch ? `${sizeMatch[1]} ${sizeMatch[2].toUpperCase()}` : null,
    took: timeMatch ? `${timeMatch[1]}${timeMatch[2] === 's' ? ' сек' : ' ' + (timeMatch[2] ?? 'сек')}` : null,
  };
}

module.exports = {
  STATE_RU, esc, fmtBytes, fmtUptime, round1, resourceLines,
  sparkline, parseSparkTps, parseBackupResult,
};
