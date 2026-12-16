/**
 * Логирование с метками времени.
 */
function ts() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

module.exports = {
  log: {
    info: (...a) => console.log(`[${ts()}] [INFO]`, ...a),
    warn: (...a) => console.warn(`[${ts()}] [WARN]`, ...a),
    error: (...a) => console.error(`[${ts()}] [ERROR]`, ...a),
  },
};
