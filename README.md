# @sh4de/dsh-mcp-hub

**English summary.** `@sh4de/dsh-mcp-hub` is a DeepSeek Harness (DSH) plugin that replaces
`@deepseek-ai/dsh-mcp-manager`: it provides the `ctx.mcpManager` service itself, registers
MCP servers over Streamable HTTP with a prioritized list of direct and SSH-tunneled
upstreams (health checks, failover, return to the preferred upstream), and ships a native
DSH Go panel, a Web settings section and a server/upstream editor. MIT licensed.

`@sh4de/dsh-mcp-hub` — Host-плагин DeepSeek Harness (Cordis bundle) с собственным менеджером
MCP-серверов и нативным UI. Он заменяет `@deepseek-ai/dsh-mcp-manager`, предоставляя
совместимый сервис `ctx.mcpManager`, и добавляет к нему мультиапстримы direct/SSH,
проверку здоровья, failover и редактор серверов.

## Возможности

- **Менеджер MCP (`ctx.mcpManager`)**: `register`, `list`, `restart`, `probe`, `watch`,
  `whenSettled`, `startAuthorization`, `cancelAuthorization`, `signOut`; событие
  `mcp-manager/status`; strict Remote-эндпоинты `mcpManager/probe|restart|watch` через
  манифест `./typert`. Совместим с `mcp-account`, коннекторами
  (`remote.mcpManager.probe`) и SDK (`whenSettled`).
- **Мультиапстримы**: у каждого сервера список апстримов по приоритету — прямые URL и
  SSH-туннели `ssh -N -T -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>`. Плагин
  следит за здоровьем активного апстрима, переключается на следующий доступный и
  возвращается к более приоритетному, когда тот снова доступен.
- **Нативная панель DSH Go**: статусы, ручное переключение, «Проверить»/«Авто» и
  редактор серверов/апстримов/заголовков.
- **Веб-секция** в DSH Web UI: `Settings → MCP-хаб` (или через строку плагина в
  Plugins) с тем же набором действий и форм.
- **Секреты не показываются**: значения заголовков, `userinfo`/`pathname`/`query` URL,
  `identityFile`, `options`, `extraArgs` не попадают в панель, веб-секцию и логи.

## Требования и установка

- DSH `0.3.0-rc.2` (Host), Node 24+, OpenSSH `ssh` в `PATH` (только ключевая
  аутентификация: `BatchMode=yes`).
- Для панели DSH Go — DSH Go v1.5+ (prompt-формы редактора требуют v1.5).

Установка:

- **plugin_manager**: `install_bundle` с npm-пакетом `@sh4de/dsh-mcp-hub` или с локальным
  каталогом плагина.
- **CLI/UI**: `dsh plugin --profile <profile> add @sh4de/dsh-mcp-hub` (из npm) или
  `dsh plugin --profile <profile> add <путь-к-каталогу>` (локально); либо в Web UI:
  **Plugins → Add plugin**.
- **Разработка**: `pnpm install` в каталоге плагина (зависимости:
  `@deepseek-ai/dsh-mcp-client`, `@deepseek-ai/dsh-typert-protocol`,
  `@deepseek-ai/dsh-credentials`, `@deepseek-ai/schemastery`, `zod`; peer-зависимости
  тянет pnpm).

Плагин — Cordis bundle (`cordis.patch.yml` вставляет строку `id: mcp-hub`,
`name: '@sh4de/dsh-mcp-hub'`) и client-плагин (`dsh.client`, `exports["./client"]`). После
установки или изменения Host-части (`index.js`, `manager.js`, `hub-remote.js`,
`typert.host.js`) перезапустите движок; после изменения `client.js`/`package.json`
обновите страницу Web UI.

## Быстрый старт

Строка плагина переопределяется в профиле
`$DSH_HOME/profiles/<profile>/cordis.patch.yml` по `id: mcp-hub`; `config` заменяет
конфиг строки целиком:

