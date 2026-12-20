/**
 * Генерация анекдотов через CometAPI (OpenAI-совместимый API).
 * Модель по умолчанию: deepseek-v4.1-flash ($0.12/1М вход, $0.16/1М выход —
 * один анекдот ≈ $0.00004).
 */
const { config } = require('./config');
const { store } = require('./store');
const { log } = require('./log');

const BASE = 'https://api.cometapi.com/v1';

/** System-сообщение по умолчанию: сокращает reasoning и задаёт правила ответа
 *  для любой модели. Может быть переопределено через настройки (systemPrompt). */
const DEFAULT_SYSTEM_MSG =
  'Ты пишешь короткие анекдоты на русском языке для игрового чата Minecraft. ' +
  'Не рассуждай вслух и не планируй ответ — сразу выдай готовый анекдот. ' +
  'Никаких вступлений, пояснений и мета-комментариев на любом языке. ' +
  'Ответ строго на русском, одним готовым текстом. ' +
  'Анекдот обязан быть ЛОГИЧНЫМ: панчлайн вытекает из завязки, факты внутри шутки не противоречат ' +
  'механикам Minecraft и здравому смыслу. Откажись от абсурда ради абсурда — юмор строится ' +
  'на неожиданном, но осмысленном повороте.';

/** Актуальный системный промпт: пользовательский, если задан, иначе дефолт. */
function activeSystemPrompt() {
  const custom = String(store.getJokes().systemPrompt ?? '').trim();
  return custom || DEFAULT_SYSTEM_MSG;
}

/** Запрос к LLM. Модельно-независимый:
 *  - temperature передаётся ТОЛЬКО если caller явно разрешил (someModels его
 *    не поддерживают: deepseek-v4.1-flash = только default 1);
 *  - max_tokens с запасом для thinking-моделей; обычным моделям хватает и это
 *    не мешает (платим за фактические токены);
 *  - ответ берётся только из content. */
