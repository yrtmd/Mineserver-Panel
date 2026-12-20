/**
 * Хендлеры: команды, reply-кнопки, виджет. node-telegram-bot-api v2 (ctx).
 */
const { config } = require('./config');
const { store } = require('./store');
const { getStats, getQuery, sendPower, sendCommand, readLogTail } = require('./ptero');
const { sendSafe } = require('./monitor');
const { pollStatusPage } = require('./kuma');
const {
  STATE_RU, esc, fmtBytes, fmtUptime, round1, sparkline,
} = require('./fmt');
const { log } = require('./log');

const BTN = {
  STATUS: '📊 Статус',
  POWER: '⚡ Питание',
  SERVICES: '🌐 Сервисы',
  NOTIFY: '🔔 Уведомления',
  JOKES: '🎭 Анекдоты',
  ADMIN: '🛡 Админ',
  START: '▶️ Старт',
  STOP: '⏹ Стоп',
  RESTART: '🔄 Рестарт',
  KILL: '💀 Kill',
  BACKUP: '💾 Бэкап',
  MENU: '⬅️ Меню',
};

const KB = {
  main: {
    keyboard: [
      [{ text: BTN.STATUS }, { text: BTN.POWER }],
      [{ text: BTN.SERVICES }, { text: BTN.NOTIFY }],
      [{ text: BTN.JOKES }, { text: BTN.ADMIN }],
    ],
    resize_keyboard: true,
  },
  power: {
    keyboard: [
      [{ text: BTN.START }, { text: BTN.RESTART }],
      [{ text: BTN.STOP }, { text: BTN.KILL }],
      [{ text: BTN.BACKUP }, { text: BTN.MENU }],
    ],
    resize_keyboard: true,
  },
};

function kbNotify(notify) {
  return {
    keyboard: [
      [{ text: `${notify & 1 ? '✅' : '❌'} Старт/стоп сервера` },
       { text: `${notify & 2 ? '✅' : '❌'} Вход/выход игроков` }],
      [{ text: `${notify & 4 ? '✅' : '❌'} Статус сервисов` }],
      [{ text: BTN.MENU }],
    ],
    resize_keyboard: true,
  };
}

const SEND_OPTS = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };

function allowed(userId) {
  return store.getAllowedUsers().includes(Number(userId));
}

