# @sh4de/dsh-mcp-hub

`@sh4de/dsh-mcp-hub` is a DeepSeek Harness (DSH) plugin that replaces
`@deepseek-ai/dsh-mcp-manager`: it provides the `ctx.mcpManager` service itself, registers
MCP servers over Streamable HTTP with a prioritized list of direct and SSH-tunneled
upstreams (health checks, failover, return to the preferred upstream), and ships a native
DSH Go panel, a Web settings section and a server/upstream editor. MIT licensed.

It is a Host plugin (Cordis bundle) with its own MCP server manager and native UI: it
provides a compatible `ctx.mcpManager` service and adds direct/SSH multi-upstream support,
health checks, failover and a server editor on top of it.

## Features

- **MCP manager (`ctx.mcpManager`)**: `register`, `list`, `restart`, `probe`, `watch`,
  `whenSettled`, `startAuthorization`, `cancelAuthorization`, `signOut`; the
  `mcp-manager/status` event; strict Remote endpoints `mcpManager/probe|restart|watch`
  through the `./typert` manifest. Compatible with `mcp-account`, connectors
  (`remote.mcpManager.probe`) and the SDK (`whenSettled`).
- **Multi-upstream support**: every server has a prioritized list of upstreams — direct
  URLs and SSH tunnels
  `ssh -N -T -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>`. The plugin monitors the
  active upstream, switches to the next available one and returns to a higher-priority
  upstream when it becomes available again.
- **Native DSH Go panel**: statuses, manual switching, "Recheck"/"Auto" actions and a
  server/upstream/header editor.
- **Web section** in the DSH Web UI: `Settings → MCP hub` (or through the plugin row in
  Plugins) with the same actions and forms.
- **Secrets are never displayed**: header values, URL `userinfo`/`pathname`/`query`,
  `identityFile`, `options` and `extraArgs` never reach the panel, the Web section or the
  logs.

## Requirements and installation

- DSH `0.3.0-rc.2` (Host), Node 24+, OpenSSH `ssh` in `PATH` (key authentication only:
  `BatchMode=yes`).