```yaml
- id: mcp-hub
  name: '@sh4de/dsh-mcp-hub'
  config:
    servers:
      my-mcp:
        upstreams:
          - name: direct
            type: direct
            url: http://mcp.internal.example:7333/   # или http://127.0.0.1:7333/
          - name: via-ssh
            type: ssh
            ssh:
              host: ssh.example          # alias из ~/.ssh/config или user@host
              user: user
              port: 22
              identityFile: ~/.ssh/id_ed25519
            remoteHost: 127.0.0.1
            remotePort: 7333
        mcp:
          path: /
          headers:
            Authorization: 'Bearer ${credential:MY_MCP_TOKEN}'
          toolLoading: on-demand
          reconnect:
            enabled: true
          startupTimeoutMs: 30000
```

Имя сервера (`my-mcp`) — общее пространство имён сервиса `ctx.mcpManager` (с ним же
регистрируют серверы другие плагины). Если имя занято, `register` вернёт
`mcp-manager: server "my-mcp" is already configured or registered`; плагин залогирует
ошибку и остановит только этот сервер.

**Секреты.** Заголовки и URL хранятся в профильном конфиге, поэтому литеральные токены
видны в файле. Предпочтительно писать `${credential:ИМЯ}` — значение разрешает
mcp-client; в панели, веб-секции и логах значения заголовков не отображаются.

## Поля конфига

Общие поля корня `config` (значения по умолчанию):

| Поле | По умолчанию | Смысл |
| --- | --- | --- |
| `sshCommand` | `ssh` | исполняемый файл ssh |
| `probeTimeoutMs` | `2000` | таймаут HTTP-пробы (GET); он же `ConnectTimeout` ssh = `ceil(probeTimeoutMs/1000)` |
| `healthCheckIntervalMs` | `5000` | период проверки активного апстрима |
| `failuresBeforeSwitch` | `2` | сколько подряд неудачных проверок до переключения |
| `returnToPreferred` | `true` | возвращаться к более приоритетному апстриму |
| `preferredRecheckMs` | `30000` | период проверки более приоритетных апстримов |
| `retryDelayMs` | `3000` | пауза, когда нет ни одного доступного апстрима |
| `sshStartupTimeoutMs` | `15000` | сколько ждать готовности SSH-туннеля |
| `killTimeoutMs` | `2000` | сколько ждать exit после SIGTERM до SIGKILL |

`servers.<name>`:

- `upstreams` — непустой массив, порядок = приоритет (первый доступный активен).
  - `{ name?, type: 'direct', url, headers? }` — `url` обязателен, только `http://` или
    `https://`; поле `path` у direct отклоняется (путь включайте в `url`).
  - `{ name?, type: 'ssh', ssh: { host, user?, port?, identityFile?, options?, extraArgs? },
    remoteHost, remotePort, localPort?, headers?, path? }` — `host` и `remoteHost`
    непустые, `remotePort` 1..65535, `localPort` 0..65535 (0/не задан — один раз
    выделяется свободный loopback-порт и переиспользуется при реконнектах; явный
    `localPort > 0` не должен повторяться внутри сервера и между серверами).
- `mcp` — общие параметры регистрации: `path` (только для ssh-апстримов, по умолчанию
  `/`), `headers`, `toolLoading` (`eager` | `on-demand`), `reconnect`
  (`enabled`, `initialDelayMs`, `maxDelayMs`, `maxAttempts`), `startupTimeoutMs`,
  `toolCallTimeoutMs`, `closeTimeoutMs`, `oauth` (объект OAuth-конфига mcp-client для
  streamable-http; несовместим с заголовком `Authorization`).

Таймеры должны быть положительными числами не больше `2147483647`. Корневые поля
описаны в схеме как `z.any().default(...)` (неверный тип не роняет загрузку плагина;
ошибку поля сообщит валидация сервера), `servers` — volatile-поле с `role('secret')`
(редактируется через `settings.mutate`, не уходит в redact-синк/describe).

## Адреса и имена в редакторе

- `direct`: полный `http://` или `https://` URL (путь можно включать).
- `ssh`: `[user@]sshHost[:port] remoteHost:remotePort` — два токена через пробел,
  например `user@ssh.example:22 127.0.0.1:7333`; порты 1..65535; IPv6 и хосты/имена,
  начинающиеся с `-`, не поддерживаются. `identityFile` через редактор не задаётся —
  ssh берёт ключ из config/agent.
- Имя апстрима генерируется: `direct-<host>` для direct и `ssh-<host>` для ssh; при
  совпадении с существующим именем того же сервера добавляется `-2`, `-3`, … (для
  добавления; при правке имя сохраняется).