function registerHandlers(bot) {
  const api = bot.api;

  // ---------- меню-текст (виден даже при свёрнутой клавиатуре в веб-версии) ----------
  const MENU_TEXT =
    '<b>🖥 Меню</b>\n' +
    '• 📊 Статус — состояние, CPU/RAM/диск, игроки\n' +
    '• ⚡ Питание — старт / стоп / рестарт / kill / бэкап\n' +
    '• 🌐 Сервисы — статус Pterohost\n' +
    '• 🔔 Уведомления — вкл/выкл событий\n' +
    '• ☰ Панель — графики (кнопка меню у поля ввода)\n\n' +
    '<i>Кнопки под полем ввода: в веб-версии Telegram их нужно раскрыть иконкой клавиатуры ⌨️</i>';

  const menuWithKb = (ctx, text = '👋 Главное меню:') =>
    ctx.reply(`${text}\n\n${MENU_TEXT}`, { ...SEND_OPTS, reply_markup: KB.main });

  // ---------- /start ----------
  bot.command('start', async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chatId;
    if (!userId || !chatId) return;

    if (!store.isOwner(userId) && store.getAllowedUsers().length === 0) {
      store.setOwner(userId);
      return ctx.reply(
        `👋 Бот управления сервером Minecraft.\n\nВы назначены <b>владельцем</b>.\n\n` +
        `Дальше:\n1. <code>/setkey КЛЮЧ</code> — API-ключ YourControl\n` +
        `(панель → Account → API → API Ключи)\n` +
        `2. Задайте env-переменную SERVER_ID (UUID из URL панели)\n\n` +
        `Дать доступ другу: <code>/allow ID</code> (его ID узнает через /id)`,
        { ...SEND_OPTS, reply_markup: KB.main });
    }
    if (!allowed(userId)) {
      // Не владелец: подсказываем ему и просим доступа у владельца.
      // (Молчаливый отказ сбивал: люди думали, что бот сломан.)
      const name = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ');
      try {
        await ctx.reply(
          `👋 Это приватный бот управления сервером.\n` +
          `У вас пока нет доступа.\n\n` +
          `Ваш ID для владельца: <code>${userId}</code>\n` +
          `Владелец может открыть его командой <code>/allow ${userId}</code>`);
      } catch { /* не критично */ }
      // Уведомляем владельца о запросе доступа (не чаще раза в час на юзера)
      const rt = store.runtime;
      const last = rt.accessRequests.get(userId) ?? 0;
      if (Date.now() / 1000 - last > 3600) {
        rt.accessRequests.set(userId, Date.now() / 1000);
        const ownerId = store.getAllowedUsers()[0];
        if (ownerId) {
          sendSafe(ownerId,
            `🔐 Пользователь <b>${esc(name || 'Без имени')}</b> (ID <code>${userId}</code>) просит доступ к боту.\n` +
            `Открыть: <code>/allow ${userId}</code>`);
        }
      }
      return;
    }
    return menuWithKb(ctx);
  });

  // ---------- все сообщения: команды и кнопки ----------
  bot.on('message', async (ctx) => {
    const chatId = ctx.chatId;
    const userId = ctx.from?.id;
    // Файл шаблона: document без текста
    const doc = ctx.message?.document;
    const text = (ctx.message?.text ?? '').trim();
    if (!chatId || !userId) return;

    // Служебная команда доступна всем
    if (text === '/id') {
      return ctx.reply(`Ваш ID: <code>${userId}</code>, чат: <code>${chatId}</code>`, SEND_OPTS);
    }

    if (!allowed(userId)) return; // молчаливый отказ чужим

    // Приём txt-шаблона файлом (работает когда ждём его, либо владелец просто шлёт .txt)
    if (doc) {
      if (!store.canManageJokes(userId)) return;
      const isTmpl = store.runtime.dialogs.get(chatId)?.field === 'template_file';
      if (!isTmpl && !(doc.file_name ?? '').toLowerCase().endsWith('.txt')) return;
      return onTemplateFile(ctx, chatId, userId, doc);
    }
    if (!text) return;

    try {
      if (text.startsWith('/setkey ')) return await onSetKey(ctx, chatId, userId, text);
      if (text.startsWith('/allow ')) return await onAllow(ctx, chatId, userId, text);
      if (text.startsWith('/setllmkey ')) return await onSetLlmKey(ctx, chatId, userId, text);
      if (text === '/help') return showHelp(ctx);
      if (text === '/menu' || text === BTN.MENU) {
        store.runtime.dialogs.delete(chatId); // меню отменяет ввод настроек
        return menuWithKb(ctx, '👋 Главное меню:');
      }

      // Диалог ввода настроек анекдотов (перехватывает следующее сообщение)
      if (await handleJokeDialog(ctx, chatId, userId, text)) return;

      if (text === BTN.STATUS) return await cmdStatus(ctx, chatId);
      if (text === BTN.POWER) {
        return ctx.reply(
          '<b>⚡ Питание</b>\n' +
          '• ▶️ Старт — запуск сервера\n' +
          '• 🔄 Рестарт — перезапуск\n' +
          '• ⏹ Стоп — остановка\n' +
          '• 💀 Kill — принудительное отключение\n' +
          '• 💾 Бэкап — ручной бэкап (придёт размер и время)',
          { ...SEND_OPTS, reply_markup: KB.power });
      }
      if (text === BTN.SERVICES) return await cmdServices(ctx, chatId);
      if (text === BTN.NOTIFY) {
        return ctx.reply(
          '<b>🔔 Уведомления</b>\n' +
          'Нажмите кнопку, чтобы включить (✅) или выключить (❌):\n' +
          '• Старт/стоп сервера\n' +
          '• Вход/выход игроков\n' +
          '• Статус сервисов Pterohost',
          { ...SEND_OPTS, reply_markup: kbNotify(store.getNotify(chatId)) });
      }
      if (text === BTN.JOKES) return await sendJokesMenu(ctx, chatId, userId);
      if (text === BTN.ADMIN) { await cmdAdmin(ctx, chatId, userId); return true; }

      if (text === BTN.START) return await doPower(ctx, chatId, 'start');
      if (text === BTN.RESTART) return await doPower(ctx, chatId, 'restart');
      if (text === BTN.STOP) return await doPower(ctx, chatId, 'stop');
      if (text === BTN.KILL) return await doPower(ctx, chatId, 'kill');
      if (text === BTN.BACKUP) return await doBackup(ctx, chatId);

      // ВАЖНО: кнопки анекдотов проверяем ДО regex ✅/❌ — их toggle-кнопка
      // («❌ Включить анекдоты») тоже начинается с этих символов.
      if (await jokeAction(ctx, chatId, userId, text)) return;
      if (adminAction(ctx, chatId, userId, text)) return;
      if (/^[✅❌]/.test(text)) return await toggleNotify(ctx, chatId, text);

      return ctx.reply('Не понял. Нажмите ⬅️ Меню или /help', { ...SEND_OPTS, reply_markup: KB.main });
    } catch (e) {
      log.error('message handler:', e?.message ?? e);
    }
  });

  // ---------- инлайн-кнопки (палитра цветов анекдотов и т.п.) ----------
  bot.on('callback_query', async (ctx) => {
    const cq = ctx.callbackQuery;
    const userId = ctx.from?.id;
    if (!cq) return;
    const answer = (text) => Promise.resolve(ctx.api?.answerCallbackQuery?.({ callback_query_id: cq.id, text: text || undefined })).catch(() => {});
    const chatId = cq.message?.chat?.id;

    // Возврат в меню анекдотов из палитры
    if (cq.data === 'back:jokes') {
      if (!userId || !store.canManageJokes(userId)) return answer('Нет доступа');
      await sendJokesMenu(ctx.api, chatId, userId);
      return answer();
    }

    if (!cq.data.startsWith('color:')) return answer();

    if (!chatId || !userId || !store.canManageJokes(userId)) return answer('Только владелец');

    const [, target, value] = cq.data.split(':'); // target: p|t, value: имя|HEX|RESET
    const isPersona = target === 'p';

    // HEX: ставим диалог ввода
    if (value === 'HEX') {
      store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'color_hex', extra: { target: isPersona ? 'personaColor' : 'textColor' } });
      await ctx.api.sendMessage({ chat_id: chatId, text: '🎨 Пришлите цвет в hex-формате: #FFAA00 (можно без #):', ...SEND_OPTS });
      return answer();
    }

    // RESET: пустая строка = цвет по умолчанию сервера
    if (value === 'RESET') {
      store.saveJokes(isPersona ? { personaColor: '' } : { textColor: '' });
      await ctx.api.sendMessage({ chat_id: chatId, text: '⚪ Цвет сброшен к стандартному.', ...SEND_OPTS });
      return answer('Сброшено');
    }

    // Именованный цвет из палитры
    const MC = require('./jokes.js').MC_COLORS;
    const valid = MC.some(([name]) => name === value);
    if (!valid) return answer('Неизвестный цвет');

    if (isPersona) store.saveJokes({ personaColor: value });
    else store.saveJokes({ textColor: value });
    await ctx.api.sendMessage({ chat_id: chatId, text: `🎨 Цвет ${isPersona ? 'ника' : 'текста'} установлен: <b>${value}</b>`, ...SEND_OPTS });
    return answer('Установлено');
  });
}

