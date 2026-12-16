/**
 * Хендлеры: команды, reply-кнопки, виджет. node-telegram-bot-api v2 (ctx).
 */
const { config } = require('./config');
const { store } = require('./store');
const { getStats, getQuery, sendPower, sendCommand } = require('./ptero');
const { collectOnce } = require('./monitor');
const { pollStatusPage } = require('./kuma');
const {
  STATE_RU, esc, fmtBytes, fmtUptime, resourceLines, sparkline,
} = require('./fmt');
const { widgetHtml, widgetDataFrom } = require('./widget');
const { log } = require('./log');

const BTN = {
  STATUS: '📊 Статус',
  MONITOR: '📈 Мониторинг',
  POWER: '⚡ Питание',
  SERVICES: '🌐 Сервисы',
  SETTINGS: '⚙️ Настройки',
  START: '▶️ Старт',
  STOP: '⏹ Стоп',
  RESTART: '🔄 Рестарт',
  KILL: '💀 Kill',
  BACKUP: '💾 Бэкап',
  WIDGET: '🖥 Виджет',
  MENU: '⬅️ Меню',
};

const KB = {
  main: {
    keyboard: [
      [{ text: BTN.STATUS }, { text: BTN.MONITOR }],
      [{ text: BTN.POWER }, { text: BTN.SERVICES }],
      [{ text: BTN.SETTINGS }],
    ],
    resize_keyboard: true,
  },
  power: {
    keyboard: [
      [{ text: BTN.START }, { text: BTN.RESTART }],
      [{ text: BTN.STOP }, { text: BTN.KILL }],
      [{ text: BTN.BACKUP }, { text: BTN.STATUS }],
      [{ text: BTN.MENU }],
    ],
    resize_keyboard: true,
  },
};