- При изменении апстрима адрес вводится заново целиком: старый URL/ssh-хост в формах
  не показываются. Сохраняются все прочие поля старого апстрима (`name`,
  `identityFile`, `options`, `extraArgs`, `localPort`, `headers`, `path`), тип
  определяется по адресу (`http(s)://` → direct, иначе ssh).

## Поведение: проверка, failover, «Авто»

- Каждый сервер держит супервизор: проверяет активный апстрим HTTP-пробой; после
  `failuresBeforeSwitch` неудач переключается на следующий доступный, при отсутствии
  доступных повторяет попытку через `retryDelayMs`.
- При переключении регистрация в `ctx.mcpManager` пересоздаётся с новым URL (краткий
  обрыв MCP-соединения/туннеля). Смерть SSH-туннеля после готовности перезапускает его
  на том же `localPort` без перерегистрации.
- `returnToPreferred`: когда активен не самый приоритетный апстрим, более
  приоритетные проверяются не чаще `preferredRecheckMs`; при успехе происходит возврат.
- Событие `mcp-manager/status` со `state: 'failed'` запускает ограниченный restart
  (не чаще cooldown, не более 3 раз на регистрацию) при восстановимых причинах
  (`gave-up`, `reconnect-disabled`, `load`); необратимые (`cleanup`,
  `unclosed-generation`) не перезапускаются, а апстрим считается недоступным и
  происходит failover.
- Ручной выбор (панель/веб-секция) выставляет `manualIndex` только после успешного
  переключения и держится до кнопки «Авто» (`clearManual`) или отказа активного
  апстрима. Пока ручной режим активен, `returnToPreferred` не выполняется. «Авто»
  инкрементит эпоху и снимает ручной режим; `requestCheck()`/`clearManual()` возвращают
  `false` для остановленного/освобождённого сервера.
- Состояние сервера: `{ name, activeIndex, manual, stopped, disposed, running,
  lastError, upstreams }`; `lastError` заполняется при необратимых ошибках
  (коллизия/валидация register, падение супервизора). Остановленный сервер помечается
  «остановлен», исключается из счётчика активных; действия для него отклоняются.

## Панель DSH Go

В манифесте объявлен блок `dshGo` (v1) с панелью `mcp-hub` («MCP-хаб» / «MCP hub»,
иконка `link`, placement `session.tab` и `features`). Панель регистрируется через
`ctx.inject(['dshGo'], …)`; без сервиса `dshGo` плагин работает без неё. Панель видна и
при пустом `servers`/`servers: null`; данные обновляются каждые 1.5 с.

- `summary`: `Серверов: N · активных: K`; «Серверы не настроены» при пустом конфиге;
  «Серверы не запущены — проверьте конфиг», если серверы заданы, но ни один не стартовал.
- `list` апстримов: `сервер · апстрим`, подпись `тип: detail` (direct — только
  `scheme://host[:port]`; ssh — `[user@]host[:port] → remoteHost:remotePort`), метка
  «активен»/«выбран вручную»/«резерв»/«остановлен».
- `options` с id `switch`: ручное переключение `сервер → апстрим` (до 8 вариантов).
- Кнопки «Проверить» (`requestCheck` у всех серверов), «Авто» (`clearManual`), а также
  редактор: «Добавить сервер», «Добавить апстрим», «Изменить апстрим», «Удалить»,
  «Заголовок» — prompt-формы DSH Go v1.5.
- Редактор пишет только `servers` через `settings.mutate(ns, ops)`; `ns` — id строки
  профиля (`ctx.fiber.entry.options.id`, fallback `mcp-hub`). Операции: `set` сервера,
  `set ['servers', server, 'upstreams', <длина>]` (добавление), `set` по индексу
  (правка), `unset` индекса (удаление апстрима; последний удалить нельзя), `unset`
  сервера, `set`/`unset` заголовка (регистронезависимо, по фактическому ключу;
  отсутствующий при удалении → «Заголовок не найден»).
- Цели в select кодируются именем: `upstream|<server>|<name>` / `server|<server>`.
  Если апстрим удалили/переставили извне, панель вернёт «Цель изменилась — откройте
  заново» и ничего не запишет.
