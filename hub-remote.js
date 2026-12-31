/**
 * dsh-mcp-hub — Host-сервис `mcpHub` для веб-секции «MCP-хаб» (Remote endpoints
 * `mcpHub/snapshot`, `mcpHub/config`, `mcpHub/action`).
 *
 * Логика вынесена в чистое ядро {@link HubCore} (тестируется без Cordis):
 * - snapshot(): безопасный снимок рантаймов (активный апстрим, ручной режим,
 *   остановка, ошибка, апстримы с безопасными detail) + info {configured, invalid};
 * - config(): санитизированный конфиг для форм редактирования — БЕЗ значений
 *   заголовков, userinfo/query/pathname URL, identityFile/options/extraArgs;
 * - action(request): recheck/auto/switch и редакторские операции (addServer,
 *   addUpstream, editUpstream, remove, setHeader) через editor.saveOps, с теми же
 *   правилами, что у панели DSH Go (общие чистые функции в editor-core.js).
 *
 * Ошибки не бросаются наружу: результат — { ok: true, ... } или
 * { ok: false, error: { code, message } } с короткими кодами:
 * invalid-name, invalid-address, exists, not-found, last-upstream,
 * header-not-found, unavailable, failed.
 */

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

import {
  parseUpstreamAddress,
  parseHeaderLine,
  detectAddressType,
  upstreamBaseName,
  uniqueUpstreamName,
  upstreamFromParsed,
  replaceUpstream,
  SERVER_NAME_PATTERN,
  FORBIDDEN_SERVER_NAMES,
} from './editor-core.js';

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Безопасный origin для direct-URL: только scheme//host[:port] (без userinfo/path/query/hash). */
export function safeOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

/** Безопасная подпись ssh-апстрима: `[user@]host[:port] → remoteHost:remotePort`. */
export function safeSshDetail(upstream) {
  if (!isPlainObject(upstream)) return '';
  const ssh = isPlainObject(upstream.ssh) ? upstream.ssh : {};
  const host = typeof ssh.host === 'string' ? ssh.host : '';
  const user = typeof ssh.user === 'string' && ssh.user.length > 0 ? ssh.user : '';
  const port = typeof ssh.port === 'number' && Number.isInteger(ssh.port) ? `:${ssh.port}` : '';
  const remoteHost = typeof upstream.remoteHost === 'string' ? upstream.remoteHost : '';
  const remotePort = typeof upstream.remotePort === 'number' && Number.isInteger(upstream.remotePort)
    ? String(upstream.remotePort)
    : '?';
  if (host.length === 0 || remoteHost.length === 0) return '';
  return `${user.length > 0 ? `${user}@` : ''}${host}${port} → ${remoteHost}:${remotePort}`;
}

/** Санитизированный mcp-блок сервера: только безопасные поля, headerNames — ключи. */
function sanitizeMcp(raw) {
  const mcp = isPlainObject(raw) ? raw : {};
  const reconnectRaw = isPlainObject(mcp.reconnect) ? mcp.reconnect : null;
  const reconnect = reconnectRaw === null
    ? null
    : {
      enabled: typeof reconnectRaw.enabled === 'boolean' ? reconnectRaw.enabled : null,
      initialDelayMs: finiteOrNull(reconnectRaw.initialDelayMs),
      maxDelayMs: finiteOrNull(reconnectRaw.maxDelayMs),
      maxAttempts: finiteOrNull(reconnectRaw.maxAttempts),
    };
  return {
    path: typeof mcp.path === 'string' ? mcp.path : '/',
    toolLoading: mcp.toolLoading === 'eager' || mcp.toolLoading === 'on-demand' ? mcp.toolLoading : null,
    reconnect,
    startupTimeoutMs: finiteOrNull(mcp.startupTimeoutMs),
    headerNames: isPlainObject(mcp.headers) ? Object.keys(mcp.headers) : [],
  };
}

