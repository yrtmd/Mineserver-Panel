/**
 * Генерация анекдотов через CometAPI (OpenAI-совместимый API).
 * Модель по умолчанию: deepseek-v4.1-flash ($0.12/1М вход, $0.16/1М выход —
 * один анекдот ≈ $0.00004).
 */
const { config } = require('./config');
const { store } = require('./store');
const { log } = require('./log');

const BASE = 'https://api.cometapi.com/v1';

/** Запрос к LLM. Возвращает текст или null. Никогда не бросает.
 *  deepseek-v4.1-flash — thinking-модель: CometAPI игнорирует попытки выключить
 *  reasoning, поэтому max_tokens большой (8000), а system-сообщение сокращает
 *  рассуждения (~30%) и запрещает английский пролог в ответе. */
const SYSTEM_MSG =
  'Ты пишешь короткие анекдоты на русском языке для игрового чата Minecraft. ' +
  'Не рассуждай вслух и не планируй ответ — сразу выдай готовый анекдот. ' +
  'Никаких вступлений, пояснений и мета-комментариев на любом языке. ' +
  'Ответ строго на русском, одним готовым текстом. ' +
  'Анекдот обязан быть ЛОГИЧНЫМ: панчлайн вытекает из завязки, факты внутри шутки не противоречат ' +
  'механикам Minecraft и здравому смыслу. Откажись от абсурда ради абсурда — юмор строится ' +
  'на неожиданном, но осмысленном повороте.';

