# Minecraft Server Bot (bothost.ru)

Бот управления сервером Minecraft 1.21.1 (All the Mods 10) на Pterohost / YourControl.
Node.js 18+, long polling, хостинг — [bothost.ru](https://bothost.ru/) (тариф Pro).

Старая версия под Telegram Serverless (если доступ всё-таки откроют) — в
`backup/telegram-serverless-2026-12-16/`.

## Возможности

- ▶️⏹🔄 Старт / стоп / рестарт / kill кнопками
- 📊 Статус: состояние (запущен/останавливается/…), аптайм, CPU/RAM/диск/сеть, игроки
- 📈 Мониторинг: юникод-спарклайны CPU/RAM/игроков
- 🖥 HTML-виджет (Bot API 10.4 `sendWidget`): живые SVG-графики CPU/RAM/игроков,
  автообновление каждые 2 мин и по тапу «Обновить» (нужен свежий клиент Telegram)
- 🌐 Статус сервисов Pterohost (Uptime Kuma JSON) + алерты о падениях
- 🔔 Настраиваемые уведомления: старт/стоп сервера, вход/выход игроков, статус сервисов
- 💾 Бэкап: `simplebackups backup start` + размер и время из вывода мода в логе
- 🧮 TPS: `spark tps` с чтением вывода из `logs/latest.log`

## Структура

```
index.js                 # точка входа: polling + фоновые циклы
src/
├─ bot.js                # создание бота (node-telegram-bot-api v2, ctx-стиль)
├─ handlers.js           # команды, кнопки, виджет-запросы
├─ monitor.js            # фоновый цикл: метрики, диффы, уведомления
├─ ptero.js              # клиент YourControl API + Pterodactyl client API
├─ kuma.js               # статус-страница Pterohost (Uptime Kuma)
├─ widget.js             # генерация HTML виджета + chat_data
├─ store.js              # персистентность: JSON-файлы в data/
├─ fmt.js                # форматирование, парсеры spark/SimpleBackups
├─ config.js             # НАСТРОЙКИ (serverId и др.)
└─ log.js
data/                    # персистентные данные (постоянный том!)
.env                     # BOT_TOKEN (не в git)
```

## Локальный запуск (проверка)

```bash
npm install
cp .env.example .env      # вписать BOT_TOKEN от @BotFather
node index.js
```

## Деплой на bothost.ru (тариф Pro)

1. **@BotFather** → `/newbot` → получить токен.

2. **Панель bothost** → создать бота → тип **Node.js**. Подключить Git-репозиторий
   (Pro поддерживает Git Push деплой) или загрузить файлы через веб-интерфейс.

3. **Env-переменные** (панель bothost → настройки бота):
   - `BOT_TOKEN` — токен от BotFather
   - `DATA_DIR=/app/data` — каталог данных
   - `SERVER_ID` — UUID сервера из URL панели (`https://gcp.pterohost.com/server/<UUID>`)

4. **Volume**: смонтировать постоянный том в `/app/data` — там будут настройки,
   подписки и история метрик (иначе теряются при рестарте контейнера).

5. **Домен для Mini App**: в настройках бота bothost включите «Использовать домен»
   — получите `https://botXXXX.bothost.tech`. Впишите его в env `WEBAPP_URL`
   (https://botXXXX.bothost.tech). Порт — 3000 (или задайте `PORT`).
   В @BotFather: /newapp или Bot Settings → Menu Button → укажите этот URL
   (опционально — тогда приложение открывается и по кнопке меню).

6. **Стартовая команда**: `npm start` (или `node index.js`).
   bothost автоматически ставит `node_modules` из `package-lock.json` при сборке.

7. Запустить. В чате с ботом:
   - `/start` — первый запустивший становится владельцем
   - `/setkey КЛЮЧ` — API-ключ YourControl (панель → Account → API → API Ключи)
     (бот сразу удаляет сообщение с ключом из чата)
   - `/id` — свой ID; владелец даёт доступ: `/allow ID`

## Лимиты

| Что | Лимит | Использование |
|---|---|---|
| YourControl API | 300 зап/час | ~90/час (цикл 2 мин: stats + list + лог) |
| bothost Pro | 4 vCPU / 2 GB RAM | с запасом |

## Проверено

- Парсеры `spark tps` (TPS 1м/5м/15м + mean tick) и SimpleBackups
  («Backup completed in 10.966s (286.5 MB | 5.6 GB)» — реальный формат)
- Валидация initData Mini App: подделка и просроченная — отклоняются
- Метрики: /resources Pterohost (uptime в мс, лимиты из /api/client)
- Персистентность store: токен, владелец, доступ, подписки

## Риски (проверить при первом запуске)

1. **Питание/консоль** — стандартные Pterodactyl-эндпоинты (`/power`, `/command`),
   подтверждены живой проверкой (`POST /command` → 204).
2. **Чтение лога** — `files/contents`, работает (проверено).
3. **Mini App** — нужен домен bothost (шаг 5) и env `WEBAPP_URL`.