// ---------- команды владельца ----------

async function onSetKey(ctx, chatId, userId, text) {
  if (!store.isOwner(userId)) return;
  const token = text.slice('/setkey '.length).trim();
  if (token.length < 10) return ctx.reply('Ключ выглядит слишком коротким.', SEND_OPTS);
  store.setApiToken(token);
  // Удалим сообщение с ключом, чтобы не светить его в чате
  if (ctx.message) {
    ctx.api.deleteMessage({ chat_id: chatId, message_id: ctx.message.message_id }).catch(() => {});
  }
  const r = await getStats();
  if (r.ok) {
    return ctx.reply(`✅ Ключ сохранён и работает.\nСервер: ${STATE_RU[r.stats.state] ?? esc(r.stats.state)}`, SEND_OPTS);
  }
  return ctx.reply(
    `⚠️ Ключ сохранён, но проверка не удалась: ${esc(r.error ?? '—')}\n` +
    `Проверьте env SERVER_ID (UUID сервера) и права ключа.`, SEND_OPTS);
}

async function onAllow(ctx, chatId, userId, text) {
  if (!store.isOwner(userId)) return;
  const parts = text.split(/\s+/).slice(1).map(Number).filter(Number.isFinite);
  if (!parts.length) return ctx.reply('Укажите ID: <code>/allow 123456789</code>', SEND_OPTS);
  const merged = store.addAllowedUsers(parts);
  return ctx.reply(`✅ Доступ открыт для: ${merged.join(', ')}`, SEND_OPTS);
}

async function onSetLlmKey(ctx, chatId, userId, text) {
  if (!store.isOwner(userId)) return;
  const key = text.slice('/setllmkey '.length).trim();
  if (key.length < 10) return ctx.reply('Ключ выглядит слишком коротким.');
  store.saveJokes({ apiKey: key });
  // удалим сообщение с ключом из чата
  if (ctx.message) {
    ctx.api.deleteMessage({ chat_id: chatId, message_id: ctx.message.message_id }).catch(() => {});
  }
  return ctx.reply('✅ Ключ CometAPI сохранён. Проверить: 🎭 Анекдоты → «🎲 Анекдот сейчас».', SEND_OPTS);
}

// ---------- статус (объединённый: состояние + ресурсы + спарклайны) ----------

async function cmdStatus(ctx, chatId) {
  const s = await getStats();
  if (!s.ok) return apiError(ctx, s);
  const q = await getQuery();
  const query = q.ok ? q.query : null;
  const st = s.stats;
  const memPct = st.memLimit ? Math.round((st.memUsed / st.memLimit) * 100) : 0;
  const diskPct = st.diskLimit ? Math.round((st.diskUsed / st.diskLimit) * 100) : 0;

  const recent = store.getHistory().slice(-40);
  const lines = [
    '<b>🖥 Сервер</b>',
    `Состояние: <b>${STATE_RU[st.state] ?? esc(st.state)}</b>`,
    `Аптайм: ${fmtUptime(st.uptimeSec)}`,
    '',
    `👥 Игроки: <b>${query ? query.players : '—'}${query?.maxPlayers ? ` / ${query.maxPlayers}` : ''}</b>  ${sparkline(recent.map(p => p.players), 10)}`,
  ];
  if (query?.names?.length) lines.push(`На сервере: ${esc(query.names.join(', '))}`);
  lines.push(
    '',
    `CPU ${round1(st.cpu)}%${st.cpuLimit ? ` из ${Math.round(st.cpuLimit)}% (${Math.round(st.cpuLimit / 100)} ядер)` : ''}  ${sparkline(recent.map(p => p.cpu), st.cpuLimit || 100)}`,
    `RAM ${memPct}% (${fmtBytes(st.memUsed)} / ${st.memLimit ? fmtBytes(st.memLimit) : '?'})  ${sparkline(recent.map(p => p.memPct), 100)}`,
    `Диск ${diskPct}% (${fmtBytes(st.diskUsed)} / ${st.diskLimit ? fmtBytes(st.diskLimit) : '?'})`,
  );
  return ctx.reply(lines.join('\n'), { ...SEND_OPTS, reply_markup: KB.main });
}