async function generateText(prompt, { apiKey, model, maxTokens = 8000, temperature = 0.9 } = {}) {
  if (!apiKey) return { ok: false, error: 'NO_KEY' };
  try {
    const body = {
      model: model || 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: SYSTEM_MSG },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
      temperature,
    };
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${b.slice(0, 200)}` };
    }
    const data = await res.json();
    // CometAPI: некоторые ошибки приходят с HTTP 200 внутри error-объекта
    if (data?.error) {
      return { ok: false, error: `API error: ${String(data.error.message ?? JSON.stringify(data.error)).slice(0, 200)}` };
    }
    const msg = data?.choices?.[0]?.message;
    // ТОЛЬКО content — reasoning_content это след размышлений, не ответ
    const text = String(msg?.content ?? '').trim();
    if (!text) {
      const finish = data?.choices?.[0]?.finish_reason;
      const usage = data?.usage;
      log.warn(`LLM пустой ответ (finish: ${finish}, выход токенов: ${usage?.completion_tokens})`);
      return {
        ok: false,
        error: `пустой ответ модели${finish ? ` (finish_reason: ${finish})` : ''}` +
          (usage ? ` · токенов: вход ${usage.prompt_tokens}, выход ${usage.completion_tokens}` : ''),
      };
    }
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** Чистка ответа модели: убрать кавычки-обёртки, «Анекдот:»-префиксы и пролог
 *  рассуждений (thinking-модели иногда просачивают planning в content). */
function cleanJoke(text) {
  let t = String(text).trim();
  // Просочившийся reasoning: мета-планирование на английском в начале.
  // Анекдот обычно в кавычках после "Maybe joke:"/"Joke:" — берём последнюю
  // крупную кавычную секцию целиком (включая вложенные апострофы).
  if (/^[A-Za-z]/.test(t) && (t.includes('joke:') || t.includes('Joke:') || /We need|Let's /i.test(t.slice(0, 120)))) {
    const idx = t.lastIndexOf('"');
    if (idx > t.length * 0.2) {
      const candidate = t.slice(idx + 1).trim();
      if (candidate.length > 40) t = candidate;
      else if (idx > 60) {
        // анекдот начался на этой кавычке, но закрыт в конце: берём от неё до конца
        const candidate2 = t.slice(idx + 1).trim();
        t = candidate2.length > 20 ? candidate2 : t;
      }
    }
  }
  t = t.replace(/^(анекдот|шутка)\s*[:—-]\s*/i, '');
  // снять обёртку в кавычках, если модель завернула целиком
  if (/^["«„]/.test(t) && /["»"]$/.test(t)) t = t.slice(1, -1).trim();
  // Обрезка до 500: по последнему знаку препинания, чтобы не рвать на полуслове
  if (t.length > 500) {
    const cut = t.slice(0, 500);
    const punct = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('!'), cut.lastIndexOf('?'),
      cut.lastIndexOf('…'), cut.lastIndexOf('\n'));
    t = punct > 100 ? cut.slice(0, punct + 1).trim() : cut.trim() + '…';
  }
  return t;
}

/** Команда tellraw для вывода текста от имени игрока (формат vanilla). */
function buildTellraw(persona, text) {
  return `tellraw @a ${JSON.stringify({ translate: 'chat.type.text', with: [String(persona), String(text)] })}`;
}

/** Случайный промпт из пула, без повторов подряд (если промптов > 1). */
function pickPrompt(prompts) {
  if (!Array.isArray(prompts) || prompts.length === 0) return { idx: 0, text: '' };
  if (prompts.length === 1) return { idx: 0, text: prompts[0] };
  const last = store.runtime.lastPromptIdx;
  let idx;
  do { idx = Math.floor(Math.random() * prompts.length); } while (idx === last);
  store.runtime.lastPromptIdx = idx;
  return { idx, text: prompts[idx] };
}

/** Сгенерировать и отправить анекдот. Возвращает { ok, joke?, error? }. */
async function sendJokeNow() {
  const cfg = store.getJokes();
  if (!cfg.enabled) return { ok: false, error: 'анекдоты выключены' };
  if (!cfg.apiKey) return { ok: false, error: 'не задан ключ CometAPI (/setllmkey КЛЮЧ)' };

  const { idx, text: prompt } = pickPrompt(cfg.prompts);
  const gen = await generateText(prompt, { apiKey: cfg.apiKey, model: cfg.model });
  if (!gen.ok) return { ok: false, error: gen.error, promptIdx: idx };
  const joke = cleanJoke(gen.text);
  if (!joke) return { ok: false, error: 'модель вернула пустоту после чистки', promptIdx: idx };

  const { sendCommand, getStats } = require('./ptero');
  const st = await getStats();
  if (!st.ok) return { ok: false, error: `сервер недоступен: ${st.error}` };
  if (st.stats.state !== 'running') {
    return { ok: false, error: 'сервер не запущен — tellraw некуда слать', joke };
  }
  const cmd = buildTellraw(cfg.persona, joke);
  const r = await sendCommand(cmd);
  if (r.status === 424) return { ok: false, error: 'сервер не запущен', joke };
  if (!r.ok) return { ok: false, error: r.error, joke };
  log.info(`joke sent (${cfg.model}, ${joke.length} симв)`);
  return { ok: true, joke };
}

// ---------- планировщик ----------

let timer = null;

/** Интервал в минутах: случайное значение между intervalMin и intervalMax. */
function nextDelayMs(cfg) {
  const lo = Math.max(1, Math.min(Number(cfg.intervalMin) || 20, Number(cfg.intervalMax) || 90));
  const hi = Math.max(lo, Number(cfg.intervalMax) || 90);
  const minutes = lo + Math.random() * (hi - lo);
  return minutes * 60000;
}

async function jokeTick() {
  const cfg = store.getJokes();
  if (!cfg.enabled) return; // выключено — просто ждём дальше
  const r = await sendJokeNow();
  if (!r.ok && r.error !== 'сервер не запущен') {
    log.warn('joke tick failed:', r.error);
  }
}

/** Запланировать следующий тик (вызывается при старте и при смене настроек). */
function rescheduleJokes() {
  if (timer) clearTimeout(timer);
  const cfg = store.getJokes();
  const delay = nextDelayMs(cfg);
  timer = setTimeout(async () => {
    try { await jokeTick(); } catch (e) { log.error('joke tick:', e?.message ?? e); }
    rescheduleJokes(); // цепочка: после каждого тика — новая случайная отсрочка
  }, delay);
  log.info(`следующий анекдот через ~${Math.round(delay / 60000)} мин (диапазон ${cfg.intervalMin}–${cfg.intervalMax} мин)`);
}

module.exports = { generateText, cleanJoke, buildTellraw, sendJokeNow, rescheduleJokes };