/** Санитизированный список апстримов: имя, тип и безопасная подпись (без секретов). */
function sanitizeUpstreams(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((upstream, index) => {
    if (!isPlainObject(upstream)) {
      return { name: `#${index}`, type: 'direct', detail: '' };
    }
    const type = upstream.type === 'ssh' ? 'ssh' : 'direct';
    const name = typeof upstream.name === 'string' && upstream.name.length > 0 ? upstream.name : `#${index}`;
    const detail = type === 'direct' ? safeOrigin(upstream.url) : safeSshDetail(upstream);
    return { name, type, detail };
  });
}

function upstreamNames(upstreams) {
  return upstreams.map((item) => (isPlainObject(item) && typeof item.name === 'string' ? item.name : ''));
}

/**
 * Чистое ядро веб-секции MCP-хаба.
 * @param options.getRuntimes () => Map<name, runtime> | Record<name, runtime>
 * @param options.getInfo () => ({ configured, invalid })
 * @param options.editor { getServers, saveOps }
 * @param options.log { info?, warn?, error? }
 */
export class HubCore {
  constructor({ getRuntimes, getInfo, editor, log } = {}) {
    this.getRuntimes = typeof getRuntimes === 'function' ? getRuntimes : () => new Map();
    this.getInfo = typeof getInfo === 'function' ? getInfo : () => ({ configured: 0, invalid: 0 });
    this.editor = editor;
    this.log = log && typeof log === 'object' ? log : {};
  }

  /** Рантаймы как список пар [name, runtime] (Map или plain object). */
  runtimeEntries() {
    let source;
    try {
      source = this.getRuntimes();
    } catch (error) {
      this.warn(`mcp-hub: getRuntimes failed: ${errorMessage(error)}`);
      return [];
    }
    if (source instanceof Map) return [...source.entries()];
    if (isPlainObject(source)) return Object.entries(source);
    return [];
  }

  warn(message) {
    try {
      if (typeof this.log.warn === 'function') this.log.warn(message);
    } catch {
      // logging must not throw
    }
  }

  /** Безопасный снимок рантаймов и сводки конфига. */
  snapshot() {
    const servers = [];
    for (const [key, runtime] of this.runtimeEntries()) {
      let snap = null;
      try {
        snap = runtime && typeof runtime.snapshot === 'function' ? runtime.snapshot() : null;
      } catch (error) {
        this.warn(`mcp-hub: snapshot failed for ${key}: ${errorMessage(error)}`);
        snap = null;
      }
      const base = isPlainObject(snap) ? snap : {};
      const upstreams = Array.isArray(base.upstreams) ? base.upstreams : [];
      servers.push({
        name: typeof base.name === 'string' && base.name.length > 0 ? base.name : key,
        activeIndex: typeof base.activeIndex === 'number' && Number.isInteger(base.activeIndex) ? base.activeIndex : -1,
        manual: base.manual === true,
        stopped: base.stopped === true,
        disposed: base.disposed === true,
        running: base.running === true || (base.running === undefined && base.stopped !== true && base.disposed !== true),
        lastError: typeof base.lastError === 'string' && base.lastError.length > 0 ? base.lastError : null,
        upstreams: upstreams.map((upstream, index) => {
          const item = isPlainObject(upstream) ? upstream : {};
          return {
            index: typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : index,
            name: typeof item.name === 'string' ? item.name : '',
            type: item.type === 'ssh' ? 'ssh' : 'direct',
            active: item.active === true,
            detail: typeof item.detail === 'string' ? item.detail : '',
          };
        }),
      });
    }
    let info;
    try {
      info = this.getInfo();
    } catch (error) {
      this.warn(`mcp-hub: getInfo failed: ${errorMessage(error)}`);
      info = undefined;
    }
    const safeInfo = isPlainObject(info) ? info : {};
    return {
      servers,
      info: {
        configured: typeof safeInfo.configured === 'number' && Number.isFinite(safeInfo.configured) ? safeInfo.configured : 0,
        invalid: typeof safeInfo.invalid === 'number' && Number.isFinite(safeInfo.invalid) ? safeInfo.invalid : 0,
      },
    };
  }

  /** Санитизированный конфиг для форм (секретов не содержит). */
  config() {
    const servers = this.readServers();
    if (servers === null) return { servers: [] };
    const list = [];
    for (const [name, raw] of Object.entries(servers)) {
      const entry = isPlainObject(raw) ? raw : {};
      list.push({
        name,
        mcp: sanitizeMcp(entry.mcp),
        upstreams: sanitizeUpstreams(entry.upstreams),
      });
    }
    return { servers: list };
  }