// ---------- питание / команды ----------

async function doPower(ctx, chatId, signal) {
  const r = await sendPower(signal);
  if (!r.ok && r.status === 404) {
    return ctx.reply(
      `⚠️ Панель не приняла команду питания (404).\n` +
      `Сервер: <code>${config.panel.serverId}</code>\n` +
      `Возможно, ключ без права управления, либо панель не отдаёт client API.`, SEND_OPTS);
  }
  if (!r.ok) return apiError(ctx, r);
  const what = {
    start: '▶️ Запуск…', stop: '⏹ Остановка…',
    restart: '🔄 Перезапуск…', kill: '💀 Принудительное отключение…',
  }[signal];
  return ctx.reply(`${what}\nО смене состояния придёт уведомление (если включено).`, SEND_OPTS);
}

async function doBackup(ctx, chatId) {
  // Запоминаем длину лога ДО команды — искать результат будем только
  // в новых строках (в хвосте могут быть старые "Backup completed").
  const before = await readLogTail({ withOffset: true });
  const wait = {
    kind: 'backup',
    startedAt: Math.floor(Date.now() / 1000),
    logOffset: before.ok ? before.totalLength : 0,
  };
  store.runtime.commandWaits.set(chatId, wait);
  const r = await sendCommand(config.commands.backup);
  if (r.status === 424) {
    store.runtime.commandWaits.delete(chatId);
    return ctx.reply('⚠️ Сервер не запущен — бэкап невозможен.', SEND_OPTS);
  }
  if (!r.ok) {
    store.runtime.commandWaits.delete(chatId);
    return apiError(ctx, r);
  }
  return ctx.reply(
    '💾 Команда бэкапа отправлена.\nЖдём сообщение SimpleBackups в логе — пришлю размер и время (обычно 10–60 сек).', SEND_OPTS);
}

// ---------- сервисы ----------

async function cmdServices(ctx, chatId) {
  try {
    const text = await pollStatusPage(null); // без алертов, только сводка
    return ctx.reply(text, { ...SEND_OPTS, reply_markup: KB.main });
  } catch (e) {
    return ctx.reply(`⚠️ Не удалось получить статус-страницу: ${esc(e?.message ?? e)}`, SEND_OPTS);
  }
}

// ---------- уведомления ----------

async function toggleNotify(ctx, chatId, text) {
  let bit = 0;
  if (text.includes('Старт/стоп')) bit = 1;
  else if (text.includes('Вход/выход')) bit = 2;
  else if (text.includes('Статус сервисов')) bit = 4;
  if (!bit) return;
  const notify = store.toggleNotify(chatId, bit);
  return ctx.reply(notify & bit ? '✅ Включено.' : '❌ Выключено.',
    { ...SEND_OPTS, reply_markup: kbNotify(notify) });
}

// ---------- анекдоты (LLM в игровой чат) ----------

function kbJokes(j) {
  return {
    keyboard: [
      [{ text: `${j.enabled ? '✅' : '❌'} Включить анекдоты` }],
      [{ text: `👤 От чьего имени: ${j.persona}` }],
      [{ text: `🎨 Цвет ника: ${j.personaColor || 'по умолч.'}` }, { text: `💬 Цвет текста: ${j.textColor || 'по умолч.'}` }],
      [{ text: '📝 Промпты' }, { text: '⏱ Интервал' }],
      [{ text: `🤖 Модель: ${j.model}` }],
      [{ text: `${j.judgeMode ? '🏆 Режим отбора: вкл' : '🏆 Режим отбора: выкл'}` }, { text: '🎲 Анекдот сейчас' }],
      [{ text: '📄 Шаблон: скачать' }, { text: '📄 Шаблон: загрузить' }],
      [{ text: BTN.MENU }],
    ],
    resize_keyboard: true,
  };
}

/** Меню анекдотов. Используется и из message (ctx.reply), и из callback
 *  (через bot.api.sendMessage — у callback-ctx нет reply). */
async function sendJokesMenu(ctxOrApi, chatId, userId) {
  const isCtx = typeof ctxOrApi.reply === 'function';
  if (!store.canManageJokes(userId)) {
    const text = '🎭 Настройки анекдотов закрыты владельцем (см. 🛡 Админ).';
    return isCtx ? ctxOrApi.reply(text, SEND_OPTS) : ctxOrApi.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
  }
  const j = store.getJokes();
  const status = j.enabled ? '✅ включены' : '❌ выключены';
  const key = j.apiKey ? 'задан ✅' : 'НЕ задан (/setllmkey КЛЮЧ)';
  const text =
    `<b>🎭 Анекдоты в игровой чат</b>\n\n` +
    `Статус: ${status}\n` +
    `От чьего имени: <b>${esc(j.persona)}</b>\n` +
    `Интервал: случайно ${j.intervalMin}–${j.intervalMax} мин\n` +
    `Модель: <code>${esc(j.model)}</code> (CometAPI)\n` +
    `Ключ CometAPI: ${key}\n` +
    `Промптов в пуле: <b>${j.prompts.length}</b> (выбирается случайный)\n\n` +
    `Анекдот приходит в игровой чат от имени ${esc(j.persona)} (tellraw). ` +
    `Нажмите кнопку настройки, затем пришлите значение текстом. Кнопка «Анекдот сейчас» — тестовый прогон.`;
  const kb = { ...SEND_OPTS, reply_markup: kbJokes(j) };
  return isCtx ? ctxOrApi.reply(text, kb) : ctxOrApi.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', ...kb });
}