- `saveOps` не ждёт `reconcile`: после `settings.mutate` сразу возвращает успех, а
  рантаймы обновляет подписчик `loader/volatile-update` (страховочный проход — в
  следующем тике). Поэтому сохранение не блокируется, но правка пересоздаёт рантайм
  сервера (краткий обрыв MCP/ssh).
- Ограничения: prompt-формы требуют DSH Go v1.5; select-поля до 12 вариантов (иначе
  тост «Слишком много серверов/целей»), длинные подписи обрезаются до 24 символов;
  при отсутствии сервиса `settings` — «Настройки недоступны»; значения заголовков не
  показываются и не логируются; `settings.update` делает deep-merge, поэтому удаление
  ключей — только через `mutate unset` (удаление сервера из верхнего слоя может
  обнажить запись из базового слоя); правка затрагивает только `servers`, остальные
  поля конфига меняются override строки в профиле/через settings.

## Веб-секция (Settings → MCP-хаб / Plugins → MCP-хаб)

Веб-клиент (`client.js`, `dsh.client` в `package.json`, `exports["./client"]`)
регистрирует секцию настроек `mcp-hub` (порядок 30) в слоте `settings.section`. Она
открывается в DSH Web UI через **Settings → MCP-хаб** или через строку плагина
`@sh4de/dsh-mcp-hub` в **Plugins**.

Host-сервис `ctx.mcpHub` (`hub-remote.js`, `McpHub extends TypertRemoteService`) имеет
методы `snapshot()`, `config()`, `action(request)`; strict-манифест —
`typert.host.js` (эндпоинты `mcpHub/snapshot`, `mcpHub/config`, `mcpHub/action`).
Клиент встраивает копию `RemoteInfo` с описанием этих методов и монтирует её через
`await ctx.remote.$mount(remoteInfo)`; вызовы идут через `ctx.get('remote.mcpHub')` и
возвращают `RemoteResult` (`{ ok, value }` / `{ ok: false, error }`). Формат запроса
`mcpHub/action`: `{ action: '<имя>', ... }` — имя действия лежит в `action`
(`recheck`/`auto`/`switch`/`addServer`/`addUpstream`/`editUpstream`/`remove`/`setHeader`),
а `type` (`'direct'`/`'ssh'`) — тип апстрима для `addServer`/`addUpstream` (в
`editUpstream` тип определяется по адресу).

Что показывает и умеет:

- сводка `Серверов: N · активных: K` (+ `с ошибками` при `info.invalid > 0`);
  `snapshot` опрашивается каждые 2 с и после каждого действия/кнопки «Обновить»;
- карточки серверов: имя, статус (`работает`/`выбран вручную`/`остановлен`/`резерв`),
  `lastError`, строка `mcp` (`toolLoading`, `startupTimeoutMs`, **имена** заголовков),
  апстримы с безопасной подписью и кнопкой «Переключить» (для неактивных);
- кнопки «Обновить», «Проверить» (число принятых), «Авто»;
- формы: «Добавить сервер» (имя, тип direct/ssh, адрес), «Добавить апстрим»
  (сервер, тип, адрес), «Изменить апстрим» (цель, адрес), «Удалить» (сервер или
  апстрим), «Заголовок» (`Name: Value`; пустое значение удаляет заголовок);
- ошибки показываются текстом по коду (`invalid-name`, `invalid-address`, `exists`,
  `not-found`, `last-upstream`, `header-not-found`, `unavailable`, `failed`).

Безопасность и ограничения:

- `config()` не отдаёт значения заголовков (только `headerNames`), `userinfo`/`query`/
  `pathname`/`hash` direct-URL, `identityFile`, `options`, `extraArgs`, `localPort`; в
  `snapshot()` — только безопасные подписи апстримов и `lastError`.
- Адрес при правке вводится заново целиком (как в панели DSH Go).
- Секция управляет только серверами этого плагина (`servers`). Custom-MCP серверы,
  зарегистрированные другими плагинами через `ctx.mcpManager.register()` (строки
  `@deepseek-ai/dsh-mcp-manager/server` коннекторов и т.п.), здесь не отображаются и не
  редактируются — ими управляют коннекторы/их плагины.