  /** Чтение servers у редактора; null — редактор/настройки недоступны. */
  readServers() {
    const editor = this.editor;
    if (!editor || typeof editor.getServers !== 'function') return null;
    try {
      const servers = editor.getServers();
      if (!isPlainObject(servers)) return {};
      return servers;
    } catch (error) {
      this.warn(`mcp-hub: cannot read servers: ${errorMessage(error)}`);
      return null;
    }
  }

  /** Сохранить ops через editor.saveOps; ошибки мапятся в коды. */
  async save(ops) {
    const editor = this.editor;
    if (!editor || typeof editor.saveOps !== 'function') {
      return fail('unavailable', 'Настройки недоступны');
    }
    let saved;
    try {
      saved = await editor.saveOps(ops);
    } catch (error) {
      const message = errorMessage(error);
      this.warn(`mcp-hub: settings update failed: ${message}`);
      if (/No configurable plugin entry|has no volatile fields/i.test(message)) {
        return fail('unavailable', 'Настройки недоступны');
      }
      return fail('failed', 'Не удалось сохранить');
    }
    if (isPlainObject(saved) && saved.ok === true) return { ok: true, saved: true };
    if (isPlainObject(saved) && saved.error === 'unavailable') {
      return fail('unavailable', 'Настройки недоступны');
    }
    this.warn(`mcp-hub: settings update failed: ${isPlainObject(saved) ? String(saved.error ?? 'unknown') : 'unknown'}`);
    return fail('failed', 'Не удалось сохранить');
  }

  /**
   * Действие веб-секции. Никогда не бросает.
   * @param request { action, ... } — имя действия в request.action (тип апстрима — request.type)
   */
  async action(request) {
    try {
      if (!isPlainObject(request) || typeof request.action !== 'string') {
        return fail('failed', 'Некорректный запрос');
      }
      switch (request.action) {
        case 'recheck':
          return this.actionRecheck();
        case 'auto':
          return this.actionAuto();
        case 'switch':
          return this.actionSwitch(request);
        case 'addServer':
          return await this.actionAddServer(request);
        case 'addUpstream':
          return await this.actionAddUpstream(request);
        case 'editUpstream':
          return await this.actionEditUpstream(request);
        case 'remove':
          return await this.actionRemove(request);
        case 'setHeader':
          return await this.actionSetHeader(request);
        default:
          return fail('failed', 'Неизвестное действие');
      }
    } catch (error) {
      this.warn(`mcp-hub: action failed: ${errorMessage(error)}`);
      return fail('failed', 'Не удалось выполнить действие');
    }
  }

  actionRecheck() {
    let accepted = 0;
    for (const [, runtime] of this.runtimeEntries()) {
      try {
        if (runtime && typeof runtime.requestCheck === 'function' && runtime.requestCheck() !== false) {
          accepted += 1;
        }
      } catch {
        // ignore a broken runtime
      }
    }
    return { ok: true, accepted };
  }

  actionAuto() {
    let accepted = 0;
    for (const [, runtime] of this.runtimeEntries()) {
      try {
        if (runtime && typeof runtime.clearManual === 'function' && runtime.clearManual() !== false) {
          accepted += 1;
        }
      } catch {
        // ignore a broken runtime
      }
    }
    return { ok: true, accepted };
  }

  actionSwitch(request) {
    const server = typeof request.server === 'string' ? request.server : '';
    const upstreamName = typeof request.upstreamName === 'string' ? request.upstreamName : '';
    if (server.length === 0 || upstreamName.length === 0) return fail('not-found', 'Цель не найдена');
    let runtime;
    for (const [name, candidate] of this.runtimeEntries()) {
      if (name === server) {
        runtime = candidate;
        break;
      }
    }
    if (!runtime || typeof runtime.requestSwitch !== 'function') {
      return fail('not-found', 'Сервер не найден или не запущен');
    }
    let snap;
    try {
      snap = typeof runtime.snapshot === 'function' ? runtime.snapshot() : null;
    } catch {
      snap = null;
    }
    const upstreams = isPlainObject(snap) && Array.isArray(snap.upstreams) ? snap.upstreams : [];
    const found = upstreams.find((item) => isPlainObject(item) && item.name === upstreamName);
    if (!found) return fail('not-found', 'Апстрим не найден — обновите страницу');
    const index = typeof found.index === 'number' && Number.isInteger(found.index) ? found.index : -1;
    if (index < 0) return fail('not-found', 'Апстрим не найден — обновите страницу');
    let ok;
    try {
      ok = runtime.requestSwitch(index);
    } catch {
      ok = false;
    }
    if (ok === false) return fail('failed', 'Не удалось переключиться');
    return { ok: true, index };
  }