async function generateText(prompt, { apiKey, model, maxTokens = 8000, temperature, system } = {}) {
  if (!apiKey) return { ok: false, error: 'NO_KEY' };
  try {
    const body = {
      model: model || 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: system || activeSystemPrompt() },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
    };
    if (temperature !== undefined) body.temperature = temperature;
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
      const errText = `HTTP ${res.status}: ${b.slice(0, 200)}`;
      // Unsupported value temperature → повтор без temperature (адаптация к модели)
      if (res.status === 400 && b.includes('temperature') && temperature !== undefined) {
        return generateText(prompt, { apiKey, model, maxTokens }); // без temperature
      }
      return { ok: false, error: errText };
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

/** Команда tellraw: без цветов — простые строки (старый формат), с цветами —
 *  объекты {"text":…,"color":…}. Цвета: 16 имён Minecraft или hex #RRGGBB. */
function buildTellraw(persona, text, personaColor = '', textColor = '') {
  const pc = String(personaColor || '').trim();
  const tc = String(textColor || '').trim();
  const with_ = [
    pc ? { text: String(persona), color: pc } : String(persona),
    tc ? { text: String(text), color: tc } : String(text),
  ];
  return `tellraw @a ${JSON.stringify({ translate: 'chat.type.text', with: with_ })}`;
}

/** 16 стандартных цветов Minecraft. */
const MC_COLORS = [
  ['white', 'Белый'], ['gray', 'Серый'], ['dark_gray', 'Тёмно-серый'], ['black', 'Чёрный'],
  ['yellow', 'Жёлтый'], ['gold', 'Золотой'], ['red', 'Красный'], ['dark_red', 'Тёмно-красный'],
  ['green', 'Зелёный'], ['dark_green', 'Тёмно-зелёный'], ['aqua', 'Аква'], ['dark_aqua', 'Тёмно-аква'],
  ['blue', 'Синий'], ['dark_blue', 'Тёмно-синий'], ['light_purple', 'Сиреневый'], ['dark_purple', 'Пурпурный'],
];

/** Колода промптов: перемешанный список индексов. Все промпты выдаются ровно
 *  один раз за цикл; новая колода собирается при исчерпании и при смене пула. */
function buildDeck(size) {
  const deck = [...Array(size).keys()];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

/** Взять следующий промпт из колоды. Колодa живёт в runtime и сбрасывается,
 *  когда размер пула изменился (замена/добавление/удаление промптов). */
function pickPrompt(prompts) {
  if (!Array.isArray(prompts) || prompts.length === 0) return { idx: 0, text: '' };
  if (prompts.length === 1) return { idx: 0, text: prompts[0] };

  const rt = store.runtime;
  // Сброс колоды: пул изменился (другой размер или другое содержимое)
  if (!rt.deck || rt.deckSize !== prompts.length ||
      !rt.deck.every(i => i < prompts.length) ||
      rt.deckFingerprint !== prompts.join('\u0000')) {
    rt.deck = buildDeck(prompts.length);
    rt.deckSize = prompts.length;
    rt.deckFingerprint = prompts.join('\u0000');
  }
  // Колода кончилась — пересобрать
  if (!rt.deck.length) {
    rt.deck = buildDeck(prompts.length);
  }
  const idx = rt.deck.shift();
  return { idx, text: prompts[idx] };
}

/** Режим отбора: сгенерировать 3 варианта и выбрать лучший вторым вызовом-судьёй. */
const JUDGE_PROMPT =
  'Тебе дали три варианта анекдота про Minecraft. Выбери самый смешной и логичный ' +
  '(панчлайн вытекает из завязки, без противоречий). ' +
  'Ответь ОДНОЙ ЦИФРОЙ: 1, 2 или 3 — и ничего больше.';

async function generateBatch(prompt, cfg) {
  // Один запрос на 3 варианта — экономнее и быстрее, чем три запроса
  const batchPrompt = prompt +
    '\n\nПридумай ТРИ РАЗНЫХ варианта такого анекдота. ' +
    'Выведи их строго в формате:\n1. <вариант>\n2. <вариант>\n3. <вариант>\n' +
    'Каждый вариант — законченный анекдот на русском, без нумерации внутри и без пояснений.';
  const gen = await generateText(batchPrompt, { apiKey: cfg.apiKey, model: cfg.model });
  if (!gen.ok) return gen;
  // Парсинг: строки "N. текст" (нумерация может быть 1. / 1) / 1 -
  const variants = [];
  for (const m of gen.text.matchAll(/^\s*(\d)\s*[.)\-]\s*(.+)$/gm)) {
    const t = cleanJoke(m[2]);
    if (t.length >= 15) variants.push(t);
  }
  if (variants.length < 2) {
    // модель не подчинилась нумерации — используем весь текст как один вариант
    const single = cleanJoke(gen.text);
    return single.length >= 15 ? { ok: true, variants: [single] } : { ok: false, error: 'не удалось разобрать варианты' };
  }
  return { ok: true, variants };
}

async function judgePick(variants, cfg) {
  const listing = variants.map((v, i) => `${i + 1}. ${v}`).join('\n\n');
  // Без temperature: некоторые модели (deepseek-v4.1-flash) принимают только default
  const gen = await generateText(JUDGE_PROMPT + '\n\n' + listing, { apiKey: cfg.apiKey, model: cfg.model, maxTokens: 5000 });
  if (!gen.ok) {
    log.warn('judge failed, берём первый вариант:', gen.error);
    return variants[0];
  }
  const n = parseInt(gen.text.match(/[123]/)?.[0], 10);
  return variants[n - 1] || variants[0];
}

/** Сгенерировать и отправить анекдот. Возвращает { ok, joke?, error?, skipped? }.
 *  Экономия LLM-денег: если на сервере нет игроков — генерация не запускается.
 *  skipReason передаётся вызывающему (фоновый тик молчит, кнопка объяснит). */
async function sendJokeNow({ requirePlayers = true } = {}) {
  const cfg = store.getJokes();
  if (!cfg.enabled) return { ok: false, error: 'анекдоты выключены' };
  if (!cfg.apiKey) return { ok: false, error: 'не задан ключ CometAPI (/setllmkey КЛЮЧ)' };

  const { getStats, getQuery, sendCommand } = require('./ptero');
  const st = await getStats();
  if (!st.ok) return { ok: false, error: `сервер недоступен: ${st.error}` };
  if (st.stats.state !== 'running') {
    return { ok: false, error: 'сервер не запущен — tellraw некуда слать', skipped: true };
  }

  // Игроков нет — генерация не запускается: tellraw уйдёт в пустоту, а деньги
  // на токены уйдут напрасно.
  const q = await getQuery();
  const online = q.ok ? q.query.players : 0;
  if (requirePlayers && online === 0) {
    return { ok: false, skipped: true, error: 'на сервере нет игроков — анекдот не генерировался' };
  }

  const { idx, text: prompt } = pickPrompt(cfg.prompts);

  let joke;
  if (cfg.judgeMode) {
    const batch = await generateBatch(prompt, cfg);
    if (!batch.ok) return { ok: false, error: batch.error, promptIdx: idx };
    joke = await judgePick(batch.variants, cfg);
  } else {
    const gen = await generateText(prompt, { apiKey: cfg.apiKey, model: cfg.model });
    if (!gen.ok) return { ok: false, error: gen.error, promptIdx: idx };
    joke = cleanJoke(gen.text);
  }
  if (!joke) return { ok: false, error: 'модель вернула пустоту после чистки', promptIdx: idx };

  const cmd = buildTellraw(cfg.persona, joke, cfg.personaColor, cfg.textColor);
  const r = await sendCommand(cmd);
  if (r.status === 424) return { ok: false, error: 'сервер не запущен', joke };
  if (!r.ok) return { ok: false, error: r.error, joke };
  log.info(`joke sent (${cfg.model}${cfg.judgeMode ? ', judge' : ''}, ${joke.length} симв, игроков ${online})`);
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

// ---------- txt-шаблон: экспорт и импорт ----------

const TEMPLATE_HEADER = '# Шаблон анекдотов. Разделы [system] и [prompts]; промпты разделяются строкой "---"';

/** Экспорт применённых настроек в txt-шаблон. */
function exportTemplate() {
  const cfg = store.getJokes();
  const system = cfg.systemPrompt?.trim() ? cfg.systemPrompt.trim()
    : DEFAULT_SYSTEM_MSG + '\n(встроенный по умолчанию — задайте [system], чтобы переопределить)';
  const prompts = cfg.prompts.map(p => p.trim()).join('\n---\n');
  return `${TEMPLATE_HEADER}\n\n[system]\n${system}\n\n[prompts]\n${prompts}\n`;
}

/** Парсинг txt-шаблона. Возвращает { systemPrompt?, prompts? } или { error }. */
function parseTemplate(text) {
  const t = String(text);
  const hasSystem = /^\s*\[system\]\s*$/im.test(t);
  const hasPrompts = /^\s*\[prompts\]\s*$/im.test(t);
  if (!hasSystem && !hasPrompts) {
    return { error: 'не найдены разделы [system] и/или [prompts]' };
  }
  const result = {};
  if (hasSystem) {
    const m = t.match(/^\s*\[system\]\s*$/im);
    const endIdx = hasPrompts
      ? t.slice(m.index).search(/^\s*\[prompts\]\s*$/im) + m.index
      : t.length;
    const block = t.slice(m.index + m[0].length, endIdx).trim();
    if (block.length < 10) return { error: 'раздел [system] пуст или слишком короткий' };
    // маркер встроенного дефолта → сброс на дефолт
    result.systemPrompt = block.includes('(встроенный по умолчанию)') ? '' : block;
  }
  if (hasPrompts) {
    const m = t.match(/^\s*\[prompts\]\s*$/im);
    const block = t.slice(m.index + m[0].length).trim();
    const list = block.split(/-{3,}/).map(s => s.trim()).filter(s => s.length >= 10);
    if (!list.length) return { error: 'раздел [prompts] пуст (нужен хотя бы один промпт от 10 символов)' };
    result.prompts = list;
  }
  return result;
}

module.exports = { generateText, cleanJoke, buildTellraw, sendJokeNow, rescheduleJokes, MC_COLORS, exportTemplate, parseTemplate, activeSystemPrompt, DEFAULT_SYSTEM_MSG, pickPrompt };
