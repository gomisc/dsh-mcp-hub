/**
 * dsh-mcp-hub — собственный менеджер MCP-серверов (сервис `ctx.mcpManager`).
 *
 * Полная замена `@deepseek-ai/dsh-mcp-manager`: тот же публичный API
 * (register/list/restart/probe/watch/whenSettled/startAuthorization/
 * cancelAuthorization/signOut + событие `mcp-manager/status`) и те же Remote-
 * эндпоинты (`watch`, `restart`, `probe`), но без собственной секции
 * `servers`: все серверы приходят только через `register()` (наш runtime
 * регистрирует серверы мультиапстримов; внешние плагины/строки — свои).
 *
 * Логика вынесена в тестируемое ядро {@link ManagerCore} (работает с любым
 * host-объектом: validate/mount/probe/authorization). Тонкая обёртка
 * {@link McpManager} — Cordis-сервис на реальном {@link McpClientHost} с
 * Remote-маркерами на прототипе (без декораторов).
 */

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client';
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials';
import z from '@deepseek-ai/schemastery';

const MAX_TIMER_DELAY_MS = 2147483647;

/** Schema of one managed MCP server entry (поля/дефолты как у dsh-mcp-manager). */
export const ServerEntrySchema = z.object({
  oauth: z.any(),
  transport: z.union(['stdio', 'streamable-http']).required(),
  command: z.string().default(''),
  args: z.array(String).default([]),
  env: z.dict(String).default({}),
  cwd: z.string().default(''),
  url: z.string().default(''),
  headers: z.dict(String).default({}),
  enabled: z.boolean().default(true),
  toolCallTimeoutMs: z.number(),
  startupTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30000),
  closeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
  reconnect: z.any(),
  toolLoading: z.union(['eager', 'on-demand']).default('eager'),
});