  async actionAddServer(request) {
    const name = typeof request.name === 'string' ? request.name.trim() : '';
    if (!SERVER_NAME_PATTERN.test(name) || FORBIDDEN_SERVER_NAMES.has(name)) {
      return fail('invalid-name', 'Некорректное имя сервера');
    }
    const type = request.type === 'direct' || request.type === 'ssh' ? request.type : null;
    if (!type) return fail('invalid-address', 'Тип должен быть direct или ssh');
    const parsed = parseUpstreamAddress(type, request.address);
    if (!parsed.ok) return fail('invalid-address', 'Некорректный адрес');
    const servers = this.readServers();
    if (servers === null) return fail('unavailable', 'Настройки недоступны');
    if (Object.hasOwn(servers, name)) return fail('exists', 'Сервер уже существует');
    const upstream = upstreamFromParsed(parsed, uniqueUpstreamName([], upstreamBaseName(parsed)));
    return await this.save([{
      op: 'set',
      path: ['servers', name],
      value: { mcp: { path: '/' }, upstreams: [upstream] },
    }]);
  }

  async actionAddUpstream(request) {
    const server = typeof request.server === 'string' ? request.server : '';
    const servers = this.readServers();
    if (servers === null) return fail('unavailable', 'Настройки недоступны');
    const raw = server.length > 0 && Object.hasOwn(servers, server) ? servers[server] : undefined;
    if (!isPlainObject(raw)) return fail('not-found', 'Сервер не найден — обновите страницу');
    const type = request.type === 'direct' || request.type === 'ssh' ? request.type : null;
    if (!type) return fail('invalid-address', 'Тип должен быть direct или ssh');
    const parsed = parseUpstreamAddress(type, request.address);
    if (!parsed.ok) return fail('invalid-address', 'Некорректный адрес');
    const existing = Array.isArray(raw.upstreams) ? raw.upstreams : [];
    const upstream = upstreamFromParsed(parsed, uniqueUpstreamName(upstreamNames(existing), upstreamBaseName(parsed)));
    const ops = Array.isArray(raw.upstreams)
      ? [{ op: 'set', path: ['servers', server, 'upstreams', String(existing.length)], value: upstream }]
      : [{ op: 'set', path: ['servers', server, 'upstreams'], value: [upstream] }];
    return await this.save(ops);
  }

  async actionEditUpstream(request) {
    const server = typeof request.server === 'string' ? request.server : '';
    const upstreamName = typeof request.upstreamName === 'string' ? request.upstreamName : '';
    const servers = this.readServers();
    if (servers === null) return fail('unavailable', 'Настройки недоступны');
    const raw = server.length > 0 && Object.hasOwn(servers, server) ? servers[server] : undefined;
    if (!isPlainObject(raw)) return fail('not-found', 'Сервер не найден — обновите страницу');
    const upstreams = Array.isArray(raw.upstreams) ? raw.upstreams : [];
    const index = upstreams.findIndex((item) => isPlainObject(item) && item.name === upstreamName);
    if (upstreamName.length === 0 || index < 0) return fail('not-found', 'Апстрим не найден — обновите страницу');
    const type = detectAddressType(request.address);
    const parsed = parseUpstreamAddress(type, request.address);
    if (!parsed.ok) return fail('invalid-address', 'Некорректный адрес');
    const otherNames = upstreams
      .filter((_, i) => i !== index)
      .map((item) => (isPlainObject(item) && typeof item.name === 'string' ? item.name : ''));
    const replacement = replaceUpstream(
      upstreams[index],
      parsed,
      uniqueUpstreamName(otherNames, upstreamBaseName(parsed)),
    );
    return await this.save([{
      op: 'set',
      path: ['servers', server, 'upstreams', String(index)],
      value: replacement,
    }]);
  }