/** Диалог ввода настроек: перехватывает следующее сообщение после нажатия кнопки. */
async function handleJokeDialog(ctx, chatId, userId, text) {
  const dialog = store.runtime.dialogs.get(chatId);
  if (!dialog || dialog.kind !== 'joke') return false;
  if (!store.canManageJokes(userId)) {
    store.runtime.dialogs.delete(chatId);
    return false;
  }

  // /menu и служебные отменяют диалог
  if (text === '/menu' || text === BTN.MENU || text.startsWith('/')) {
    store.runtime.dialogs.delete(chatId);
    ctx.reply('Ввод отменён.', SEND_OPTS);
    return true;
  }

  // Нажатия кнопок меню анекдотов НЕ должны попадать в поле ввода:
  // отпускаем диалог (сброс) и даём обработать кнопку jokeAction.
  if (/^(✅|❌|👤|📝|⏱|🤖|🎲|➕|🗑|♻️|🏆|🎨|💬|⚪)/.test(text)) {
    store.runtime.dialogs.delete(chatId);
    return false;
  }

  const j = store.getJokes();
  switch (dialog.field) {
    case 'persona':
      if (text.length < 2 || text.length > 16) {
        ctx.reply('Ник должен быть от 2 до 16 символов (латиница/цифры/_). Пришлите ещё раз:', SEND_OPTS);
        return true;
      }
      store.saveJokes({ persona: text });
      break;
    case 'prompts_replace': {
      // Вариант В: весь пул одним сообщением, разделитель --- (три дефиса подряд)
      const list = text.split(/-{3,}/).map(s => s.trim()).filter(s => s.length >= 10);
      if (!list.length) {
        ctx.reply('Не нашёл ни одного промпта (мин. 10 символов каждый). Пришлите ещё раз, разделяя их строкой ---:', SEND_OPTS);
        return true;
      }
      store.saveJokes({ prompts: list });
      break;
    }
    case 'prompts_add': {
      const list = text.split(/-{3,}/).map(s => s.trim()).filter(s => s.length >= 10);
      if (!list.length) {
        ctx.reply('Не нашёл ни одного промпта (мин. 10 символов). Пришлите ещё раз:', SEND_OPTS);
        return true;
      }
      store.saveJokes({ prompts: [...store.getJokes().prompts, ...list] });
      break;
    }
    case 'prompts_delete': {
      const n = Number(text.trim());
      const j2 = store.getJokes();
      if (!Number.isInteger(n) || n < 1 || n > j2.prompts.length) {
        ctx.reply(`Пришлите номер от 1 до ${j2.prompts.length}:`, SEND_OPTS);
        return true;
      }
      if (j2.prompts.length === 1) {
        ctx.reply('Нельзя удалить единственный промпт. Сначала добавьте другой (➕ Добавить):', SEND_OPTS);
        return true;
      }
      const [removed] = j2.prompts.splice(n - 1, 1);
      store.saveJokes({ prompts: j2.prompts });
      ctx.reply(`🗑 Удалён промпт №${n}: «${esc(removed.slice(0, 60))}…»`, SEND_OPTS);
      break;
    }
    case 'interval': {
      // Парсер одной величины: "45" (мин), "2ч", "1ч30м" → минуты
      const parseOne = (s) => {
        const m = s.match(/^(?:(\d+)\s*ч)?\s*(?:(\d+)\s*м?)?$/i);
        if (!m || (!m[1] && !m[2])) return null;
        const total = Number(m[1] || 0) * 60 + Number(m[2] || 0);
        return (total >= 1 && total <= 720) ? total : null;
      };
      // Диапазон: "20-90", "20–90", "20 90" или одна величина "45" (min=max)
      const parts = text.split(/\s*(?:[-–—]|\s)\s*/).filter(Boolean);
      const values = parts.map(parseOne);
      if (values.some(v => v === null) || !values.length) {
        ctx.reply('Не понял. Пришлите диапазон «20-90» или одно значение «45» (минуты или «2ч», «1ч30м»):', SEND_OPTS);
        return true;
      }
      let lo = values[0];
      let hi = values[1] ?? values[0];
      if (lo > hi) [lo, hi] = [hi, lo];
      if (lo < 1 || hi > 720) {
        ctx.reply('Диапазон должен быть от 1 минуты до 12 часов. Пришлите ещё раз:', SEND_OPTS);
        return true;
      }
      store.saveJokes({ intervalMin: lo, intervalMax: hi });
      break;
    }
    case 'model':
      if (!/^[\w.\-]{3,64}$/.test(text)) {
        ctx.reply('Название модели выглядит странно. Пришлите ещё раз (например deepseek-v4.1-flash):', SEND_OPTS);
        return true;
      }
      store.saveJokes({ model: text });
      break;
    case 'color_hex': {
      const hex = text.replace(/^#/, '');
      if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
        ctx.reply('Неверный формат. Нужен hex из 6 символов: #FFAA00 или FFAA00. Пришлите ещё раз:', SEND_OPTS);
        return true;
      }
      const patch = dialog.extra?.target === 'textColor' ? { textColor: '#' + hex } : { personaColor: '#' + hex };
      store.saveJokes(patch);
      break;
    }
  }
  store.runtime.dialogs.delete(chatId);
  ctx.reply('✅ Сохранено.', { ...SEND_OPTS, reply_markup: kbJokes(store.getJokes()) });
  return true;
}