- После установки или изменения `client.js`/`package.json`/`typert.host.js` нужно
  обновить страницу Web UI; при изменении Host-части — перезапустить движок.
- Формы простые: значения заголовков не подставляются в поле ввода; удаление
  заголовка — строкой `Name:` без значения; отдельных подтверждений удаления нет.

## Замена mcp-manager: миграция и откат

Плагин заменяет `@deepseek-ai/dsh-mcp-manager`: `manager.js` экспортирует
`McpManager extends TypertRemoteService` (сервис `ctx.mcpManager`) поверх
`McpClientHost` из `@deepseek-ai/dsh-mcp-client`. `index.js` не объявляет
`inject: ['mcpManager']`: в Cordis-хосте без готового `mcpManager` плагин сам создаёт
свой сервис при `apply`; если `ctx.mcpManager` уже есть (старый `mcp-manager` ещё
включён или тестовый stub), используется он, второй сервис не создаётся. Runtime берёт
менеджер через `ctx.get('mcpManager')` (с fallback на свойство для stub-контекстов);
при исчезновении/появлении сервиса (`internal/service`) рантаймы пересоздаются, а при
отключении чужого менеджера в Cordis-хосте создаётся собственный.

Порядок миграции (перед правкой сохраните копию профиля):

1. Отключите старую строку `mcp-manager` (`@deepseek-ai/dsh-mcp-manager`) в
   `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (`disabled: true` или удалите
   строку). Пакет `@deepseek-ai/dsh-mcp-manager` **оставьте установленным**: он нужен
   строкам `@deepseek-ai/dsh-mcp-manager/server`, которые регистрируют custom-MCP
   серверы коннекторов через наш `ctx.mcpManager.register()`.
2. Установите/перезагрузите `@sh4de/dsh-mcp-hub`: он создаст свой `ctx.mcpManager` и
   зарегистрирует `./typert` (манифест `@sh4de/dsh-mcp-hub`).
3. Перенесите серверы в `config.servers` строки `mcp-hub`. **Имена серверов
   сохраняйте** — `mcp-account`, коннекторы и SDK ищут их по имени. Пример переноса
   streamable-http сервера: `url` → `upstreams[0].url`; `headers`, `toolLoading`,
   `reconnect`, `startupTimeoutMs`, `toolCallTimeoutMs`, `closeTimeoutMs`, `oauth` →
   в `mcp.*`; `transport: streamable-http` не указывается (серверы плагина всегда
   streamable-http с апстримами). stdio-серверы в `servers` плагина не описываются —
   только через `register()` других плагинов.
4. Удалите старый бандл `dsh-mcp-ssh-tunnel`, если он был установлен (переименован в
   `@sh4de/dsh-mcp-hub`; панель сменила id `ssh-tunnel` → `mcp-hub`; обновите ссылки в
   настройках DSH Go).
5. Перезапустите движок (для Web UI — обновите страницу).

**Важно:** не включайте старый `mcp-manager` и `mcp-hub` одновременно — strict-эндпоинты
`mcpManager/*` зарегистрируются дважды (коллизия в typert-registry). Если `mcp-hub` уже
активен, а старый менеджер отключают в живом процессе, перезагрузите `mcp-hub` или
перезапустите движок, чтобы наш манифест зарегистрировался.

**Web UI:** секции `mcp-manager.servers` больше нет; серверы `mcp-hub` в веб-коннекторах
не показываются — ими управляют панель DSH Go или файл профиля. Custom-MCP строки
коннекторов работают через наш `register()`.

**Откат:** верните сохранённую копию профиля (строка `mcp-manager` включена, override `mcp-hub`
убран), уберите/отключите строку `mcp-hub`, перезапустите движок. Смена владельца
`ctx.mcpManager` и strict-эндпоинтов `mcpManager/*` в живом процессе без
reload/рестарта не подхватывается.

**stdio** подключается только через `register()` из других плагинов (например, строк
`@deepseek-ai/dsh-mcp-manager/server`). **OAuth**: `mcp.oauth` (только streamable-http)
уходит в `entry.oauth`; авторизация/выход — через `mcp-account`/UI поверх
`ctx.mcpManager`; `oauth` несовместим с заголовком `Authorization`.

## Ограничения

- SSH — только ключевая аутентификация (`BatchMode=yes`), проброс только на
  `127.0.0.1`; IPv6 в адресах редактора не поддерживается. Переключение апстрима
  меняет URL регистрации и пересоздаёт рантайм сервера — краткий обрыв MCP/ssh.
- `whenSettled(signal)` ждёт первую попытку подключения; для ssh-апстрима она включает
  запуск туннеля и HTTP-пробу, поэтому ожидание может длиться до
  `mcp.startupTimeoutMs` (по умолчанию 30000 мс) — передавайте `AbortSignal`.
- Коллизии имён между `servers.<name>` плагина и `register()` других плагинов решаются
  как раньше: сервер с занятым именем логирует ошибку и останавливается. Плагин не
  удаляет чужие регистрации в `ctx.mcpManager`.
- Авто-страница настроек плагина отключена (`settings.configure({ auto: false })`, когда
  сервис доступен); `servers` помечен `role('secret')` и не уходит в redact-синк.

## Разработка, тесты, проверка

```bash
pnpm install
node --check index.js manager.js hub-remote.js editor-core.js client.js typert.host.js panel.js
node --test test/plugin.test.mjs test/panel.test.mjs test/manager.test.mjs \
  test/hub-remote.test.mjs test/client.test.mjs
# проверка нативного манифеста и панели (dsh-go kit)
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" . --load --budget panel --lang ru
```

Тесты поднимают локальные HTTP-серверы и `test/fake-ssh.mjs` (Node-заменитель ssh:
слушает `-L`-порт и TCP-проксирует на `remoteHost:remotePort`; `SIGTERM` завершает
процесс; `--delay-ms=<n>`/`--exit-after-ms=<n>`). Тестам нужен исполняемый бит на
`test/fake-ssh.mjs` (выставляется в тесте через `chmod`).

- `test/plugin.test.mjs` — супервизор, ручной режим/«Авто», снимок runtime без секретов,
  панель при `servers: null`/пустом/невалидном конфиге, Config-схема (volatile
  `servers`), reconcile по `loader/volatile-update`, запись через `settings.mutate` (без
  ожидания reconcile), ns из `ctx.fiber.entry.options.id`, `role('secret')`/`z.any()`,
  `__proto__`, доступ к менеджеру через `ctx.get('mcpManager')`, пересоздание рантаймов
  по `internal/service`.
- `test/panel.test.mjs` — регистрация панели (включая хост без `dshGo`), view v1,
  data/локализация, остановленные серверы, троттлинг warn, actions, парсеры
  адресов/заголовков и prompt-действия редактора.
- `test/manager.test.mjs` — ядро менеджера на fake host, Remote-маркеры `McpManager`,
  манифест `typert.host.js`.
- `test/hub-remote.test.mjs` — `HubCore` (`snapshot`/`config` без утечек, все
  `action`-типы и коды ошибок, `switch`/`recheck`/`auto`), `McpHub`-маркеры,
  `mcpHub/*`-инвокации манифеста.
- `test/client.test.mjs` — подмена `window.__ModuleLoader__`/`require`, `factory` и
  `apply`: id `@sh4de/dsh-mcp-hub`, `inject`, `$mount(remoteInfo)`, locale-словари и
  регистрация `settings.section`.

Экспорты для unit-тестов: `_internals` из `index.js` (`buildSshArgs`, `expandHome`,
`resolveUrlPath`, `createRuntime`, `readValue`), `_panelInternals` из `panel.js`
(`PANEL_ID`, `TEXTS`, `textsFor`, `buildPanelData`, `parseUpstreamAddress`,
`parseHeaderLine`, `clipPromptLabel`, `detectAddressType`, `parseTargetValue`),
`manager.js` (`McpManager`, `ManagerCore`/`createManagerCore`, `ServerEntrySchema`,
`deepEqualJson`, `MCP_MANAGER_REMOTE_METHODS`), `hub-remote.js` (`HubCore`/
`createHubCore`, `McpHub`, `MCP_HUB_REMOTE_METHODS`, `safeOrigin`, `safeSshDetail`),
`editor-core.js` (общие чистые парсеры/слияние апстримов). В тестах используются только
фиктивные значения вида `SECRET_*`.

## Лицензия

MIT — см. [LICENSE](LICENSE).