  async actionRemove(request) {
    const kind = request.kind;
    const server = typeof request.server === 'string' ? request.server : '';
    const servers = this.readServers();
    if (servers === null) return fail('unavailable', 'Настройки недоступны');
    if (kind === 'server') {
      if (server.length === 0 || !Object.hasOwn(servers, server)) {
        return fail('not-found', 'Сервер не найден — обновите страницу');
      }
      return await this.save([{ op: 'unset', path: ['servers', server] }]);
    }
    if (kind === 'upstream') {
      const raw = server.length > 0 && Object.hasOwn(servers, server) ? servers[server] : undefined;
      if (!isPlainObject(raw)) return fail('not-found', 'Сервер не найден — обновите страницу');
      const upstreams = Array.isArray(raw.upstreams) ? raw.upstreams : [];
      const upstreamName = typeof request.upstreamName === 'string' ? request.upstreamName : '';
      const index = upstreams.findIndex((item) => isPlainObject(item) && item.name === upstreamName);
      if (upstreamName.length === 0 || index < 0) {
        return fail('not-found', 'Апстрим не найден — обновите страницу');
      }
      if (upstreams.length <= 1) return fail('last-upstream', 'Нельзя удалить последний апстрим');
      return await this.save([{
        op: 'unset',
        path: ['servers', server, 'upstreams', String(index)],
      }]);
    }
    return fail('failed', 'Неизвестное действие');
  }

  async actionSetHeader(request) {
    const server = typeof request.server === 'string' ? request.server : '';
    const servers = this.readServers();
    if (servers === null) return fail('unavailable', 'Настройки недоступны');
    const raw = server.length > 0 && Object.hasOwn(servers, server) ? servers[server] : undefined;
    if (!isPlainObject(raw)) return fail('not-found', 'Сервер не найден — обновите страницу');
    const parsed = parseHeaderLine(request.header);
    if (!parsed.ok) return fail('invalid-name', 'Некорректный заголовок');
    const headers = isPlainObject(raw.mcp) && isPlainObject(raw.mcp.headers) ? raw.mcp.headers : {};
    const lower = parsed.name.toLowerCase();
    const existingKey = Object.keys(headers).find((key) => key.toLowerCase() === lower);
    if (parsed.unset) {
      if (existingKey === undefined) return fail('header-not-found', 'Заголовок не найден');
      return await this.save([{
        op: 'unset',
        path: ['servers', server, 'mcp', 'headers', existingKey],
      }]);
    }
    return await this.save([{
      op: 'set',
      path: ['servers', server, 'mcp', 'headers', existingKey ?? parsed.name],
      value: parsed.value,
    }]);
  }
}

/** Фабрика ядра (для тестов и обёртки). */
export function createHubCore(options) {
  return new HubCore(options);
}

/** Cordis-сервис `ctx.mcpHub` (Remote: snapshot/config/action) для веб-секции. */
export class McpHub extends TypertRemoteService {
  constructor(ctx, options = {}) {
    super(ctx, 'mcpHub');
    this.ownerContext = ctx;
    this.core = createHubCore({
      getRuntimes: options.getRuntimes,
      getInfo: options.getInfo,
      editor: options.editor,
      log: options.log,
    });
  }

  snapshot() {
    return this.core.snapshot();
  }

  config() {
    return this.core.config();
  }

  async action(request) {
    return this.core.action(request);
  }

  dispose() {
    // Сервис снимается фибером; отдельного состояния у веб-обёртки нет.
  }
}

/** Remote-маркеры без декораторов: snapshot/config/action (invocation direct). */
export const MCP_HUB_REMOTE_METHODS = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'snapshot', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'config', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'action', invocation: Object.freeze({ kind: 'direct' }) }),
  ]),
});

Object.defineProperty(McpHub.prototype, REMOTE_METHODS_KEY, {
  configurable: true,
  value: MCP_HUB_REMOTE_METHODS,
});