/** Кнопки меню анекдотов: настройка с диалогом или мгновенное действие. */
const JOKE_BUTTON_RE = /(Включить анекдоты|От чьего имени|Промпты|Добавить промпт|Удалить промпт|Заменить все|Интервал|Модель|Режим отбора|Цвет ника|Цвет текста|Свой hex|По умолчанию|Анекдот сейчас)/;

async function jokeAction(ctx, chatId, userId, text) {
  // Доступ к настройкам: владелец или все (если открыто в 🛡 Админ).
  // При закрытом доступе отвечаем понятно, а не «Не понял».
  if (!store.canManageJokes(userId)) {
    if (JOKE_BUTTON_RE.test(text)) {
      ctx.reply('🎭 Настройки анекдотов закрыты владельцем (см. 🛡 Админ).', SEND_OPTS);
      return true;
    }
    return false;
  }
  const j = store.getJokes();

  if (text.includes('Включить анекдоты')) {
    store.saveJokes({ enabled: !j.enabled });
    const now = store.getJokes();
    return ctx.reply(now.enabled
      ? `✅ Анекдоты включены. Следующий — случайно через ${now.intervalMin}–${now.intervalMax} мин${now.apiKey ? '' : '\n⚠️ Но ключ CometAPI не задан: /setllmkey КЛЮЧ'}.`
      : '❌ Анекдоты выключены.', { ...SEND_OPTS, reply_markup: kbJokes(now) });
  }
  if (text.startsWith('👤 От чьего имени')) {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'persona' });
    ctx.reply(`👤 Пришлите ник, от которого будут приходить анекдоты (сейчас: ${j.persona}):`, SEND_OPTS);
    return true;
  }
  if (text === '📝 Промпты') { await showPromptsMenu(ctx, chatId); return true; }
  if (text === BTN_JOKES_BACK || text === BTN.JOKES) { await sendJokesMenu(ctx, chatId, userId); return true; }
  if (text === '➕ Добавить промпт') {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'prompts_add' });
    ctx.reply('➕ Пришлите новый промпт (или несколько, разделяя строкой ---):', SEND_OPTS);
    return true;
  }
  if (text === '🗑 Удалить промпт') {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'prompts_delete' });
    const n = store.getJokes().prompts.length;
    ctx.reply(`🗑 Пришлите номер промпта для удаления (от 1 до ${n}):`, SEND_OPTS);
    return true;
  }
  if (text === '♻️ Заменить все') {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'prompts_replace' });
    ctx.reply('♻️ Пришлите новый набор промптов одним сообщением, разделяя строкой ---:', SEND_OPTS);
    return true;
  }
  if (text === '⏱ Интервал') {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'interval' });
    ctx.reply(`⏱ Пришлите диапазон для случайного интервала (сейчас: ${j.intervalMin}–${j.intervalMax} мин).\nПримеры: «20-90» (мин), «1-3» с «ч» — «1ч-3ч», одно значение «45» = всегда 45 мин:`, SEND_OPTS);
    return true;
  }
  if (text.startsWith('🤖 Модель')) {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'model' });
    ctx.reply(`🤖 Пришлите название модели CometAPI (сейчас: ${j.model}):`, SEND_OPTS);
    return true;
  }
  if (text.includes('Режим отбора')) {
    store.saveJokes({ judgeMode: !j.judgeMode });
    const now = store.getJokes();
    return ctx.reply(now.judgeMode
      ? '🏆 Режим отбора ВКЛЮЧЁН: каждый анекдот генерируется тремя вариантами, лучший выбирает модель-судья. Дольше (~30–60 сек) и дороже (~×3), но качество выше.'
      : 'Режим отбора выключен: один вариант за запрос.', { ...SEND_OPTS, reply_markup: kbJokes(now) });
  }
  // ---------- txt-шаблон (системный промпт + пул анекдотов) ----------
  if (text === '📄 Шаблон: скачать') {
    const { exportTemplate } = require('./jokes.js');
    const { InputFile } = require('node-telegram-bot-api');
    const content = exportTemplate();
    const date = new Date().toISOString().slice(0, 10);
    await ctx.api.sendDocument({ chat_id: chatId, document: new InputFile(Buffer.from(content, 'utf8'), `jokes-template-${date}.txt`), caption: '📄 Текущий применённый шаблон. Правьте [system] и [prompts], затем пришлите файл обратно («📄 Шаблон: загрузить»).' });
    return true;
  }
  if (text === '📄 Шаблон: загрузить') {
    store.runtime.dialogs.set(chatId, { kind: 'joke', field: 'template_file' });
    ctx.reply(
      '📄 Пришлите txt-файл шаблона (разделы [system] и [prompts], промпты разделяются строкой ---).\n' +
      'Скачать текущий: «📄 Шаблон: скачать».\nОтмена: /menu', SEND_OPTS);
    return true;
  }
  // ---------- цвета ника и текста ----------
  if (text.startsWith('🎨 Цвет ника') || text.startsWith('💬 Цвет текста')) {
    const { MC_COLORS } = require('./jokes.js');
    const isPersona = text.includes('ника');
    const current = isPersona ? j.personaColor : j.textColor;
    const square = (name) => {
      const hexMap = { red: '🟥', green: '🟩', yellow: '🟨', gold: '🟡',
        blue: '🟦', aqua: '🩵', white: '⚪', gray: '🩶',
        dark_red: '🔺', dark_green: '🟢', dark_blue: '🔵', dark_aqua: '🔷',
        dark_gray: '⬛', black: '⚫', light_purple: '🩷', dark_purple: '🟣' };
      return hexMap[name] ?? '⬜';
    };
    const rows = [];
    for (let i = 0; i < MC_COLORS.length; i += 2) {
      rows.push(MC_COLORS.slice(i, i + 2).map(([name, ru]) => ({
        text: `${square(name)} ${ru}`,
        callback_data: `color:${isPersona ? 'p' : 't'}:${name}`,
      })));
    }
    rows.push([
      { text: '🎨 Свой hex', callback_data: `color:${isPersona ? 'p' : 't'}:HEX` },
      { text: '⚪ По умолчанию', callback_data: `color:${isPersona ? 'p' : 't'}:RESET` },
    ]);
    rows.push([{ text: '⬅️ Анекдоты', callback_data: 'back:jokes' }]);
    return ctx.reply(
      `<b>${isPersona ? '🎨 Цвет ника' : '💬 Цвет текста'}</b>\n` +
      `Текущий: <b>${esc(current || 'по умолчанию')}</b>\nВыберите цвет:`,
      { ...SEND_OPTS, reply_markup: { inline_keyboard: rows } }), true;
  }
  if (text === '🎲 Анекдот сейчас') {
    ctx.reply('🎲 Генерирую анекдот…', SEND_OPTS);
    const { sendJokeNow } = require('./jokes.js');
    const r = await sendJokeNow();
    if (r.ok) {
      return ctx.reply(`🎲 В игровой чат отправлено:\n\n<i>${esc(r.joke)}</i>`, SEND_OPTS);
    }
    let hint = '';
    if (r.error.includes('сервер не запущен')) hint = '\n(сервер должен быть запущен)';
    if (r.error.includes('NO_KEY') || r.error.includes('/setllmkey')) hint = '\nЗадайте ключ: /setllmkey КЛЮЧ';
    return ctx.reply(`⚠️ Не получилось: ${esc(r.error)}${hint}${r.joke ? `\n\nСгенерированный текст (не отправлен):\n<i>${esc(r.joke)}</i>` : ''}`, SEND_OPTS);
  }
  return false;
}