- For the DSH Go panel: DSH Go v1.5+ (the editor's prompt forms require v1.5).

Installation:

- **plugin_manager**: `install_bundle` with the npm package `@sh4de/dsh-mcp-hub` or with
  the local plugin directory.
- **CLI/UI**: `dsh plugin --profile <profile> add @sh4de/dsh-mcp-hub` (from npm) or
  `dsh plugin --profile <profile> add <path-to-directory>` (local); or in the Web UI:
  **Plugins → Add plugin**.
- **Development**: `pnpm install` in the plugin directory (dependencies:
  `@deepseek-ai/dsh-mcp-client`, `@deepseek-ai/dsh-typert-protocol`,
  `@deepseek-ai/dsh-credentials`, `@deepseek-ai/schemastery`, `zod`; pnpm installs peer
  dependencies as well).

The plugin is a Cordis bundle (`cordis.patch.yml` inserts a row with `id: mcp-hub`,
`name: '@sh4de/dsh-mcp-hub'`) and a client plugin (`dsh.client`, `exports["./client"]`).
After installing or changing the Host half (`index.js`, `manager.js`, `hub-remote.js`,
`typert.host.js`) restart the engine; after changing `client.js`/`package.json` refresh
the Web UI page.

## Quick start

The plugin row is overridden in the profile
`$DSH_HOME/profiles/<profile>/cordis.patch.yml` by `id: mcp-hub`; `config` replaces the
row's configuration as a whole:

```yaml
- id: mcp-hub
  name: '@sh4de/dsh-mcp-hub'
  config:
    servers:
      my-mcp:
        upstreams:
          - name: direct
            type: direct
            url: http://mcp.internal.example:7333/   # or http://127.0.0.1:7333/
          - name: via-ssh
            type: ssh
            ssh:
              host: ssh.example          # alias from ~/.ssh/config or user@host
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

The server name (`my-mcp`) shares the namespace of the `ctx.mcpManager` service (other
plugins register their servers there too). If the name is already taken, `register`
returns `mcp-manager: server "my-mcp" is already configured or registered`; the plugin
logs the error and stops only that server.

**Secrets.** Headers and URLs live in the profile configuration, so literal tokens are
visible in the file. Prefer `${credential:NAME}` — mcp-client resolves the value; the
panel, the Web section and the logs never display header values.

## Configuration fields

Root `config` fields (default values):

| Field | Default | Meaning |
| --- | --- | --- |
| `sshCommand` | `ssh` | SSH executable |
| `probeTimeoutMs` | `2000` | HTTP probe (GET) timeout; also the ssh `ConnectTimeout` = `ceil(probeTimeoutMs/1000)` |
| `healthCheckIntervalMs` | `5000` | active upstream health check interval |
| `failuresBeforeSwitch` | `2` | consecutive failed checks before switching |
| `returnToPreferred` | `true` | return to a higher-priority upstream |
| `preferredRecheckMs` | `30000` | interval for checking higher-priority upstreams |
| `retryDelayMs` | `3000` | delay when no upstream is available |
| `sshStartupTimeoutMs` | `15000` | how long to wait for the SSH tunnel to become ready |
| `killTimeoutMs` | `2000` | how long to wait for exit after SIGTERM before SIGKILL |

`servers.<name>`:

- `upstreams` — an array (it may be empty: a configured server with no upstreams is idle and can get one later), ordered by priority (the first available upstream is
  active).
  - `{ name?, type: 'direct', url, headers? }` — `url` is required, only `http://` or
    `https://`; the `path` field is rejected for direct upstreams (include the path in
    `url`).
  - `{ name?, type: 'ssh', ssh: { host, user?, port?, identityFile?, options?, extraArgs? },
    remoteHost, remotePort, localPort?, headers?, path? }` — `host` and `remoteHost` are
    non-empty, `remotePort` is 1..65535, `localPort` is 0..65535 (0/absent: a free
    loopback port is allocated once and reused across reconnects; an explicit
    `localPort > 0` must be unique within a server and across servers).
- `mcp` — shared registration parameters: `path` (ssh upstreams only, default `/`),
  `headers`, `toolLoading` (`eager` | `on-demand`), `reconnect` (`enabled`,
  `initialDelayMs`, `maxDelayMs`, `maxAttempts`), `startupTimeoutMs`,
  `toolCallTimeoutMs`, `closeTimeoutMs`, `oauth` (an mcp-client OAuth configuration
  object for streamable-http; incompatible with an `Authorization` header).

Timers must be positive numbers no greater than `2147483647`. Root fields are declared
as `z.any().default(...)` in the schema (an invalid type does not break plugin loading;
the server validation reports the field error), and `servers` is a volatile field with
`role('secret')` (edited through `settings.mutate`, excluded from the redaction
sync/describe).

## Editor address and name formats

- `direct`: a full `http://` or `https://` URL (the path may be included).
- `ssh`: `[user@]sshHost[:port] remoteHost:remotePort` — two whitespace-separated tokens,
  for example `user@ssh.example:22 127.0.0.1:7333`; ports are 1..65535; IPv6 and
  hosts/names starting with `-` are not supported. `identityFile` is not set through the
  editor — ssh takes the key from its config/agent.
- Upstream names are generated: `direct-<host>` for direct and `ssh-<host>` for ssh;
  when the name already exists on the same server, `-2`, `-3`, ... is appended (on
  adding; editing keeps the existing name).
- When editing an upstream, the address is entered in full again: the old URL/ssh host
  is not shown in the forms. All other fields of the old upstream are preserved
  (`name`, `identityFile`, `options`, `extraArgs`, `localPort`, `headers`, `path`), and
  the type is derived from the address (`http(s)://` → direct, otherwise ssh).

## Behavior: health checks, failover, Auto

- Every server has a supervisor: it probes the active upstream with an HTTP request;
  after `failuresBeforeSwitch` failures it switches to the next available upstream, and
  when none is available it retries after `retryDelayMs`.
- A switch recreates the registration in `ctx.mcpManager` with the new URL (a brief
  MCP/ssh interruption). If the SSH tunnel dies after becoming ready, it is restarted on
  the same `localPort` without re-registering the server.
- `returnToPreferred`: when a non-top-priority upstream is active, higher-priority
  upstreams are checked at most every `preferredRecheckMs`; on success the plugin
  switches back.
- The `mcp-manager/status` event with `state: 'failed'` triggers a bounded restart (not
  more often than the cooldown, at most 3 times per registration) for recoverable
  reasons (`gave-up`, `reconnect-disabled`, `load`); irreversible reasons (`cleanup`,
  `unclosed-generation`) are not restarted — the upstream is treated as unhealthy and a
  failover happens.
- A manual choice (panel/Web section) sets `manualIndex` only after a successful switch
  and holds until the "Auto" button (`clearManual`) or a failure of the active upstream.
  While manual mode is active, `returnToPreferred` does not run. "Auto" increments the
  epoch and clears manual mode; `requestCheck()`/`clearManual()` return `false` for a
  stopped/released server.
- Server state: `{ name, activeIndex, manual, stopped, disposed, running, lastError,
  upstreams }`; `lastError` is filled on irreversible errors (register collision or
  validation, supervisor crash). A stopped server is labelled "stopped" and excluded from
  the active counter; actions for it are refused.

## DSH Go panel

The manifest declares a `dshGo` block (v1) with the `mcp-hub` panel (ru/en/zh titles;
DSH localizes the title/UI labels according to the active locale; icon
`link`, placement `session.tab`, `features` and `plugin`). It also contributes the
native settings entry **Settings → Plugins → MCP hub** (`settings.items` id
`mcp-hub-entry`, `kind: "panel"`, `panel: "mcp-hub"`), so the same editor is available
from the DSH Go settings screen. The panel is registered via
`ctx.inject(['dshGo'], ...)`; without the `dshGo` service the plugin works without it.
The panel is visible even with empty `servers`/`servers: null`; data refreshes every
1.5 s.

- `summary`: `Servers: N · active: K` (English labels; DSH localizes the strings); "No
  servers configured" for an empty configuration; "Servers did not start — check
  config" when servers are configured but none started.
- Upstream `list`: `server · upstream`, subtitle `type: detail` (direct — only
  `scheme://host[:port]`; ssh — `[user@]host[:port] → remoteHost:remotePort`), label
  "active"/"manual"/"backup"/"stopped".
- `options` with id `switch`: manual switching `server → upstream` (up to 8 options).
  The active upstream of every running server is highlighted through the `selected`
  binding (`data.switchSelected`, an array of `server|index` values; values dropped by
  the 8-option limit are not highlighted).
- Buttons "Recheck" (`requestCheck` on all servers), "Auto" (`clearManual`), and the
  editor: "Add server", "Add upstream", "Edit upstream", "Remove", "Header" — DSH Go
  v1.5 prompt forms.
- The editor writes only `servers` through `settings.mutate(ns, ops)`; `ns` is the
  profile row id (`ctx.fiber.entry.options.id`, fallback `mcp-hub`). Operations: `set`
  of a server, `set ['servers', server, 'upstreams', <length>]` (append), `set` by index
  (edit), `unset` of an index (remove upstream; the last upstream can be removed — the
  server remains with an empty list),
  `unset` of a server, `set`/`unset` of a header (case-insensitive, using the actual key;
  removing a missing header returns "Header not found").
- Targets in select fields are encoded by name: `upstream|<server>|<name>` /
  `server|<server>`. If an upstream was removed or reordered externally, the panel
  returns "Target changed — reopen" and writes nothing.
- `saveOps` does not wait for `reconcile`: after `settings.mutate` it returns success
  immediately, and the `loader/volatile-update` subscriber updates the runtimes (a
  safety pass runs on the next tick). Saving therefore never blocks, but an edit
  recreates the server runtime (a brief MCP/ssh interruption).
- Limitations: prompt forms require DSH Go v1.5; select fields accept up to 12 options
  (otherwise a "Too many servers/targets" toast), long labels are clipped to 24
  characters; when the `settings` service is missing — "Settings unavailable"; header
  values are never displayed or logged; `settings.update` deep-merges, so key removal is
  only possible through `mutate unset` (removing a server from the top layer may reveal
  the record from the base layer); editing affects only `servers`, other configuration
  fields are changed by overriding the profile row or via settings.

## Web section (Settings → MCP hub / Plugins → MCP hub)

The Web client (`client.js`, `dsh.client` in `package.json`, `exports["./client"]`)
registers the `mcp-hub` settings section (order 30) in the `settings.section` slot. It
opens in the DSH Web UI through **Settings → MCP hub** or through the
`@sh4de/dsh-mcp-hub` plugin row in **Plugins**. The visible labels come from the inline
dictionaries in `client.js` (ru/en; other locales fall back); the `locale/*.json` files
carry the display metadata of the plugin (title/description in plugin lists), and the
native DSH Go panel uses its own ru/en/zh texts.

The Host service `ctx.mcpHub` (`hub-remote.js`, `McpHub extends TypertRemoteService`) has
the methods `snapshot()`, `config()` and `action(request)`; the strict manifest is
`typert.host.js` (endpoints `mcpHub/snapshot`, `mcpHub/config`, `mcpHub/action`). The
client embeds a copy of `RemoteInfo` describing these methods and mounts it via
`await ctx.remote.$mount(remoteInfo)`; calls go through `ctx.get('remote.mcpHub')` and
return a `RemoteResult` (`{ ok, value }` / `{ ok: false, error }`). The `mcpHub/action`
request format is `{ action: '<name>', ... }` — the action name is in `action`
(`recheck`/`auto`/`switch`/`addServer`/`addUpstream`/`editUpstream`/`remove`/`setHeader`),
while `type` (`'direct'`/`'ssh'`) is the upstream type for `addServer`/`addUpstream` (in
`editUpstream` the type is derived from the address).

What it shows and does:

- summary `Servers: N · active: K` (+ `with errors` when `info.invalid > 0`);
  `snapshot` is polled every 2 s and after every action / "Reload" button;
- server cards: name, status (`running`/`manual`/`stopped`/`standby`), `lastError`, an
  `mcp` line (`toolLoading`, `startupTimeoutMs`, header **names**), upstreams with a safe
  detail and a "Switch" button (for non-active upstreams);
- buttons "Reload", "Recheck" (number of accepted servers), "Auto";
- forms: "Add server" (name, type direct/ssh, address), "Add upstream" (server, type,
  address), "Edit upstream" (target, address), "Remove" (server or upstream), "Header"
  (`Name: Value`; an empty value removes the header);
- errors are shown as text by code (`invalid-name`, `invalid-address`, `exists`,
  `not-found`, `header-not-found`, `unavailable`, `failed`).

Security and limitations:

- `config()` never returns header values (only `headerNames`), direct-URL
  `userinfo`/`query`/`pathname`/`hash`, `identityFile`, `options`, `extraArgs` or
  `localPort`; `snapshot()` returns only safe upstream details and `lastError`.
- When editing, the address is entered in full again (as in the DSH Go panel).
- The section manages only this plugin's servers (`servers`). Custom-MCP servers
  registered by other plugins through `ctx.mcpManager.register()` (for example
  `@deepseek-ai/dsh-mcp-manager/server` connector rows) are neither displayed nor edited
  here — connectors/their plugins manage them.
- After installing or changing `client.js`/`package.json`/`typert.host.js` refresh the
  Web UI page; after changing the Host half restart the engine.
- The forms are simple: header values are not pre-filled; removing a header is done with
  a `Name:` line without a value; there are no separate delete confirmations.

## Replacing mcp-manager: migration and rollback

The plugin replaces `@deepseek-ai/dsh-mcp-manager`: `manager.js` exports
`McpManager extends TypertRemoteService` (the `ctx.mcpManager` service) on top of
`McpClientHost` from `@deepseek-ai/dsh-mcp-client`. `index.js` does not declare
`inject: ['mcpManager']`: in a Cordis host without an existing `mcpManager`, the plugin
creates its own service on `apply`; if `ctx.mcpManager` already exists (the old
`mcp-manager` is still enabled or a test stub is present), it is used and no second
service is created. The runtime obtains the manager through `ctx.get('mcpManager')`
(with a property fallback for stub contexts); when the service appears or disappears
(`internal/service`) the runtimes are recreated, and when a foreign manager is disabled
in a Cordis host the plugin creates its own.

Migration order (keep a copy of the profile before changing it):

1. Disable the old `mcp-manager` row (`@deepseek-ai/dsh-mcp-manager`) in
   `$DSH_HOME/profiles/<profile>/cordis.patch.yml` (`disabled: true` or delete the row).
   Keep the `@deepseek-ai/dsh-mcp-manager` package **installed**: it is needed for
   `@deepseek-ai/dsh-mcp-manager/server` rows, which register custom-MCP connector
   servers through our `ctx.mcpManager.register()`.
2. Install/reload `@sh4de/dsh-mcp-hub`: it creates its own `ctx.mcpManager` and registers
   `./typert` (the `@sh4de/dsh-mcp-hub` manifest).
3. Move the servers into `config.servers` of the `mcp-hub` row. **Keep the server
   names** — `mcp-account`, connectors and the SDK look them up by name. Example for a
   streamable-http server: `url` → `upstreams[0].url`; `headers`, `toolLoading`,
   `reconnect`, `startupTimeoutMs`, `toolCallTimeoutMs`, `closeTimeoutMs`, `oauth` →
   `mcp.*`; `transport: streamable-http` is not specified (the plugin's servers are
   always streamable-http with upstreams). stdio servers are not described in the
   plugin's `servers` — only through `register()` from other plugins.
4. Remove the old `dsh-mcp-ssh-tunnel` bundle if it was installed (renamed to
   `@sh4de/dsh-mcp-hub`; the panel id changed from `ssh-tunnel` to `mcp-hub`; update
   references in the DSH Go settings).
5. Restart the engine (for the Web UI — refresh the page).

**Important:** do not enable the old `mcp-manager` and `mcp-hub` at the same time — the
strict `mcpManager/*` endpoints would be registered twice (a typert-registry collision).
If `mcp-hub` is already active and the old manager is disabled in a live process, reload
`mcp-hub` or restart the engine so our manifest is registered.

**Web UI:** the `mcp-manager.servers` section is gone; `mcp-hub` servers are not shown in
Web connectors — they are managed by the DSH Go panel or the profile file. Custom-MCP
connector rows work through our `register()`.

**Rollback:** restore the saved profile copy (the `mcp-manager` row enabled, the
`mcp-hub` override removed), remove/disable the `mcp-hub` row, restart the engine.
Changing the owner of `ctx.mcpManager` and the strict `mcpManager/*` endpoints in a live
process is not picked up without a reload/restart.

**stdio** is connected only through `register()` from other plugins (for example
`@deepseek-ai/dsh-mcp-manager/server` rows). **OAuth**: `mcp.oauth` (streamable-http
only) is passed to `entry.oauth`; authorization/sign-out goes through
`mcp-account`/the UI on top of `ctx.mcpManager`; `oauth` is incompatible with an
`Authorization` header.

## Limitations

- SSH uses key authentication only (`BatchMode=yes`), forwarding binds to `127.0.0.1`
  only; IPv6 is not supported in editor addresses. Switching an upstream changes the
  registration URL and recreates the server runtime — a brief MCP/ssh interruption.
- `whenSettled(signal)` waits for the first connection attempt; for an ssh upstream that
  attempt includes starting the tunnel and the HTTP probe, so the wait can last up to
  `mcp.startupTimeoutMs` (30000 ms by default) — pass an `AbortSignal`.
- Name collisions between the plugin's `servers.<name>` and `register()` from other
  plugins are resolved as before: the server with the taken name logs an error and
  stops. The plugin never removes other plugins' registrations from `ctx.mcpManager`.
- The plugin's automatic settings page is disabled (`settings.configure({ auto: false })`
  when the service is available); `servers` is marked `role('secret')` and is excluded
  from the redaction sync.