/** Structural JSON equality (undefined-поля игнорируются, как в JSON). */
export function deepEqualJson(left, right) {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!deepEqualJson(left[index], right[index])) return false;
    }
    return true;
  }
  if (typeof left === 'object') {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key) || !deepEqualJson(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function normalizeLog(log, ctx) {
  const call = (level, args) => {
    try {
      if (log && typeof log[level] === 'function') return log[level](...args);
      const raw = ctx?.logger;
      if (raw && typeof raw[level] === 'function') return raw[level](...args);
    } catch {
      // logging must never throw
    }
    return undefined;
  };
  return {
    info: (...args) => call('info', args),
    warn: (...args) => call('warn', args),
    error: (...args) => call('error', args),
    debug: (...args) => call('debug', args),
  };
}

/** Пустой владелец OAuth-попытки, когда host.authorization не вернул объект с нужными методами. */
function createEmptyAuthorization() {
  return {
    current: () => undefined,
    start: async () => {
      throw new Error('mcp-manager: OAuth is not configured for this server');
    },
    cancel: async () => {},
    retire: () => {},
    dispose: async () => ({ closeConfirmed: true }),
  };
}

/**
 * Тестируемое ядро менеджера. Не зависит от Cordis: host и ctx инжектируются.
 * `ctx` — контекст плагина-владельца (для эффектов регистрации, логов, credentials).
 */
export class ManagerCore {
  /**
   * @param options.host объект с validate/mount/probe/authorization (McpClientHost или fake)
   * @param options.ctx контекст-владелец (Cordis Context или fake)
   * @param options.log логгер { info, warn, error, debug }
   * @param options.emitStatus (name, status) => void — публикация mcp-manager/status
   * @param options.getCredentials () => credentials service | undefined
   */
  constructor({ host, ctx = {}, log, emitStatus, getCredentials } = {}) {
    if (!host) throw new TypeError('ManagerCore: host is required');
    this.host = host;
    this.ctx = ctx;
    this.log = normalizeLog(log, ctx);
    this.emitStatus = typeof emitStatus === 'function'
      ? emitStatus
      : (name, status) => {
        if (ctx && typeof ctx.parallel === 'function') {
          void Promise.resolve(ctx.parallel('mcp-manager/status', name, status)).catch((error) => {
            this.log.error(`mcp-manager: a mcp-manager/status listener failed for "${name}"`);
            this.log.error(error);
          });
        } else if (ctx && typeof ctx.emit === 'function') {
          try {
            ctx.emit('mcp-manager/status', name, status);
          } catch {
            // ignore
          }
        }
      };
    this.getCredentials = typeof getCredentials === 'function'
      ? getCredentials
      : () => (ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : undefined);
    /** @type {Map<string, any>} */
    this.instances = new Map();
    /** @type {Map<string, any>} */
    this.statuses = new Map();
    /** @type {Map<string, any>} */
    this.registrations = new Map();
    /** @type {Set<() => void>} */
    this.watchers = new Set();
    this.lifetime = new AbortController();
    this.tail = Promise.resolve();
    this.stopped = false;
  }

  /**
   * Зарегистрировать сервер на время жизни вызывающего контекста.
   * @param name ключ сервера и tool-пространство имён
   * @param entry запись сервера (transport, url/command, ...)
   * @param context контекст вызывающего (его effect держит регистрацию); по умолчанию ctx ядра
   * @returns идемпотентный disposer
   */
  register(name, entry, context = this.ctx) {
    const resolved = ServerEntrySchema({ ...entry, enabled: true });
    const owner = context && typeof context.effect === 'function' ? context : this.ctx;
    if (!owner || typeof owner.effect !== 'function') {
      throw new Error('mcp-manager: registration requires a Cordis-like context with effect()');
    }
    const dispose = owner.effect(() => {
      if (this.stopped) throw new Error('mcp-manager: the manager is disposed');
      if (this.registrations.has(name)) {
        throw new Error(`mcp-manager: server "${name}" is already configured or registered`);
      }
      this.validateEntries({ ...this.entries(), [name]: resolved });
      this.registrations.set(name, resolved);
      void this.entriesChanged(`registration of "${name}"`);
      return () => {
        this.registrations.delete(name);
        // A stopping manager unmounts every instance itself.
        if (!this.stopped) return this.entriesChanged(`removal of "${name}"`);
        return undefined;
      };
    }, 'mcpManager.register()');
    return () => void dispose();
  }

  /**
   * Прочитать зарегистрированные и оставшиеся runtime-записи без монтирования и проб.
   * @returns список { name, configured, status, authorization? }
   */
  list() {
    const entries = this.entries();
    return [...new Set([...Object.keys(entries), ...this.instances.keys()])].map((name) => {
      const authorization = this.instances.get(name)?.oauth?.current();
      return {
        name,
        configured: Object.hasOwn(entries, name),
        status: this.currentStatus(name, entries),
        ...authorization === undefined ? {} : { authorization },
      };
    });
  }

  /**
   * Поток снимков списка: текущий список сразу и после каждого изменения статуса/записей.
   * @param signal отмена подписки
   */
  async *watch(signal) {
    const ended = AbortSignal.any([signal, this.lifetime.signal]);
    const aborted = () => ended.aborted;
    let wake = Promise.withResolvers();
    let dirty = true;
    const notify = () => {
      dirty = true;
      wake.resolve();
    };
    this.watchers.add(notify);
    ended.addEventListener('abort', notify, { once: true });
    try {
      while (!aborted()) {
        if (!dirty) await wake.promise;
        if (aborted()) break;
        dirty = false;
        wake = Promise.withResolvers();
        yield this.list();
      }
    } finally {
      this.watchers.delete(notify);
      ended.removeEventListener('abort', notify);
    }
  }

  /**
   * Дождаться, пока ни один сервер не находится в первой попытке подключения
   * (`connecting` с attempt 0). Серверы, появившиеся во время ожидания, учитываются.
   * @param signal отмена ожидания
   * @returns имена, оставшиеся в первой попытке при отмене/остановке
   */
  async whenSettled(signal) {
    const firstAttempts = (servers) => servers
      .filter(({ status }) => status.state === 'connecting' && status.attempt === 0)
      .map(({ name }) => name);
    let pending = firstAttempts(this.list());
    for await (const servers of this.watch(signal)) {
      pending = firstAttempts(servers);
      if (pending.length === 0) break;
    }
    return pending;
  }

  /**
   * Пересобрать один сервер: dispose живого инстанса (если есть) и mount заново.
   * @param name имя сервера
   */
  async restart(name) {
    await this.enqueue(async () => {
      if (this.entries()[name] === undefined) {
        throw new Error(`mcp-manager: unknown server "${name}" — it is neither configured nor registered`);
      }
      await this.remount(name);
    });
  }

  /**
   * Проба сервера без затрагивания живого инстанса.
   * @param name имя сервера
   * @param options бюджет/лимиты/сигнал
   */
  async probe(name, options) {
    const record = this.recordFor(name);
    const entry = record.entrySnapshot;
    const lifetime = new AbortController();
    const owner = record;
    const signal = options?.signal === undefined
      ? lifetime.signal
      : AbortSignal.any([lifetime.signal, options.signal]);
    const done = this.host.probe(this.clientConfig(name, entry), { ...options, signal }).then((result) => {
      const closure = {
        closeConfirmed: result.closeConfirmed,
        ...result.cleanupError === undefined ? {} : { cleanupError: result.cleanupError },
      };
      if (!closure.closeConfirmed || closure.cleanupError !== undefined) {
        this.setStatus(name, { state: 'failed', reason: 'cleanup', result: this.retainCleanupFailure(owner, closure) });
      }
      return result;
    }).finally(() => {
      owner.probes.delete(lifetime);
    });
    owner.probes.set(lifetime, done);
    return done;
  }

  /** Начать явную OAuth-авторизацию (грант сохраняется до успешного коммита). */
  async startAuthorization(name) {
    return this.authorizationFor(name).start();
  }

  /** Отменить выбранную OAuth-попытку (чужие/устаревшие id игнорируются). */
  async cancelAuthorization(name, id) {
    await this.instances.get(name)?.oauth?.cancel(id);
  }

  /**
   * Слить авторизацию/пробы/соединения, удалить локальный грант и перемонтировать сервер.
   */
  async signOut(name) {
    const record = this.recordFor(name);
    const oauth = record.entrySnapshot.oauth;
    if (oauth === undefined) throw new Error('mcp-manager: OAuth is not configured for this server');
    const credentials = this.getCredentials();
    if (credentials === undefined) throw new Error('mcp-manager: OAuth requires a credentials provider');
    const key = parseCredentialKey(oauth.credentialKey);
    const assertUnchanged = () => {
      if (this.instances.get(name) !== record || !deepEqualJson(this.entries()[name], record.entrySnapshot)) {
        throw new Error('mcp-manager: server configuration changed before sign-out');
      }
    };
    record.signingOut = true;
    this.retire(record);
    await this.enqueue(async () => {
      assertUnchanged();
      const closed = await this.closeRecord(name, record);
      if (!closed) throw new Error('mcp-manager: sign-out requires completed connection and authorization cleanup');
      assertUnchanged();
      try {
        await credentials.deleteRecord(key);
      } finally {
        this.instances.delete(name);
        await this.remount(name);
      }
    }).finally(() => {
      record.signingOut = false;
    });
  }

  /**
   * Остановить сервис: запретить новые операции, отменить watch/пробы, погасить все инстансы.
   */
  async dispose() {
    this.stop();
    await this.tail;
    for (const [name, record] of [...this.instances]) {
      await this.unmount(name, record);
    }
    this.instances.clear();
    this.statuses.clear();
    this.registrations.clear();
    this.watchers.clear();
  }

  // -------- внутреннее --------

  authorizationFor(name) {
    const record = this.recordFor(name);
    const config = this.clientConfig(name, record.entrySnapshot);
    if (config.transport !== 'streamable-http' || config.oauth === undefined) {
      throw new Error('mcp-manager: OAuth is not configured for this server');
    }
    if (record.oauth === undefined) {
      const created = this.host.authorization({ ...config, oauth: config.oauth }, () => {
        this.notifyStatus(name, this.currentStatus(name));
      });
      record.oauth = created ?? createEmptyAuthorization();
    }
    return record.oauth;
  }

  recordFor(name) {
    if (this.stopped) throw new Error('mcp-manager: the manager is disposed');
    const entry = this.entries()[name];
    if (entry === undefined) throw new Error(`mcp-manager: unknown server "${name}"`);
    let record = this.instances.get(name);
    if (record === undefined) {
      record = { entrySnapshot: entry, probes: new Map() };
      this.instances.set(name, record);
    }
    if (record.retired || !deepEqualJson(entry, record.entrySnapshot)) {
      throw new Error(`mcp-manager: configuration for "${name}" is changing`);
    }
    if (record.failure !== undefined) {
      throw new Error(`mcp-manager: cleanup for "${name}" is incomplete; restart the Host`);
    }
    return record;
  }

  retire(record) {
    record.retired = true;
    record.detachStatus?.();
    record.oauth?.retire();
    for (const lifetime of record.probes.keys()) lifetime.abort();
  }

  stop() {
    this.stopped = true;
    this.lifetime.abort();
    for (const record of this.instances.values()) this.retire(record);
  }

  /** Зарегистрированные записи (в порядке регистрации). */
  entries() {
    return Object.fromEntries(this.registrations);
  }

  /** Пометить устаревшие записи и поставить reconcile в очередь. */
  entriesChanged(what) {
    const entries = this.entries();
    for (const [name, record] of this.instances) {
      if (!deepEqualJson(record.entrySnapshot, entries[name])) this.retire(record);
    }
    this.changed();
    return this.schedule(() => this.reconcileOnce(), what);
  }

  changed() {
    for (const notify of this.watchers) notify();
  }

  schedule(op, what) {
    return this.enqueue(op).catch((error) => {
      // Остановка менеджера сама гасит инстансы (dispose); очередь teardown-операций
      // не должна шуметь ошибками в лог.
      if (this.stopped && error instanceof Error && error.message === 'mcp-manager: the manager is disposed') return;
      this.log.error(`mcp-manager: ${what} failed`);
      this.log.error(error);
    });
  }

  enqueue(op) {
    const run = this.tail.then(async () => {
      if (this.stopped) throw new Error('mcp-manager: the manager is disposed');
      return op();
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async reconcileOnce() {
    const servers = this.entries();
    for (const [name, record] of this.instances) {
      const entry = servers[name];
      if ((!record.retired || record.signingOut) && entry !== undefined && deepEqualJson(entry, record.entrySnapshot)) continue;
      await this.unmount(name, record);
    }
    for (const name of this.statuses.keys()) {
      if (servers[name] === undefined && !this.instances.has(name)) this.statuses.delete(name);
    }
    this.changed();
    for (const [name, entry] of Object.entries(servers)) {
      const record = this.instances.get(name);
      if (record?.retired || record?.failure !== undefined) continue;
      if (!entry.enabled) {
        this.setStatus(name, { state: 'disabled' });
        continue;
      }
      if (record?.instance !== undefined) continue;
      this.mount(name, entry, record);
    }
  }

  async remount(name) {
    const record = this.instances.get(name);
    if (record?.signingOut) {
      if (!await this.closeRecord(name, record)) {
        throw new Error(`mcp-manager: cleanup for "${name}" is incomplete; restart the Host`);
      }
      return;
    }
    if (record !== undefined && !await this.unmount(name, record)) {
      throw new Error(`mcp-manager: cleanup for "${name}" is incomplete; restart the Host`);
    }
    const entry = this.entries()[name];
    if (entry === undefined || this.stopped) return;
    if (!entry.enabled) {
      this.setStatus(name, { state: 'disabled' });
      return;
    }
    this.mount(name, entry);
  }

  mount(name, entry, existing) {
    if (this.stopped || !deepEqualJson(this.entries()[name], entry)) return;
    const record = existing ?? { entrySnapshot: entry, probes: new Map() };
    this.instances.set(name, record);
    this.setStatus(name, { state: 'connecting', attempt: 0 });
    let instance;
    try {
      instance = record.instance = this.host.mount(this.clientConfig(name, entry));
    } catch (error) {
      record.instance = undefined;
      void this.schedule(async () => {
        if (record.retired) return;
        if (await this.unmount(name, record)) {
          this.setStatus(name, { state: 'failed', reason: 'load', lastError: String(error) });
        }
      }, `failed startup of "${name}"`);
      return;
    }
    void instance.ready.then((cell) => {
      if (record.retired) return;
      const publish = () => {
        if (record.retired) return;
        const status = cell.current();
        if (status.state === 'failed' && status.reason === 'unclosed-generation') {
          const hadFailure = record.failure !== undefined;
          const result = this.retainCleanupFailure(record, cell.closure());
          this.setStatus(name, hadFailure ? { state: 'failed', reason: 'cleanup', result } : status);
        } else if (record.failure === undefined) {
          this.setStatus(name, status);
        }
      };
      record.detachStatus = cell.onChange(publish);
      publish();
    }).catch((error) => {
      if (record.retired || this.stopped) return;
      void this.schedule(async () => {
        if (record.retired) return;
        if (await this.unmount(name, record)) {
          this.setStatus(name, { state: 'failed', reason: 'load', lastError: String(error) });
        }
      }, `failed startup of "${name}"`);
    });
  }

  async unmount(name, record) {
    if (!await this.closeRecord(name, record)) return false;
    this.instances.delete(name);
    return true;
  }

  async closeRecord(name, record) {
    this.retire(record);
    const [closure] = await Promise.all([
      record.instance?.dispose(),
      record.oauth?.dispose().then((result) => {
        if (result?.cleanupError !== undefined) this.retainCleanupFailure(record, result);
      }),
      Promise.allSettled([...record.probes.values()]),
    ]);
    if (closure !== undefined && (!closure.closeConfirmed || closure.cleanupError !== undefined)) {
      this.retainCleanupFailure(record, closure);
    }
    if (record.failure !== undefined) {
      this.setStatus(name, { state: 'failed', reason: 'cleanup', result: record.failure });
      return false;
    }
    if (record.oauth?.current() !== undefined) {
      delete record.oauth;
      this.notifyStatus(name, this.currentStatus(name));
    }
    return true;
  }

  retainCleanupFailure(record, result) {
    record.failure = {
      ...result,
      ...record.failure,
      closeConfirmed: result.closeConfirmed && record.failure?.closeConfirmed !== false,
    };
    return record.failure;
  }

  setStatus(name, status) {
    if (this.entries()[name] === undefined && !this.instances.has(name)) return;
    const previous = this.statuses.get(name);
    if (previous !== undefined && deepEqualJson(previous, status)) return;
    this.statuses.set(name, status);
    this.notifyStatus(name, status);
  }

  currentStatus(name, entries = this.entries()) {
    return this.statuses.get(name)
      ?? (entries[name]?.enabled ? { state: 'connecting', attempt: 0 } : { state: 'disabled' });
  }

  notifyStatus(name, status) {
    if (this.stopped) return;
    this.changed();
    try {
      this.emitStatus(name, status);
    } catch (error) {
      this.log.error(`mcp-manager: a mcp-manager/status listener failed for "${name}"`);
      this.log.error(error);
    }
  }

  validateEntries(entries) {
    const oauthKeys = new Set();
    for (const [name, entry] of Object.entries(entries)) {
      const path = `servers.${name}`;
      this.clientConfig(name, entry);
      if (entry.oauth !== undefined) {
        if (entry.transport !== 'streamable-http') throw new Error(`${path}: OAuth requires streamable-http`);
        try {
          parseCredentialKey(entry.oauth.credentialKey);
        } catch (error) {
          throw new Error(`${path}.oauth.credentialKey: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        if (oauthKeys.has(entry.oauth.credentialKey)) {
          throw new Error(`${path}: OAuth credentialKey is already assigned to another server`);
        }
        oauthKeys.add(entry.oauth.credentialKey);
      }
      if (entry.transport === 'stdio') {
        if (entry.command === '') {
          throw new Error(`${path}: a stdio server requires "command"`);
        }
        if (entry.url !== '') {
          throw new Error(`${path}: "url" is not a stdio field — remove it or set transport: streamable-http`);
        }
        if (Object.keys(entry.headers).length > 0) {
          throw new Error(`${path}: "headers" is not a stdio field — remove it or set transport: streamable-http`);
        }
      } else {
        if (entry.url === '') {
          throw new Error(`${path}: a streamable-http server requires "url"`);
        }
        if (entry.command !== '') {
          throw new Error(`${path}: "command" is not a streamable-http field — remove it or set transport: stdio`);
        }
        if (entry.args.length > 0) {
          throw new Error(`${path}: "args" is not a streamable-http field — remove it or set transport: stdio`);
        }
        if (Object.keys(entry.env).length > 0) {
          throw new Error(`${path}: "env" is not a streamable-http field — remove it or set transport: stdio`);
        }
        if (entry.cwd !== '') {
          throw new Error(`${path}: "cwd" is not a streamable-http field — remove it or set transport: stdio`);
        }
      }
    }
  }

  clientConfig(name, entry) {
    const shared = {
      serverName: name,
      failOnStartupError: false,
      expandTemplates: true,
      ...entry.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: entry.closeTimeoutMs },
      ...entry.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: entry.toolCallTimeoutMs },
      startupTimeoutMs: entry.startupTimeoutMs,
      ...entry.reconnect === undefined ? {} : { reconnect: entry.reconnect },
      toolLoading: entry.toolLoading,
    };
    const path = ['servers', name];
    if (entry.transport === 'stdio') {
      return this.host.validate({
        transport: 'stdio',
        command: entry.command,
        args: [...entry.args],
        env: { ...entry.env },
        cwd: entry.cwd,
        ...shared,
      }, path);
    }
    return this.host.validate({
      transport: 'streamable-http',
      ...entry.oauth === undefined ? {} : { oauth: { ...entry.oauth } },
      url: entry.url,
      headers: { ...entry.headers },
      ...shared,
    }, path);
  }
}

/** Фабрика ядра (для тестов и обёртки). */
export function createManagerCore(options) {
  return new ManagerCore(options);
}

/**
 * Cordis-сервис `ctx.mcpManager` поверх реального McpClientHost.
 * Тонкая обёртка: вся логика в {@link ManagerCore}.
 */
export class McpManager extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'mcpManager');
    this.ownerContext = ctx;
    this.host = new McpClientHost(ctx);
    const serviceLog = {
      info: (...args) => {
        try {
          ctx?.logger?.info?.(...args);
        } catch {
          // ignore
        }
      },
      warn: (...args) => {
        try {
          ctx?.logger?.warn?.(...args);
        } catch {
          // ignore
        }
      },
      error: (...args) => {
        try {
          ctx?.logger?.error?.(...args);
        } catch {
          // ignore
        }
      },
      debug: (...args) => {
        try {
          ctx?.logger?.debug?.(...args);
        } catch {
          // ignore
        }
      },
    };
    this.core = new ManagerCore({
      host: this.host,
      ctx,
      log: serviceLog,
      emitStatus: (name, status) => {
        if (typeof ctx.parallel === 'function') {
          void Promise.resolve(ctx.parallel('mcp-manager/status', name, status)).catch((error) => {
            serviceLog.error(`mcp-manager: a mcp-manager/status listener failed for "${name}"`);
            serviceLog.error(error);
          });
        }
      },
      getCredentials: () => (typeof ctx.get === 'function' ? ctx.get('credentials') : undefined),
    });
  }

  /** Зарегистрировать сервер на время жизни вызывающего плагина. */
  register(name, entry) {
    // В Cordis `this.ctx` внутри метода сервиса — контекст вызывающего (tracker).
    return this.core.register(name, entry, this.ctx);
  }

  list() {
    return this.core.list();
  }

  async *watch(signal) {
    yield* this.core.watch(signal);
  }

  async whenSettled(signal) {
    return this.core.whenSettled(signal);
  }

  async restart(name) {
    return this.core.restart(name);
  }

  probeFromClient(name, signal) {
    return this.core.probe(name, { signal });
  }

  probe(name, options) {
    return this.core.probe(name, options);
  }

  async startAuthorization(name) {
    return this.core.startAuthorization(name);
  }

  async cancelAuthorization(name, id) {
    return this.core.cancelAuthorization(name, id);
  }

  async signOut(name) {
    return this.core.signOut(name);
  }

  async dispose() {
    return this.core.dispose();
  }
}

/** Remote-маркеры (без декораторов): watch(stream), restart, probe(exportName probe). */
export const MCP_MANAGER_REMOTE_METHODS = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'watch', mode: 'stream', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'restart', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'probeFromClient', exportName: 'probe', invocation: Object.freeze({ kind: 'direct' }) }),
  ]),
});

Object.defineProperty(McpManager.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods', {
  configurable: true,
  value: MCP_MANAGER_REMOTE_METHODS,
});