// ---------- меню промптов (вариант В: пул + точечное удаление) ----------

function showPromptsMenu(ctx, chatId) {
  const j = store.getJokes();
  const list = j.prompts
    .map((p, i) => `${i + 1}. <i>${esc(p.length > 100 ? p.slice(0, 100) + '…' : p)}</i>`)
    .join('\n');
  return ctx.reply(
    `<b>📝 Пул промптов</b> (${j.prompts.length} шт.)\n\n` +
    `${list}\n\n` +
    `Каждый анекдот использует случайный промпт из пула (без повторов подряд). ` +
    `Кнопки ниже: добавить, удалить по номеру или заменить весь набор.`,
    { ...SEND_OPTS, reply_markup: {
      keyboard: [
        [{ text: '➕ Добавить промпт' }, { text: '🗑 Удалить промпт' }],
        [{ text: '♻️ Заменить все' }],
        [{ text: '⬅️ Анекдоты' }],
      ],
      resize_keyboard: true,
    } });
}

/** Приём txt-шаблона (document): скачать файл, распарсить, применить. */
async function onTemplateFile(ctx, chatId, userId, doc) {
  const { parseTemplate } = require('./jokes.js');
  const fileName = doc.file_name ?? 'файл';
  if (!/\.txt$/i.test(fileName)) {
    return ctx.reply(`⚠️ Жду .txt файл, а пришло: <code>${esc(fileName)}</code>`, SEND_OPTS);
  }
  if (doc.file_size > 512 * 1024) {
    return ctx.reply('⚠️ Файл слишком большой (лимит 512 КБ).', SEND_OPTS);
  }
  try {
    // Библиотека: getFile даёт file_path, контент качаем с api.telegram.org/file/bot<token>/
    const f = await ctx.api.getFile({ file_id: doc.file_id });
    const res = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${f.file_path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} при скачивании файла`);
    const content = await res.text();

    const parsed = parseTemplate(content);
    if (parsed.error) {
      return ctx.reply(`⚠️ Шаблон не применён: ${esc(parsed.error)}`, SEND_OPTS);
    }
    store.saveJokes(parsed);
    const { activeSystemPrompt } = require('./jokes.js');
    const sys = parsed.systemPrompt !== undefined ? parsed.systemPrompt : activeSystemPrompt();
    const j = store.getJokes();
    return ctx.reply(
      `✅ Шаблон применён.\n\n` +
      `Системный промпт: <i>${esc(sys.slice(0, 100))}${sys.length > 100 ? '…' : ''}</i>\n` +
      `Промптов в пуле: <b>${j.prompts.length}</b>`,
      { ...SEND_OPTS, reply_markup: kbJokes(j) });
  } catch (e) {
    log.error('template file:', e?.message ?? e);
    return ctx.reply(`⚠️ Не удалось обработать файл: ${esc(e?.message ?? e)}`, SEND_OPTS);
  }
}

// ---------- админ-меню ----------

const BTN_ADM = {
  JOKES_ACCESS: '🔓 Доступ к анекдотам для всех',
  BACK: '⬅️ Меню',
};

function kbAdmin() {
  return {
    keyboard: [
      [{ text: `📊 Расход API YourControl` }],
      [{ text: `${store.jokesOpenToAll() ? '🔒' : '🔓'} Доступ к анекдотам для всех` }],
      [{ text: BTN.MENU }],
    ],
    resize_keyboard: true,
  };
}

function cmdAdmin(ctx, chatId, userId) {
  if (!store.isOwner(userId)) {
    return ctx.reply('🛡 Админ-настройки доступны только владельцу.', SEND_OPTS);
  }
  const open = store.jokesOpenToAll();
  return ctx.reply(
    `<b>🛡 Админ-настройки</b>\n\n` +
    `Доступ к настройкам анекдотов: <b>${open ? 'у всех пользователей с доступом к боту' : 'только у владельца'}</b>\n` +
    `Пользователей с доступом к боту: ${store.getAllowedUsers().length}\n\n` +
    `Кнопка «Расход API» покажет загрузку лимита YourControl за скользящий час.`,
    { ...SEND_OPTS, reply_markup: kbAdmin() });
}

function adminAction(ctx, chatId, userId, text) {
  if (!store.isOwner(userId)) return false;
  if (text.includes('Доступ к анекдотам')) {
    const next = !store.jokesOpenToAll();
    store.setJokesOpenToAll(next);
    return ctx.reply(
      next
        ? '🔓 Настройки анекдотов открыты всем пользователям бота.'
        : '🔒 Настройки анекдотов снова только у владельца.',
      { ...SEND_OPTS, reply_markup: kbAdmin() });
  }
  if (text.includes('Расход API')) {
    const { getApiUsage } = require('./ptero');
    const u = getApiUsage();
    const byEndpoint = Object.entries(u.byEndpoint)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `• ${esc(k)}: ${v}`)
      .join('\n');
    return ctx.reply(
      `<b>📊 Расход API YourControl</b>\n\n` +
      `За скользящий час: <b>${u.count}</b> из ${u.limit} запросов\n` +
      (u.remaining != null ? `Панель подтверждает остаток: <b>${u.remaining}</b>\n` : '') +
      (byEndpoint ? `\n<b>По типам:</b>\n${byEndpoint}` : '') +
      `\n\n<i>Счётчик считает запросы с момента старта бота; окно — 1 час.` +
      `${u.count === 0 ? ' Пока запросов не было.' : ''}</i>`,
      { ...SEND_OPTS, reply_markup: kbAdmin() });
  }
  return false;
}

// ---------- проче�� ----------

const BTN_JOKES_BACK = '⬅️ Анекдоты';

function showHelp(ctx) {
  return ctx.reply(
    '<b>Команды</b>\n/start — регистрация и меню\n/id — мой ID\n/menu — меню\n\n' +
    '<b>Для владельца</b>\n/setkey КЛЮЧ — API-ключ YourControl\n/allow ID — дать доступ\n' +
    '/setllmkey КЛЮЧ — ключ CometAPI (анекдоты)\n\n' +
    'Кнопки: 📊 Статус, ⚡ Питание, 🌐 Сервисы, 🔔 Уведомления, 🎭 Анекдоты, 🛡 Админ. Панель — кнопка меню ☰', SEND_OPTS);
}

function apiError(ctx, r) {
  const hints = {
    401: 'Ключ невалиден. Обновите: /setkey КЛЮЧ',
    403: 'Ключ без прав на этот сервер.',
    404: 'Эндпоинт недоступен, или неверный serverId.',
    429: 'Лимит API (300/час). Подождите.',
  };
  return ctx.reply(`⚠️ Ошибка API: ${esc(r.error ?? r.status)}\n${hints[r.status] ?? ''}`, SEND_OPTS);
}

module.exports = { registerHandlers, BTN, KB };