## Development, tests, verification

```bash
pnpm install
node --check index.js manager.js hub-remote.js editor-core.js client.js typert.host.js panel.js
node --test test/plugin.test.mjs test/panel.test.mjs test/manager.test.mjs \
  test/hub-remote.test.mjs test/client.test.mjs
# native manifest and panel check (dsh-go kit)
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" . --load --budget panel --lang ru
```

The tests start local HTTP servers and `test/fake-ssh.mjs` (a Node replacement for ssh:
it listens on the `-L` port and proxies TCP to `remoteHost:remotePort`; `SIGTERM`
terminates the process; `--delay-ms=<n>`/`--exit-after-ms=<n>`). The tests need the
executable bit on `test/fake-ssh.mjs` (set in the test via `chmod`).

- `test/plugin.test.mjs` — supervisor, manual mode/"Auto", runtime snapshot without
  secrets, the panel with `servers: null`/empty/invalid configuration, the Config schema
  (volatile `servers`), reconcile on `loader/volatile-update`, writes through
  `settings.mutate` (without waiting for reconcile), ns from
  `ctx.fiber.entry.options.id`, `role('secret')`/`z.any()`, `__proto__`, manager access
  through `ctx.get('mcpManager')`, runtime recreation on `internal/service`.
- `test/panel.test.mjs` — panel registration (including a host without `dshGo`), view
  v1, data/localization, stopped servers, warn throttling, actions, address/header
  parsers and editor prompt actions.
