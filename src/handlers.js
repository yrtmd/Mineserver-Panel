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
    const text = (ctx.message?.text ?? '').trim();
    if (!text || !chatId || !userId) return;

    // Служебная команда доступна всем
    if (text === '/id') {
      return ctx.reply(`Ваш ID: <code>${userId}</code>, чат: <code>${chatId}</code>`, SEND_OPTS);
    }

    if (!allowed(userId)) return; // молчаливый отказ чужим

    try {
      if (text.startsWith('/setkey ')) return await onSetKey(ctx, chatId, userId, text);
      if (text.startsWith('/allow ')) return await onAllow(ctx, chatId, userId, text);
      if (text === '/help') return showHelp(ctx);
      if (text === '/menu' || text === BTN.MENU) return menuWithKb(ctx);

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

      if (text === BTN.START) return await doPower(ctx, chatId, 'start');
      if (text === BTN.RESTART) return await doPower(ctx, chatId, 'restart');
      if (text === BTN.STOP) return await doPower(ctx, chatId, 'stop');
      if (text === BTN.KILL) return await doPower(ctx, chatId, 'kill');
      if (text === BTN.BACKUP) return await doBackup(ctx, chatId);

      if (/^[✅❌]/.test(text)) return await toggleNotify(ctx, chatId, text);

      return ctx.reply('Не понял. Нажмите ⬅️ Меню или /help', { ...SEND_OPTS, reply_markup: KB.main });
    } catch (e) {
      log.error('message handler:', e?.message ?? e);
    }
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

// ---------- прочее ----------

function showHelp(ctx) {
  return ctx.reply(
    '<b>Команды</b>\n/start — регистрация и меню\n/id — мой ID\n/menu — меню\n\n' +
    '<b>Для владельца</b>\n/setkey КЛЮЧ — API-ключ YourControl\n/allow ID — дать доступ\n\n' +
    'Кнопки: 📊 Статус, ⚡ Питание, 🌐 Сервисы, 🔔 Уведомления. Панель с графиками — кнопка меню ☰', SEND_OPTS);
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