function kbSettings(notify) {
  return {
    keyboard: [
      [{ text: `${notify & 1 ? '✅' : '❌'} Старт/стоп сервера` },
       { text: `${notify & 2 ? '✅' : '❌'} Вход/выход игроков` }],
      [{ text: `${notify & 4 ? '✅' : '❌'} Статус сервисов` },
       { text: BTN.WIDGET }],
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
    if (!allowed(userId)) return;
    return ctx.reply('👋 Главное меню:', { ...SEND_OPTS, reply_markup: KB.main });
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
      if (text === '/menu' || text === BTN.MENU) return ctx.reply('Главное меню:', { ...SEND_OPTS, reply_markup: KB.main });

      if (text === BTN.STATUS) return await cmdStatus(ctx, chatId);
      if (text === BTN.MONITOR) return await cmdMonitor(ctx, chatId);
      if (text === BTN.POWER) return ctx.reply('Управление питанием:', { ...SEND_OPTS, reply_markup: KB.power });
      if (text === BTN.SERVICES) return await cmdServices(ctx, chatId);
      if (text === BTN.SETTINGS) {
        return ctx.reply('⚙️ Уведомления и виджет:', { ...SEND_OPTS, reply_markup: kbSettings(store.getNotify(chatId)) });
      }

      if (text === BTN.START) return await doPower(ctx, chatId, 'start');
      if (text === BTN.RESTART) return await doPower(ctx, chatId, 'restart');
      if (text === BTN.STOP) return await doPower(ctx, chatId, 'stop');
      if (text === BTN.KILL) return await doPower(ctx, chatId, 'kill');
      if (text === BTN.BACKUP) return await doBackup(ctx, chatId);

      if (text === BTN.WIDGET) return await sendWidget(ctx, chatId);

      if (/^[✅❌]/.test(text)) return await toggleNotify(ctx, chatId, text);

      return ctx.reply('Не понял. Нажмите ⬅️ Меню или /help', { ...SEND_OPTS, reply_markup: KB.main });
    } catch (e) {
      log.error('message handler:', e?.message ?? e);
    }
  });

  // ---------- виджет: тап «Обновить» ----------
  bot.on('widget_query', async (ctx) => {
    const wq = ctx.update.widget_query;
    if (!wq) return;
    if (!allowed(ctx.from?.id)) return api.answerWidgetQuery({ widget_query_id: wq.id }).catch(() => {});
    if (wq.data !== 'refresh') {
      return api.answerWidgetQuery({ widget_query_id: wq.id, data: 'unknown' }).catch(() => {});
    }

    const res = await collectOnce();
    if (!res.ok) {
      return api.answerWidgetQuery({ widget_query_id: wq.id, data: `Ошибка: ${res.error}` }).catch(() => {});
    }

    store.pushMetricPoint(res.point);
    const chatId = wq.chat?.id;
    if (chatId) {
      const data = widgetDataFrom(store.getHistory(), res.stats, res.query);
      try { await api.editMessageWidgetData({ chat_id: chatId, message_id: wq.message_id, chat_data: data }); }
      catch (e) { log.warn('editMessageWidgetData:', e?.message ?? e); }
    }
    return api.answerWidgetQuery({ widget_query_id: wq.id }).catch(() => {});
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

// ---------- статус / мониторинг ----------

async function cmdStatus(ctx, chatId) {
  const s = await getStats();
  if (!s.ok) return apiError(ctx, s);
  const q = await getQuery();
  const query = q.ok ? q.query : null;
  const st = s.stats;

  const lines = [
    '<b>🖥 Сервер</b>',
    `Состояние: <b>${STATE_RU[st.state] ?? esc(st.state)}</b>`,
    `Аптайм: ${fmtUptime(st.uptimeSec)}`,
    '',
  ];
  if (query) {
    lines.push(`👥 Игроки: <b>${query.players}</b>${query.maxPlayers ? ` / ${query.maxPlayers}` : ''}`);
    if (query.names.length) lines.push(`На сервере: ${esc(query.names.join(', '))}`);
    if (query.version) lines.push(`Версия: ${esc(query.version)}`);
    lines.push('');
  }
  lines.push(...resourceLines(st).map(l => `<code>${l}</code>`));
  lines.push('', `<i>Сеть (сессия): ↓${fmtBytes(st.rx)} ↑${fmtBytes(st.tx)}</i>`);
  return ctx.reply(lines.join('\n'), { ...SEND_OPTS, reply_markup: KB.main });
}

async function cmdMonitor(ctx, chatId) {
  const s = await getStats();
  if (!s.ok) return apiError(ctx, s);
  const q = await getQuery();
  const query = q.ok ? q.query : null;
  const st = s.stats;
  const memPct = st.memLimit ? Math.round((st.memUsed / st.memLimit) * 100) : 0;
  const diskPct = st.diskLimit ? Math.round((st.diskUsed / st.diskLimit) * 100) : 0;

  const recent = store.getHistory().slice(-40);
  const lines = [
    '<b>📈 Мониторинг</b>',
    `Состояние: ${STATE_RU[st.state] ?? esc(st.state)} · Аптайм ${fmtUptime(st.uptimeSec)}`,
    '',
    `CPU ${Math.round(st.cpu)}%  ${sparkline(recent.map(p => p.cpu), 100) || '<i>история копится…</i>'}`,
    `RAM ${memPct}% (${fmtBytes(st.memUsed)}/${fmtBytes(st.memLimit)})  ${sparkline(recent.map(p => p.memPct), 100)}`,
    `Диск ${diskPct}%`,
    `Игроки ${query ? `${query.players}/${query.maxPlayers}` : '—'}  ${sparkline(recent.map(p => p.players), 10)}`,
    '',
    '<i>Полные графики: ⚙️ Настройки → 🖥 Виджет</i>',
  ];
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
  store.runtime.commandWaits.set(chatId, { kind: 'backup', startedAt: Math.floor(Date.now() / 1000) });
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

// ---------- настройки ----------

async function toggleNotify(ctx, chatId, text) {
  let bit = 0;
  if (text.includes('Старт/стоп')) bit = 1;
  else if (text.includes('Вход/выход')) bit = 2;
  else if (text.includes('Статус сервисов')) bit = 4;
  if (!bit) return;
  const notify = store.toggleNotify(chatId, bit);
  return ctx.reply(notify & bit ? '✅ Включено.' : '❌ Выключено.',
    { ...SEND_OPTS, reply_markup: kbSettings(notify) });
}

// ---------- виджет ----------

async function sendWidget(ctx, chatId) {
  const old = store.getWidgets()[chatId];
  if (old?.messageId) {
    ctx.api.deleteMessage({ chat_id: chatId, message_id: old.messageId }).catch(() => {});
  }
  const hist = store.getHistory();
  const stats = hist.at(-1) ?? null;
  try {
    const msg = await ctx.api.sendWidget({
      chat_id: chatId,
      html: widgetHtml(),
      chat_data: widgetDataFrom(hist, stats, null),
      width: 380,
      height: 480,
      allow_queries: true,
    });
    store.setWidget(chatId, msg.message_id);
    return ctx.reply('🖥 Виджет отправлен. Обновляется автоматически каждые 2 минуты.', SEND_OPTS);
  } catch (e) {
    return ctx.reply(
      `⚠️ Виджет не поддержан (${esc(e?.message ?? e)}).\n` +
      `Нужен свежий клиент Telegram (Bot API 10.4+). Текстовые графики: 📈 Мониторинг.`, SEND_OPTS);
  }
}

// ---------- прочее ----------

function showHelp(ctx) {
  return ctx.reply(
    '<b>Команды</b>\n/start — регистрация и меню\n/id — мой ID\n/menu — меню\n\n' +
    '<b>Для владельца</b>\n/setkey КЛЮЧ — API-ключ YourControl\n/allow ID — дать доступ\n\n' +
    'Кнопки: 📊 Статус, 📈 Мониторинг, ⚡ Питание, 🌐 Сервисы, ⚙️ Настройки', SEND_OPTS);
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