- `test/manager.test.mjs` — the manager core on a fake host, `McpManager` Remote markers,
  the `typert.host.js` manifest.
- `test/hub-remote.test.mjs` — `HubCore` (`snapshot`/`config` without leaks, all `action`
  types and error codes, `switch`/`recheck`/`auto`), `McpHub` markers, `mcpHub/*`
  manifest invocations.
- `test/client.test.mjs` — stubbing `window.__ModuleLoader__`/`require`, `factory` and
  `apply`: id `@sh4de/dsh-mcp-hub`, `inject`, `$mount(remoteInfo)`, locale dictionaries
  and `settings.section` registration.

Unit-test exports: `_internals` from `index.js` (`buildSshArgs`, `expandHome`,
`resolveUrlPath`, `createRuntime`, `readValue`), `_panelInternals` from `panel.js`
(`PANEL_ID`, `TEXTS`, `textsFor`, `buildPanelData`, `parseUpstreamAddress`,
`parseHeaderLine`, `clipPromptLabel`, `detectAddressType`, `parseTargetValue`),
`manager.js` (`McpManager`, `ManagerCore`/`createManagerCore`, `ServerEntrySchema`,
`deepEqualJson`, `MCP_MANAGER_REMOTE_METHODS`), `hub-remote.js` (`HubCore`/
`createHubCore`, `McpHub`, `MCP_HUB_REMOTE_METHODS`, `safeOrigin`, `safeSshDetail`),
`editor-core.js` (shared pure parsers/upstream merge). The tests use only fake values
such as `SECRET_*`.

## License

MIT — see [LICENSE](LICENSE).
