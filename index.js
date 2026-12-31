/**
 * dsh-mcp-hub
 *
 * Host-плагин DSH: собственный менеджер MCP-серверов (сервис ctx.mcpManager —
 * замена @deepseek-ai/dsh-mcp-manager) и регистрация серверов (Streamable HTTP)
 * по списку апстримов с приоритетом. Каждый апстрим — либо прямой URL, либо
 * SSH-туннель `ssh -N -T -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>`.
 * Плагин следит за здоровьем активного апстрима, переключается на следующий
 * доступный (с перерегистрацией сервера в mcpManager) и возвращается к более
 * приоритетному, когда тот снова доступен. Нативный UI (панель DSH Go +
 * редактор servers) входит в этот же плагин.
 *
 * Зависимости: @deepseek-ai/schemastery (Config-схема с volatile `servers`),
 * @deepseek-ai/dsh-mcp-client, @deepseek-ai/dsh-typert-protocol,
 * @deepseek-ai/dsh-credentials (менеджер MCP); остальное — node:*.
 * После обновления исходников нужен pnpm install.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { McpManager } from './manager.js';
import { McpHub } from './hub-remote.js';
import { registerMcpHubPanel } from './panel.js';

export const name = '@sh4de/dsh-mcp-hub';
// inject намеренно отсутствует: плагин сам предоставляет ctx.mcpManager
// (иначе Cordis ждал бы mcpManager от старого mcp-manager и была бы цикличность).

/**
 * Схема конфига плагина (Cordis/schemastery).
 * `servers` — volatile-поле: редактируется через settings.mutate из панели DSH Go
 * и приходит в apply как ref с .get(); role('secret') убирает servers из
 * redact-синка/describe. Корневые поля — z.any().default(...): неверный тип не
 * роняет схему, а обрабатывается normalizeSettings (warn + дефолт).
 */
export const Config = z.object({
  sshCommand: z.any().default('ssh'),
  probeTimeoutMs: z.any().default(2000),
  healthCheckIntervalMs: z.any().default(5000),
  failuresBeforeSwitch: z.any().default(2),
  returnToPreferred: z.any().default(true),
  preferredRecheckMs: z.any().default(30000),
  retryDelayMs: z.any().default(3000),
  sshStartupTimeoutMs: z.any().default(15000),
  killTimeoutMs: z.any().default(2000),
  servers: z.dict(z.any()).default({}).role('secret').volatile(),
});

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** Имена-ключи объекта, которые нельзя использовать как имя сервера (prototype pollution). */
const FORBIDDEN_SERVER_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

/** Fallback-пространство имён settings.mutate (реальный id берётся из ctx.fiber.entry.options.id). */
const SETTINGS_NS = 'mcp-hub';

const DEFAULTS = Object.freeze({
  sshCommand: 'ssh',
  probeTimeoutMs: 2000,
  healthCheckIntervalMs: 5000,
  failuresBeforeSwitch: 2,
  returnToPreferred: true,
  preferredRecheckMs: 30000,
  retryDelayMs: 3000,
  sshStartupTimeoutMs: 15000,
  killTimeoutMs: 2000,
});

/** Не чаще одного restart(name) на сервер за этот интервал. */
const RESTART_COOLDOWN_MS = 5000;
/** Не более стольких restart подряд на одну регистрацию (поколение). */
const MAX_RESTARTS_PER_GENERATION = 3;
/** Сколько хвоста stderr ssh держать для сообщения об ошибке. */
const STDERR_TAIL_LIMIT = 4096;
/** Интервал поллинга готовности TCP-порта туннеля. */
const TUNNEL_POLL_INTERVAL_MS = 100;
/** Окно стабильности после первого успешного TCP-connect: ssh не должен умереть сразу. */
const TUNNEL_STABILITY_MS = 300;
/** Верхняя граница таймеров Node (setTimeout). */
const MAX_TIMER_DELAY_MS = 2147483647;
/** Значения по умолчанию reconnect-политики mcp-client (см. connection.ts). */
const RECONNECT_DEFAULTS = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30000,
  maxAttempts: 10,
});
/**
 * Причины failed, для которых restart(name) в mcp-manager имеет смысл.
 * `gave-up`/`reconnect-disabled` — остановленные попытки mcp-client, `load` —
 * запись размонтирована без record.failure, поэтому remount() её пересоздаст.
 * `cleanup`/`unclosed-generation` блокируют restart (record.failure !== undefined).
 */
const RESTARTABLE_FAILURE_REASONS = new Set(['gave-up', 'reconnect-disabled', 'load']);
/** Текст ошибки mcp-manager при коллизии имени сервера. */
const REGISTER_COLLISION_RE = /already configured or registered|already registered|already in use/i;
/**
 * Постоянные ошибки register: повтор не поможет (менеджер остановлен, ошибка
 * валидации entry из schemastery/validateEntries/host.validate). Временные
 * (например, менеджер ещё не готов) повторяются с backoff.
 */
const REGISTER_PERMANENT_RE = /the manager is disposed|^servers\.|OAuth |is not a (?:stdio|streamable-http) field|requires "|expected |is required|invalid/i;

// -------- мелкие утилиты --------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function allStrings(record) {
  return Object.values(record).every((value) => typeof value === 'string');
}

function allPrimitives(record) {
  return Object.values(record).every(
    (value) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean',
  );
}

function isValidPort(value, allowZero = false) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  return value >= (allowZero ? 0 : 1) && value <= 65535;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Значение поля конфига: обычное значение или volatile-ref с .get(). */
function readValue(value) {
  return value && typeof value.get === 'function' ? value.get() : value;
}

function expandHome(file) {
  if (typeof file !== 'string') return file;
  const home = os.homedir();
  if (file === '~') return home;
  if (file.startsWith('~/')) return path.join(home, file.slice(2));
  return file;
}

/** Только scheme//host — без userinfo, pathname, query и hash (для логов и панели). */
function safeOrigin(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-url>';
  }
}

function resolveUrlPath(upstreamPath, serverPath) {
  const candidate = upstreamPath !== undefined
    ? upstreamPath
    : serverPath !== undefined
      ? serverPath
      : '/';
  return candidate.startsWith('/') ? candidate : `/${candidate}`;
}

function formatSshOptionValue(value) {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value);
}

function createLogger(ctx) {
  const raw = ctx?.logger;
  const call = (level, message) => {
    try {
      if (raw && typeof raw[level] === 'function') {
        raw[level](message);
      } else if (level !== 'info' && typeof console[level] === 'function') {
        console[level](message);
      }
    } catch {
      // логгер не должен ронять плагин
    }
  };
  return {
    info: (message) => call('info', message),
    warn: (message) => call('warn', message),
    error: (message) => call('error', message),
  };
}

// -------- ssh args --------

/**
 * Собрать аргументы ssh для одного ssh-апстрима.
 *
 * Порядок: `-N -T -L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>`,
 * `-o Key=Value` (дефолты переопределяются ssh.options), `-p <port>`,
 * `-i <expandHome(identityFile)>` (+ `-o IdentitiesOnly=yes`, если задан
 * identityFile и IdentitiesOnly не переопределён), `-l <user>`,
 * ssh.extraArgs, затем ssh.host.
 *
 * @param upstream нормализованный ssh-апстрим ({ ssh, remoteHost, remotePort })
 * @param options.localPort локальный порт forwarding'а
 * @param options.probeTimeoutMs из него считается ConnectTimeout
 * @returns {string[]}
 */
function buildSshArgs(upstream, { localPort, probeTimeoutMs } = {}) {
  const ssh = upstream?.ssh ?? {};
  const args = [
    '-N',
    '-T',
    '-L',
    `127.0.0.1:${localPort}:${upstream.remoteHost}:${upstream.remotePort}`,
  ];

  const overrides = isPlainObject(ssh.options) ? ssh.options : {};
  const timeout = typeof probeTimeoutMs === 'number' && Number.isFinite(probeTimeoutMs)
    ? probeTimeoutMs
    : DEFAULTS.probeTimeoutMs;
  const options = {
    BatchMode: 'yes',
    ExitOnForwardFailure: 'yes',
    ServerAliveInterval: 15,
    ServerAliveCountMax: 3,
    StrictHostKeyChecking: 'accept-new',
    ConnectTimeout: Math.max(1, Math.ceil(timeout / 1000)),
    ControlMaster: 'no',
    ...overrides,
  };
  for (const key of Object.keys(options)) {
    args.push('-o', `${key}=${formatSshOptionValue(options[key])}`);
  }

  if (ssh.port !== undefined && ssh.port !== null) {
    args.push('-p', String(ssh.port));
  }

  if (typeof ssh.identityFile === 'string' && ssh.identityFile.length > 0) {
    args.push('-i', expandHome(ssh.identityFile));
    if (!Object.hasOwn(overrides, 'IdentitiesOnly')) {
      args.push('-o', 'IdentitiesOnly=yes');
    }
  }

  if (typeof ssh.user === 'string' && ssh.user.length > 0) {
    args.push('-l', ssh.user);
  }

  if (Array.isArray(ssh.extraArgs)) {
    for (const extra of ssh.extraArgs) args.push(String(extra));
  }

  args.push(ssh.host);
  return args;
}

// -------- сетевые пробы --------

/** TCP-connect к 127.0.0.1:<port>; true — порт принимает соединения. */
function tcpConnect(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    let done = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * HTTP-проба: GET по url с таймаутом. Любой HTTP-ответ (любой статус) — путь
 * жив; сетевая ошибка или таймаут — нет.
 */
function httpProbe(url, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve(false);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let request = null;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      try {
        request?.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    try {
      request = transport.request(
        parsed,
        {
          method: 'GET',
          headers: { accept: 'application/json, text/event-stream, */*', connection: 'close' },
        },
        (response) => {
          try {
            response.resume();
          } catch {
            // ignore
          }
          finish(true);
        },
      );
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    request.on('error', () => finish(false));
    request.on('timeout', () => finish(false));
    try {
      request.end();
    } catch {
      finish(false);
    }
  });
}

/** Выделить свободный loopback-порт: listen(0,'127.0.0.1') → port → close. */
function allocateLocalPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

/**
 * Проверить, что явный localPort свободен: временный listen(localPort,'127.0.0.1')
 * и немедленный close. EADDRINUSE (и любая другая ошибка listen) → reject.
 */
function checkLocalPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  });
}

// -------- валидация конфига --------

function pickSetting(rootRaw, serverRaw, key) {
  const serverValue = readValue(serverRaw ? serverRaw[key] : undefined);
  if (serverValue !== undefined && serverValue !== null) return serverValue;
  const rootValue = readValue(rootRaw ? rootRaw[key] : undefined);
  if (rootValue !== undefined && rootValue !== null) return rootValue;
  return undefined;
}

function normalizeSettings(rootRaw, serverRaw, log, label) {
  const prefix = `dsh-mcp-hub(${label})`;
  const readString = (key, fallback) => {
    const value = pickSetting(rootRaw, serverRaw, key);
    if (value === undefined) return fallback;
    if (typeof value === 'string' && value.length > 0) return value;
    log.warn(`${prefix}: "${key}" must be a non-empty string; using default`);
    return fallback;
  };
  const readNumber = (key, fallback, min = 1) => {
    const value = pickSetting(rootRaw, serverRaw, key);
    if (value === undefined) return fallback;
    if (
      typeof value === 'number'
      && Number.isFinite(value)
      && value >= min
      && value <= MAX_TIMER_DELAY_MS
    ) {
      return value;
    }
    log.warn(`${prefix}: "${key}" must be a number between ${min} and ${MAX_TIMER_DELAY_MS}; using default ${fallback}`);
    return fallback;
  };
  const readBoolean = (key, fallback) => {
    const value = pickSetting(rootRaw, serverRaw, key);
    if (value === undefined) return fallback;
    if (typeof value === 'boolean') return value;
    log.warn(`${prefix}: "${key}" must be a boolean; using default ${fallback}`);
    return fallback;
  };
  const failuresBeforeSwitch = Math.floor(
    readNumber('failuresBeforeSwitch', DEFAULTS.failuresBeforeSwitch, 1),
  );
  return {
    sshCommand: readString('sshCommand', DEFAULTS.sshCommand),
    probeTimeoutMs: readNumber('probeTimeoutMs', DEFAULTS.probeTimeoutMs, 1),
    healthCheckIntervalMs: readNumber('healthCheckIntervalMs', DEFAULTS.healthCheckIntervalMs, 1),
    failuresBeforeSwitch: Math.max(1, failuresBeforeSwitch),
    returnToPreferred: readBoolean('returnToPreferred', DEFAULTS.returnToPreferred),
    preferredRecheckMs: readNumber('preferredRecheckMs', DEFAULTS.preferredRecheckMs, 1),
    retryDelayMs: readNumber('retryDelayMs', DEFAULTS.retryDelayMs, 1),
    sshStartupTimeoutMs: readNumber('sshStartupTimeoutMs', DEFAULTS.sshStartupTimeoutMs, 1),
    killTimeoutMs: readNumber('killTimeoutMs', DEFAULTS.killTimeoutMs, 0),
  };
}

/**
 * Проверить и нормализовать конфиг одного сервера.
 * При ошибке пишет logger.error с именем сервера и полем и возвращает null
 * (сервер пропускается, остальные работают).
 */
function validateServer(serverName, serverRaw, rootRaw, log, usedLocalPorts) {
  const fail = (field, reason) => {
    log.error(`dsh-mcp-hub(${serverName}): ${field}: ${reason}`);
    return null;
  };

  if (!SERVER_NAME_RE.test(serverName) || FORBIDDEN_SERVER_NAMES.has(serverName)) {
    return fail('name', 'must match [A-Za-z0-9_-]{1,32} and must not be a reserved name');
  }
  if (!isPlainObject(serverRaw)) {
    return fail('config', 'must be an object');
  }
  if (!Array.isArray(serverRaw.upstreams) || serverRaw.upstreams.length === 0) {
    return fail('upstreams', 'must be a non-empty array');
  }

  const mcp = {
    path: undefined,
    oauth: undefined,
    headers: {},
    toolLoading: undefined,
    reconnect: undefined,
    startupTimeoutMs: undefined,
    toolCallTimeoutMs: undefined,
    closeTimeoutMs: undefined,
  };
  const mcpRaw = serverRaw.mcp;
  if (mcpRaw !== undefined) {
    if (!isPlainObject(mcpRaw)) return fail('mcp', 'must be an object');
    if (mcpRaw.path !== undefined && typeof mcpRaw.path !== 'string') {
      return fail('mcp.path', 'must be a string');
    }
    if (mcpRaw.headers !== undefined) {
      if (!isPlainObject(mcpRaw.headers) || !allStrings(mcpRaw.headers)) {
        return fail('mcp.headers', 'must be an object with string values');
      }
    }
    if (mcpRaw.oauth !== undefined && !isPlainObject(mcpRaw.oauth)) {
      return fail('mcp.oauth', 'must be an object');
    }
    if (
      mcpRaw.toolLoading !== undefined
      && mcpRaw.toolLoading !== 'eager'
      && mcpRaw.toolLoading !== 'on-demand'
    ) {
      return fail('mcp.toolLoading', 'must be "eager" or "on-demand"');
    }
    for (const key of ['startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs']) {
      if (
        mcpRaw[key] !== undefined
        && !(
          typeof mcpRaw[key] === 'number'
          && Number.isFinite(mcpRaw[key])
          && mcpRaw[key] > 0
          && mcpRaw[key] <= MAX_TIMER_DELAY_MS
        )
      ) {
        return fail(`mcp.${key}`, `must be a positive number no greater than ${MAX_TIMER_DELAY_MS}`);
      }
    }
    if (mcpRaw.reconnect !== undefined) {
      if (!isPlainObject(mcpRaw.reconnect)) return fail('mcp.reconnect', 'must be an object');
      const reconnect = mcpRaw.reconnect;
      for (const key of Object.keys(reconnect)) {
        if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) {
          return fail(`mcp.reconnect.${key}`, 'is not a reconnect option');
        }
      }
      if (reconnect.enabled !== undefined && typeof reconnect.enabled !== 'boolean') {
        return fail('mcp.reconnect.enabled', 'must be a boolean');
      }
      for (const key of ['initialDelayMs', 'maxDelayMs']) {
        if (reconnect[key] === undefined) continue;
        if (
          typeof reconnect[key] !== 'number'
          || !Number.isFinite(reconnect[key])
          || reconnect[key] <= 0
          || reconnect[key] > MAX_TIMER_DELAY_MS
        ) {
          return fail(
            `mcp.reconnect.${key}`,
            `must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`,
          );
        }
      }
      const initialDelayMs = reconnect.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs;
      const maxDelayMs = reconnect.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs;
      if (initialDelayMs > maxDelayMs) {
        return fail('mcp.reconnect.initialDelayMs', 'must be less than or equal to maxDelayMs');
      }
      if (
        reconnect.maxAttempts !== undefined
        && !(Number.isInteger(reconnect.maxAttempts) && reconnect.maxAttempts >= 1)
      ) {
        return fail('mcp.reconnect.maxAttempts', 'must be a positive integer');
      }
    }
    mcp.path = mcpRaw.path;
    mcp.oauth = mcpRaw.oauth ? { ...mcpRaw.oauth } : undefined;
    mcp.headers = { ...(mcpRaw.headers ?? {}) };
    mcp.toolLoading = mcpRaw.toolLoading;
    mcp.reconnect = mcpRaw.reconnect ? { ...mcpRaw.reconnect } : undefined;
    mcp.startupTimeoutMs = mcpRaw.startupTimeoutMs;
    mcp.toolCallTimeoutMs = mcpRaw.toolCallTimeoutMs;
    mcp.closeTimeoutMs = mcpRaw.closeTimeoutMs;
  }

  const upstreams = [];
  const localPorts = new Map();
  for (let i = 0; i < serverRaw.upstreams.length; i += 1) {
    const raw = serverRaw.upstreams[i];
    const pref = `upstreams[${i}]`;
    if (!isPlainObject(raw)) return fail(pref, 'must be an object');
    if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length === 0)) {
      return fail(`${pref}.name`, 'must be a non-empty string');
    }
    if (raw.headers !== undefined) {
      if (!isPlainObject(raw.headers) || !allStrings(raw.headers)) {
        return fail(`${pref}.headers`, 'must be an object with string values');
      }
    }
    const headers = { ...(raw.headers ?? {}) };

    if (raw.type === 'direct') {
      if (raw.path !== undefined) {
        return fail(
          `${pref}.path`,
          'is supported only for ssh upstreams; include the path in "url" for direct upstreams',
        );
      }
      if (typeof raw.url !== 'string' || raw.url.length === 0) {
        return fail(`${pref}.url`, 'direct upstream requires an http(s) URL');
      }
      let parsed;
      try {
        parsed = new URL(raw.url);
      } catch {
        return fail(`${pref}.url`, 'direct upstream requires a valid http(s) URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail(`${pref}.url`, 'direct upstream requires an http(s) URL');
      }
      upstreams.push({
        index: i,
        name: raw.name ?? pref,
        type: 'direct',
        url: raw.url,
        headers,
      });
    } else if (raw.type === 'ssh') {
      const ssh = raw.ssh;
      if (!isPlainObject(ssh)) return fail(`${pref}.ssh`, 'must be an object');
      if (typeof ssh.host !== 'string' || ssh.host.trim().length === 0) {
        return fail(`${pref}.ssh.host`, 'must be a non-empty string');
      }
      if (typeof raw.remoteHost !== 'string' || raw.remoteHost.trim().length === 0) {
        return fail(`${pref}.remoteHost`, 'must be a non-empty string');
      }
      if (!isValidPort(raw.remotePort)) {
        return fail(`${pref}.remotePort`, 'must be an integer within 1..65535');
      }
      if (
        raw.localPort !== undefined
        && raw.localPort !== null
        && !isValidPort(raw.localPort, true)
      ) {
        return fail(`${pref}.localPort`, 'must be an integer within 0..65535');
      }
      if (
        ssh.port !== undefined
        && ssh.port !== null
        && !isValidPort(ssh.port)
      ) {
        return fail(`${pref}.ssh.port`, 'must be an integer within 1..65535');
      }
      if (ssh.user !== undefined && (typeof ssh.user !== 'string' || ssh.user.length === 0)) {
        return fail(`${pref}.ssh.user`, 'must be a non-empty string');
      }
      if (
        ssh.identityFile !== undefined
        && (typeof ssh.identityFile !== 'string' || ssh.identityFile.length === 0)
      ) {
        return fail(`${pref}.ssh.identityFile`, 'must be a non-empty string');
      }
      if (ssh.options !== undefined && (!isPlainObject(ssh.options) || !allPrimitives(ssh.options))) {
        return fail(`${pref}.ssh.options`, 'must be an object with string, number, or boolean values');
      }
      if (
        ssh.extraArgs !== undefined
        && (!Array.isArray(ssh.extraArgs) || ssh.extraArgs.some((arg) => typeof arg !== 'string'))
      ) {
        return fail(`${pref}.ssh.extraArgs`, 'must be an array of strings');
      }
      if (raw.path !== undefined && typeof raw.path !== 'string') {
        return fail(`${pref}.path`, 'must be a string');
      }
      const localPort = raw.localPort ?? undefined;
      if (typeof localPort === 'number' && localPort > 0) {
        if (localPorts.has(localPort)) {
          return fail(
            `${pref}.localPort`,
            `duplicates localPort ${localPort} of ${localPorts.get(localPort)}`,
          );
        }
        if (usedLocalPorts && usedLocalPorts.has(localPort)) {
          return fail(
            `${pref}.localPort`,
            `localPort ${localPort} is already used by server "${usedLocalPorts.get(localPort)}"`,
          );
        }
        localPorts.set(localPort, pref);
      }
      upstreams.push({
        index: i,
        name: raw.name ?? pref,
        type: 'ssh',
        ssh: {
          host: ssh.host,
          user: ssh.user,
          port: ssh.port,
          identityFile: ssh.identityFile,
          options: ssh.options ? { ...ssh.options } : undefined,
          extraArgs: ssh.extraArgs ? [...ssh.extraArgs] : undefined,
        },
        remoteHost: raw.remoteHost,
        remotePort: raw.remotePort,
        localPort,
        path: raw.path,
        headers,
      });
    } else {
      return fail(`${pref}.type`, 'must be "direct" or "ssh"');
    }
  }

  const timerSettings = [
    ['probeTimeoutMs', 1],
    ['healthCheckIntervalMs', 1],
    ['preferredRecheckMs', 1],
    ['retryDelayMs', 1],
    ['sshStartupTimeoutMs', 1],
    ['killTimeoutMs', 0],
  ];
  for (const [key, min] of timerSettings) {
    const value = pickSetting(rootRaw, serverRaw, key);
    if (value === undefined) continue;
    if (
      typeof value !== 'number'
      || !Number.isFinite(value)
      || value < min
      || value > MAX_TIMER_DELAY_MS
    ) {
      return fail(key, `must be a finite number between ${min} and ${MAX_TIMER_DELAY_MS}`);
    }
  }
  const failuresSetting = pickSetting(rootRaw, serverRaw, 'failuresBeforeSwitch');
  if (
    failuresSetting !== undefined
    && !(
      typeof failuresSetting === 'number'
      && Number.isInteger(failuresSetting)
      && failuresSetting >= 1
      && failuresSetting <= MAX_TIMER_DELAY_MS
    )
  ) {
    return fail('failuresBeforeSwitch', `must be an integer between 1 and ${MAX_TIMER_DELAY_MS}`);
  }
  const preferredSetting = pickSetting(rootRaw, serverRaw, 'returnToPreferred');
  if (preferredSetting !== undefined && typeof preferredSetting !== 'boolean') {
    return fail('returnToPreferred', 'must be a boolean');
  }
  const sshCommandSetting = pickSetting(rootRaw, serverRaw, 'sshCommand');
  if (
    sshCommandSetting !== undefined
    && (typeof sshCommandSetting !== 'string' || sshCommandSetting.length === 0)
  ) {
    return fail('sshCommand', 'must be a non-empty string');
  }

  const settings = normalizeSettings(rootRaw, serverRaw, log, serverName);
  return { settings, mcp, upstreams };
}

// -------- супервизор одного сервера --------

function createRuntime({ ctx, serverName, settings, mcp, upstreams, log }) {
  // Cooldown restart: не чаще раза в ~5 с; при коротком healthCheckIntervalMs
  // (быстрый мониторинг) допускается чаще, чтобы лимит restart был достижим.
  const restartCooldownMs = Math.min(RESTART_COOLDOWN_MS, settings.healthCheckIntervalMs);
  const noHealthyLogInterval = Math.max(settings.retryDelayMs, restartCooldownMs, 1000);
  const registerWarnInterval = Math.max(settings.retryDelayMs, 1000);
  /** Отдельные ожидающие окна стабильности туннеля: будим только publish остановки. */
  const stabilityWaiters = new Set();
  const state = {
    disposed: false,
    stopped: false,
    activeIndex: -1,
    registration: null,
    /** Поколение регистрации: инкремент при каждой новой регистрации (новый URL). */
    generation: 0,
    /** Счётчик событий failed: позволяет не затереть failed, пришедший во время await restart. */
    failedEpoch: 0,
    statusFailed: false,
    statusReason: undefined,
    failedGeneration: null,
    forceCheck: false,
    /** Ручной выбор апстрима из панели DSH Go: держится до «Авто» или отказа активного. */
    manualIndex: null,
    /** Ожидающий ручной переключатель, который обработает супервизор. */
    desiredIndex: null,
    /** «Авто» просит немедленно проверить более приоритетные апстримы. */
    forcePreferred: false,
    /** Эпоха ручного управления: инкремент на requestSwitch/clearManual; защищает от гонки «Авто» во время switch. */
    manualEpoch: 0,
    /** Последняя необратимая ошибка сервера (коллизия/валидация register, crash супервизора). */
    lastError: null,
    lastRestartAt: 0,
    restartCount: 0,
    permanentFailureLogged: false,
    restartLimitLogged: false,
    lastNoHealthyLogAt: 0,
    lastRegisterWarnAt: 0,
    failures: 0,
    /** индекс апстрима → { child, localPort, stderr, exited, exitInfo, exitPromise } */
    tunnels: new Map(),
    /** индекс апстрима → выбранный/выделенный локальный порт (кэш на всё время жизни плагина) */
    ports: new Map(),
    waiters: new Set(),
    loopPromise: null,
    disposePromise: null,
  };

  const labelOf = (index) => upstreams[index]?.name ?? `#${index}`;

  /**
   * Доступ к сервису mcpManager без Cordis inject: через ctx.get (как у
   * потребителей) с fallback на свойство ctx.mcpManager (stub-тесты и
   * упрощённые контексты, где сервис ещё не виден через get).
   */
  function getMcpManager() {
    let manager;
    try {
      manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined;
    } catch {
      manager = undefined;
    }
    if (manager === undefined) {
      try {
        manager = ctx.mcpManager;
      } catch {
        manager = undefined;
      }
    }
    if (!manager) throw new Error('dsh-mcp-hub: ctx.mcpManager is not available');
    return manager;
  }

  function notify() {
    const current = [...state.waiters];
    state.waiters.clear();
    for (const resolve of current) {
      try {
        resolve();
      } catch {
        // ignore
      }
    }
  }

  /** Публикация остановки: будит окна стабильности (обычный notify() их не трогает). */
  function wakeStability() {
    const current = [...stabilityWaiters];
    stabilityWaiters.clear();
    for (const finish of current) {
      try {
        finish();
      } catch {
        // ignore
      }
    }
  }

  /** Таймер окна стабильности: не зависит от notify() статусов, только dispose/stopped. */
  function waitStability(ms) {
    return new Promise((resolve) => {
      if (state.disposed || state.stopped) {
        resolve();
        return;
      }
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        stabilityWaiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, Math.max(1, ms));
      stabilityWaiters.add(finish);
    });
  }

  /** Abortable sleep: просыпается раньше по notify() (dispose, status failed). */
  function sleep(ms) {
    return new Promise((resolve) => {
      if (state.disposed || state.stopped) {
        resolve();
        return;
      }
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        state.waiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, Math.max(1, typeof ms === 'number' ? ms : 0));
      state.waiters.add(finish);
    });
  }

  function urlFor(index) {
    const upstream = upstreams[index];
    if (!upstream) return null;
    if (upstream.type === 'direct') return upstream.url;
    const localPort = state.ports.get(index);
    if (!localPort) return null;
    return `http://127.0.0.1:${localPort}${resolveUrlPath(upstream.path, mcp.path)}`;
  }

  function entryFor(index) {
    const upstream = upstreams[index];
    const entry = {
      transport: 'streamable-http',
      url: urlFor(index),
      headers: { ...(mcp.headers ?? {}), ...(upstream.headers ?? {}) },
    };
    if (mcp.toolLoading !== undefined) entry.toolLoading = mcp.toolLoading;
    if (mcp.oauth !== undefined) entry.oauth = { ...mcp.oauth };
    if (mcp.reconnect !== undefined) entry.reconnect = mcp.reconnect;
    if (mcp.startupTimeoutMs !== undefined) entry.startupTimeoutMs = mcp.startupTimeoutMs;
    if (mcp.toolCallTimeoutMs !== undefined) entry.toolCallTimeoutMs = mcp.toolCallTimeoutMs;
    if (mcp.closeTimeoutMs !== undefined) entry.closeTimeoutMs = mcp.closeTimeoutMs;
    return entry;
  }

  function waitForExit(tunnel, ms) {
    if (tunnel.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(tunnel.exited), Math.max(0, ms));
      tunnel.exitPromise.then(() => finish(true));
    });
  }

  async function killTunnel(index) {
    const tunnel = state.tunnels.get(index);
    if (!tunnel) return;
    state.tunnels.delete(index);
    const child = tunnel.child;
    if (tunnel.exited || !child) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    let exited = await waitForExit(tunnel, settings.killTimeoutMs);
    if (!exited) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      exited = await waitForExit(tunnel, settings.killTimeoutMs);
    }
    if (!exited) {
      log.warn(`dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh process did not exit after SIGKILL`);
    }
  }

  async function stopAllTunnels() {
    const indexes = [...state.tunnels.keys()];
    for (const index of indexes) {
      try {
        await killTunnel(index);
      } catch {
        // ignore
      }
    }
  }

  async function killInactiveTunnels(activeIndex) {
    const indexes = [...state.tunnels.keys()].filter((index) => index !== activeIndex);
    for (const index of indexes) {
      try {
        await killTunnel(index);
      } catch {
        // ignore
      }
    }
  }

  function stderrTail(tunnel) {
    const text = tunnel.stderr.trim();
    return text.length > 0 ? text : '(no stderr output)';
  }

  async function ensureTunnel(index) {
    const upstream = upstreams[index];
    if (!upstream || upstream.type !== 'ssh') return true;

    const existing = state.tunnels.get(index);
    if (existing && !existing.exited) return true;

    let localPort;
    if (typeof upstream.localPort === 'number' && upstream.localPort > 0) {
      localPort = upstream.localPort;
      // Явный порт: до spawn убедиться, что он свободен, иначе ssh завершится
      // с EADDRINUSE, а TCP-проба может попасть в чужой сервис (false-ready).
      try {
        await checkLocalPortAvailable(localPort);
      } catch (error) {
        log.warn(
          `dsh-mcp-hub(${serverName}): ${labelOf(index)}: local port 127.0.0.1:${localPort} is not available: ${errorMessage(error)}`,
        );
        return false;
      }
    } else {
      localPort = state.ports.get(index);
      if (!localPort) {
        try {
          localPort = await allocateLocalPort();
        } catch (error) {
          log.warn(
            `dsh-mcp-hub(${serverName}): ${labelOf(index)}: cannot allocate a local port: ${errorMessage(error)}`,
          );
          return false;
        }
        if (!localPort) {
          log.warn(`dsh-mcp-hub(${serverName}): ${labelOf(index)}: no free local port`);
          return false;
        }
      }
    }
    state.ports.set(index, localPort);
    if (state.disposed || state.stopped) return false;

    let child;
    try {
      child = spawn(
        settings.sshCommand,
        buildSshArgs(upstream, { localPort, probeTimeoutMs: settings.probeTimeoutMs }),
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch (error) {
      log.warn(
        `dsh-mcp-hub(${serverName}): ${labelOf(index)}: cannot spawn ssh: ${errorMessage(error)}`,
      );
      return false;
    }

    const tunnel = {
      child,
      stderr: '',
      exited: false,
      exitInfo: null,
      exitPromise: null,
      resolveExit: null,
    };
    tunnel.exitPromise = new Promise((resolve) => {
      tunnel.resolveExit = resolve;
    });
    const markExited = (info) => {
      if (tunnel.exited) return;
      tunnel.exited = true;
      tunnel.exitInfo = info;
      try {
        tunnel.resolveExit(info);
      } catch {
        // ignore
      }
    };
    child.once('exit', (code, signal) => markExited({ code, signal }));
    child.once('error', (error) => {
      log.warn(
        `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh process error: ${errorMessage(error)}`,
      );
      markExited({ code: null, signal: null });
    });
    if (child.stderr) {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', (chunk) => {
        tunnel.stderr += String(chunk);
        if (tunnel.stderr.length > STDERR_TAIL_LIMIT) {
          tunnel.stderr = tunnel.stderr.slice(-STDERR_TAIL_LIMIT);
        }
      });
      child.stderr.on('error', () => {});
    }
    state.tunnels.set(index, tunnel);
    log.info(
      `dsh-mcp-hub(${serverName}): ${labelOf(index)}: starting ssh tunnel on 127.0.0.1:${localPort}`,
    );

    // Ждём, пока ssh поднимет локальный порт (поллинг TCP-connect каждые 100 мс).
    const deadline = Date.now() + settings.sshStartupTimeoutMs;
    for (;;) {
      if (state.disposed || state.stopped) {
        await killTunnel(index);
        return false;
      }
      if (tunnel.exited) {
        const info = tunnel.exitInfo ?? { code: null, signal: null };
        log.warn(
          `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh exited before the tunnel was ready (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'}): ${stderrTail(tunnel)}`,
        );
        await killTunnel(index);
        return false;
      }
      let ready = false;
      try {
        ready = await tcpConnect(localPort);
      } catch {
        ready = false;
      }
      if (ready && !tunnel.exited) {
        // Окно стабильности: ssh не должен умереть сразу после connect
        // (например, из-за EADDRINUSE на localPort) — иначе это false-ready.
        // Отдельный таймер: события mcp-manager/status его не укорачивают.
        await waitStability(TUNNEL_STABILITY_MS);
        if (state.disposed || state.stopped) {
          await killTunnel(index);
          return false;
        }
        if (tunnel.exited) {
          const info = tunnel.exitInfo ?? { code: null, signal: null };
          log.warn(
            `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh exited right after connecting to 127.0.0.1:${localPort} (code=${info.code ?? 'null'}, signal=${info.signal ?? 'null'}): ${stderrTail(tunnel)}`,
          );
          await killTunnel(index);
          return false;
        }
        let stable = false;
        try {
          stable = await tcpConnect(localPort);
        } catch {
          stable = false;
        }
        if (stable) {
          log.info(
            `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh tunnel is ready on 127.0.0.1:${localPort}`,
          );
          return true;
        }
      }
      if (Date.now() >= deadline) {
        log.warn(
          `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh tunnel did not become ready within ${settings.sshStartupTimeoutMs}ms: ${stderrTail(tunnel)}`,
        );
        await killTunnel(index);
        return false;
      }
      await sleep(TUNNEL_POLL_INTERVAL_MS);
    }
  }

  /** ensureTunnel (для ssh) + HTTP-проба локального/прямого URL. */
  async function probeUpstream(index) {
    const upstream = upstreams[index];
    if (!upstream) return false;
    if (upstream.type === 'ssh') {
      const tunnelOk = await ensureTunnel(index);
      if (!tunnelOk || state.disposed || state.stopped) return false;
    }
    const url = urlFor(index);
    if (!url) return false;
    const ok = await httpProbe(url, settings.probeTimeoutMs);
    if (upstream.type === 'ssh') {
      // ssh мог умереть во время HTTP-пробы: такой путь живьём не считать.
      const tunnel = state.tunnels.get(index);
      if (!tunnel || tunnel.exited) {
        log.warn(
          `dsh-mcp-hub(${serverName}): ${labelOf(index)}: ssh tunnel exited during the HTTP probe`,
        );
        return false;
      }
    }
    return ok;
  }

  /**
   * Сделать апстрим activeIndex активным: подготовить (туннель + проба), затем
   * перерегистрировать сервер, если URL изменился.
   * @returns {Promise<boolean>} удалось ли переключиться
   */
  async function switchTo(index, options = {}) {
    const manual = options.manual === true;
    // Эпоха ручного управления на входе в switch: если за время await нажали
    // «Авто» (manualEpoch изменился), ручной режим не включаем.
    const epoch = typeof options.epoch === 'number' ? options.epoch : state.manualEpoch;
    const applyManual = () => {
      if (!manual) {
        state.manualIndex = null;
      } else if (epoch === state.manualEpoch) {
        state.manualIndex = index;
      } else {
        state.manualIndex = null;
      }
    };
    if (state.disposed || state.stopped) return false;

    const ok = await probeUpstream(index);
    if (state.disposed || state.stopped) return false;
    if (!ok) {
      if (upstreams[index]?.type === 'ssh') {
        try {
          await killTunnel(index);
        } catch {
          // ignore
        }
      }
      return false;
    }

    const url = urlFor(index);
    if (!url) return false;

    if (state.registration && state.registration.url === url) {
      state.activeIndex = index;
      state.failures = 0;
      applyManual();
      await killInactiveTunnels(index);
      return true;
    }

    if (state.registration) {
      const previous = state.registration;
      state.registration = null;
      try {
        await previous.dispose();
      } catch (error) {
        log.warn(
          `dsh-mcp-hub(${serverName}): failed to dispose the previous registration: ${errorMessage(error)}`,
        );
      }
    }
    if (state.disposed || state.stopped) return false;

    let dispose;
    try {
      dispose = getMcpManager().register(serverName, entryFor(index));
    } catch (error) {
      const message = errorMessage(error);
      state.registration = null;
      state.activeIndex = -1;
      if (REGISTER_COLLISION_RE.test(message)) {
        // Коллизия имени не лечится повтором: лог и остановка супервизора этого сервера.
        state.lastError = message;
        log.error(`dsh-mcp-hub(${serverName}): cannot register the MCP server: ${message}`);
        state.stopped = true;
        notify();
        wakeStability();
        return false;
      }
      if (REGISTER_PERMANENT_RE.test(message)) {
        // Постоянная ошибка (менеджер остановлен, отказ валидации entry):
        // повтор не поможет — ошибка в лог и остановка супервизора этого сервера.
        state.lastError = message;
        log.error(`dsh-mcp-hub(${serverName}): cannot register the MCP server: ${message}`);
        state.stopped = true;
        notify();
        wakeStability();
        return false;
      }
      // Временная ошибка register (например, менеджер ещё не готов):
      // не останавливаем супервизор навсегда, повтор через retryDelayMs;
      // предупреждение троттлим, чтобы не спамить.
      const now = Date.now();
      if (now - state.lastRegisterWarnAt >= registerWarnInterval) {
        state.lastRegisterWarnAt = now;
        log.warn(
          `dsh-mcp-hub(${serverName}): cannot register the MCP server (will retry in ${settings.retryDelayMs}ms): ${message}`,
        );
      }
      return false;
    }

    // Новая регистрация = новое поколение: сбрасываем failed-флаги и лимит restart,
    // чтобы после failover не перезапускать свежий здоровый инстанс.
    state.generation += 1;
    state.registration = { dispose, url };
    state.activeIndex = index;
    state.failures = 0;
    state.statusFailed = false;
    state.statusReason = undefined;
    state.failedGeneration = null;
    state.forceCheck = false;
    state.lastRestartAt = 0;
    state.restartCount = 0;
    state.permanentFailureLogged = false;
    state.restartLimitLogged = false;
    state.lastError = null;
    applyManual();
    const shownUrl = upstreams[index].type === 'ssh' ? url : safeOrigin(url);
    log.info(`dsh-mcp-hub(${serverName}): active upstream "${labelOf(index)}" -> ${shownUrl}`);
    await killInactiveTunnels(index);
    return true;
  }

  async function findAndSwitch(fromIndex) {
    const count = upstreams.length;
    const order = [];
    if (fromIndex < 0) {
      for (let i = 0; i < count; i += 1) order.push(i);
    } else {
      for (let i = fromIndex + 1; i < count; i += 1) order.push(i);
      for (let i = 0; i < fromIndex; i += 1) order.push(i);
    }
    for (const index of order) {
      if (state.disposed || state.stopped) return false;
      const ok = await switchTo(index);
      if (state.stopped) return false;
      if (ok) return true;
    }
    return false;
  }

  async function checkPreferred() {
    const active = state.activeIndex;
    for (let i = 0; i < active; i += 1) {
      if (state.disposed || state.stopped) return false;
      const ok = await switchTo(i);
      if (state.stopped) return false;
      if (ok) return true;
    }
    return false;
  }

  async function run() {
    let nextHealthAt = 0;
    let nextPreferredAt = Date.now() + settings.preferredRecheckMs;
    try {
      while (!state.disposed && !state.stopped) {
        // 0. Ручной выбор из панели DSH Go: переключиться на выбранный апстрим.
        if (state.desiredIndex !== null) {
          const desired = state.desiredIndex;
          const epoch = state.manualEpoch;
          state.desiredIndex = null;
          const switched = await switchTo(desired, { manual: true, epoch });
          if (state.disposed || state.stopped) break;
          if (switched) {
            nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
            nextPreferredAt = Date.now() + settings.preferredRecheckMs;
          } else if (epoch === state.manualEpoch) {
            // Ручной switch не удался, и «Авто» за это время не нажимали.
            state.manualIndex = null;
            log.warn(
              `dsh-mcp-hub(${serverName}): manual switch to upstream #${desired} failed; manual mode cleared`,
            );
          }
          continue;
        }

        // 1. Активного апстрима нет — ищем любой доступный по приоритету.
        if (state.activeIndex < 0) {
          const found = await findAndSwitch(-1);
          if (state.disposed || state.stopped) break;
          if (!found) {
            await sleep(settings.retryDelayMs);
            continue;
          }
          nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
          nextPreferredAt = Date.now() + settings.preferredRecheckMs;
          continue;
        }

        // 2. Пора проверить активный апстрим (или разбудили событием).
        if (state.forceCheck || Date.now() >= nextHealthAt) {
          state.forceCheck = false;
          const healthy = await probeUpstream(state.activeIndex);
          if (state.disposed || state.stopped) break;

          let upstreamUnhealthy = !healthy;
          // failed текущего поколения регистрации: failed старого поколения игнорируем.
          const statusFailed = state.statusFailed && state.failedGeneration === state.generation;

          if (healthy && statusFailed) {
            const reason = state.statusReason;
            if (!RESTARTABLE_FAILURE_REASONS.has(reason)) {
              // 'load' / 'cleanup' / 'unclosed-generation' и неизвестная причина:
              // restart(name) менеджер отвергнет, поэтому сразу считаем апстрим нездоровым.
              if (!state.permanentFailureLogged) {
                state.permanentFailureLogged = true;
                log.warn(
                  `dsh-mcp-hub(${serverName}): MCP server is in a non-recoverable failed state (reason=${reason ?? 'unknown'}); restart is skipped and the upstream is treated as unhealthy`,
                );
              }
              upstreamUnhealthy = true;
            } else if (state.restartCount >= MAX_RESTARTS_PER_GENERATION) {
              if (!state.restartLimitLogged) {
                state.restartLimitLogged = true;
                log.warn(
                  `dsh-mcp-hub(${serverName}): restart limit (${MAX_RESTARTS_PER_GENERATION} per registration) reached; the upstream is treated as unhealthy`,
                );
              }
              upstreamUnhealthy = true;
            } else {
              const time = Date.now();
              const waitForRestart = state.lastRestartAt + restartCooldownMs - time;
              if (waitForRestart > 0) {
                await sleep(waitForRestart);
                if (state.disposed || state.stopped) break;
                continue;
              }
              const generation = state.generation;
              const failedEpoch = state.failedEpoch;
              state.lastRestartAt = time;
              state.restartCount += 1;
              try {
                await getMcpManager().restart(serverName);
                // Сбрасываем failed, только если не появился новый failed и регистрация
                // не сменилась, пока шёл await restart.
                if (
                  state.generation === generation
                  && state.failedGeneration === generation
                  && state.failedEpoch === failedEpoch
                ) {
                  state.statusFailed = false;
                  state.statusReason = undefined;
                  state.failedGeneration = null;
                  state.permanentFailureLogged = false;
                  state.restartLimitLogged = false;
                  log.info(
                    `dsh-mcp-hub(${serverName}): restarted the MCP server after a failed connection (attempt ${state.restartCount}/${MAX_RESTARTS_PER_GENERATION})`,
                  );
                } else if (
                  state.statusFailed
                  && state.generation === generation
                  && state.failedGeneration === generation
                ) {
                  // Во время await restart пришёл новый failed — не затираем его.
                  log.warn(
                    `dsh-mcp-hub(${serverName}): restart finished, but a new failed status arrived during the restart; keeping the failure`,
                  );
                } else {
                  // failed уже закрыт (connected) или регистрация сменилась — затирать нечего.
                  log.info(
                    `dsh-mcp-hub(${serverName}): restart finished; the failure was already resolved or the registration changed`,
                  );
                }
              } catch (error) {
                const message = errorMessage(error);
                if (/ctx\.mcpManager is not available/.test(message)) {
                  // Временная недоступность сервиса: не тратим restart-бюджет и не спамим.
                  state.restartCount = Math.max(0, state.restartCount - 1);
                  state.lastRestartAt = 0;
                  const now = Date.now();
                  if (now - state.lastRegisterWarnAt >= registerWarnInterval) {
                    state.lastRegisterWarnAt = now;
                    log.warn(`dsh-mcp-hub(${serverName}): cannot restart the MCP server: ${message}`);
                  }
                } else {
                  log.warn(
                    `dsh-mcp-hub(${serverName}): restart failed: ${message}`,
                  );
                }
              }
              if (state.statusFailed && state.failedGeneration === state.generation) {
                upstreamUnhealthy = true;
              }
            }
          }

          if (!upstreamUnhealthy) {
            state.failures = 0;
            nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
            continue;
          }

          // Апстрим нездоров: неудача идёт в счётчик, после порога — failover.
          state.failures += 1;
          if (state.failures >= settings.failuresBeforeSwitch) {
            const previous = state.activeIndex;
            // Автоматический failover выключает ручной режим.
            state.manualIndex = null;
            const switched = await findAndSwitch(previous);
            if (state.disposed || state.stopped) break;
            state.failures = 0;
            if (switched) {
              nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
              nextPreferredAt = Date.now() + settings.preferredRecheckMs;
            } else {
              if (upstreams[previous]?.type === 'ssh') {
                try {
                  await killTunnel(previous);
                } catch {
                  // ignore
                }
              }
              const now = Date.now();
              if (now - state.lastNoHealthyLogAt >= noHealthyLogInterval) {
                state.lastNoHealthyLogAt = now;
                log.warn(
                  `dsh-mcp-hub(${serverName}): no healthy upstream; retrying in ${settings.retryDelayMs}ms`,
                );
              }
              await sleep(settings.retryDelayMs);
              nextHealthAt = 0;
            }
          } else {
            nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
          }
          continue;
        }

        // 3. Активный здоров; раз в preferredRecheckMs проверяем более приоритетные
        //    (в ручном режиме автовозврат выключен до «Авто»).
        if (
          settings.returnToPreferred
          && state.manualIndex === null
          && (state.forcePreferred || Date.now() >= nextPreferredAt)
        ) {
          state.forcePreferred = false;
          const switched = await checkPreferred();
          if (state.disposed || state.stopped) break;
          nextPreferredAt = Date.now() + settings.preferredRecheckMs;
          if (switched) {
            nextHealthAt = Date.now() + settings.healthCheckIntervalMs;
          }
          continue;
        }

        // 4. Спим до следующей проверки; событие/остановка разбудят раньше.
        const time = Date.now();
        let wakeAt = Math.max(nextHealthAt, time);
        if (settings.returnToPreferred && state.manualIndex === null) {
          wakeAt = Math.min(wakeAt, Math.max(nextPreferredAt, time));
        }
        const wait = wakeAt - time;
        if (wait <= 0) continue;
        await sleep(wait);
      }
    } catch (error) {
      state.lastError = errorMessage(error);
      log.error(`dsh-mcp-hub(${serverName}): supervisor crashed: ${errorMessage(error)}`);
    } finally {
      // Любой выход из цикла (dispose, stopped, аварийный catch) не должен
      // оставлять ssh-сирот без супервизора.
      state.stopped = true;
      wakeStability();
      await stopAllTunnels();
    }
  }

  function start() {
    if (!state.loopPromise) state.loopPromise = run();
  }

  async function dispose() {
    if (state.disposePromise) return state.disposePromise;
    state.disposePromise = (async () => {
      state.disposed = true;
      notify();
      wakeStability();
      try {
        await state.loopPromise;
      } catch {
        // run() ловит свои ошибки сам
      }
      if (state.registration) {
        const registration = state.registration;
        state.registration = null;
        try {
          await registration.dispose();
        } catch (error) {
          log.warn(
            `dsh-mcp-hub(${serverName}): registration dispose failed: ${errorMessage(error)}`,
          );
        }
      }
      await stopAllTunnels();
    })();
    return state.disposePromise;
  }

  /** Деталь апстрима для панели: без секретов (headers/токены/URL userinfo не попадают). */
  function upstreamDetail(upstream) {
    // direct: только scheme//host — pathname (там тоже бывают токены), query и userinfo скрыты.
    if (upstream.type === 'direct') return safeOrigin(upstream.url);
    const ssh = upstream.ssh ?? {};
    const user = typeof ssh.user === 'string' && ssh.user.length > 0 ? `${ssh.user}@` : '';
    const port = typeof ssh.port === 'number' ? `:${ssh.port}` : '';
    return `${user}${ssh.host}${port} → ${upstream.remoteHost}:${upstream.remotePort}`;
  }

  /** Снимок состояния сервера для панели DSH Go (секретов не содержит). */
  function snapshot() {
    return {
      name: serverName,
      activeIndex: state.activeIndex,
      manual: state.manualIndex !== null,
      stopped: state.stopped,
      disposed: state.disposed,
      running: !state.stopped && !state.disposed,
      lastError: state.lastError ?? null,
      upstreams: upstreams.map((upstream, index) => ({
        index,
        name: upstream.name,
        type: upstream.type,
        active: index === state.activeIndex,
        detail: upstreamDetail(upstream),
      })),
    };
  }

  /** Немедленная проверка здоровья активного апстрима (кнопка «Проверить»). */
  function requestCheck() {
    if (state.disposed || state.stopped) return false;
    state.forceCheck = true;
    notify();
    return true;
  }

  /** Ручной выбор апстрима из панели; обрабатывается супервизором в начале цикла. */
  function requestSwitch(index) {
    if (state.disposed || state.stopped) return false;
    if (!Number.isInteger(index) || index < 0 || index >= upstreams.length) return false;
    // manualIndex выставляется только после успешного switch (в switchTo, если
    // эпоха не изменилась); до этого панель показывает «резерв», а не «выбран вручную».
    state.manualEpoch += 1;
    state.desiredIndex = index;
    state.forcePreferred = false;
    state.forceCheck = true;
    notify();
    return true;
  }

  /**
   * Вернуть автовыбор: снять ручной режим (эпоха инкрементится, чтобы «Авто»
   * во время медленного ручного switch отменило его) и, если returnToPreferred
   * включён, сразу проверить приоритетные апстримы.
   */
  function clearManual() {
    state.manualEpoch += 1;
    state.manualIndex = null;
    state.desiredIndex = null;
    state.forcePreferred = settings.returnToPreferred;
    state.forceCheck = true;
    notify();
    return !state.disposed && !state.stopped;
  }

  function onStatusFailed(status) {
    if (state.disposed || state.stopped) return;
    const reason = typeof status?.reason === 'string' ? status.reason : undefined;
    state.statusFailed = true;
    state.statusReason = reason;
    state.failedGeneration = state.generation;
    state.failedEpoch += 1;
    state.forceCheck = true;
    notify();
  }

  /** Свежее подключение (connected) закрывает эпизод failed для текущего поколения. */
  function onStatusConnected() {
    if (state.disposed || state.stopped) return;
    if (!state.statusFailed && state.statusReason === undefined) return;
    state.statusFailed = false;
    state.statusReason = undefined;
    state.failedGeneration = null;
    state.permanentFailureLogged = false;
    state.restartLimitLogged = false;
    notify();
  }

  return {
    start,
    dispose,
    onStatusFailed,
    onStatusConnected,
    snapshot,
    requestCheck,
    requestSwitch,
    clearManual,
  };
}

// -------- apply --------

function applyPlugin(ctx, config) {
  const log = createLogger(ctx);
  const runtimes = new Map();
  /** Сводка для панели: сколько серверов задано в конфиге и сколько пропущено/не запустилось. */
  const info = { configured: 0, invalid: 0 };
  let disposed = false;
  let emptyLogged = false;
  let offStatus = null;
  let offVolatile = null;
  let offService = null;
  let offSettingsPage = null;
  let reconcileRunning = false;
  let reconcileAgain = false;
  let reconcilePromise = Promise.resolve();
  /** Собственный сервис ctx.mcpManager (если в Host нет другого менеджера). */
  let ownedManager = null;
  /** Создание своего менеджера уже падало — не повторяем бесконечно. */
  let managerCreationFailed = false;
  /** Запрошен сброс рантаймов (смена сервиса mcpManager); выполняется в reconcileOnce. */
  let pendingRuntimeReset = null;

  const isCordisLike = () => Boolean(
    ctx
    && typeof ctx.provide === 'function'
    && typeof ctx.plugin === 'function'
    && ctx.reflect
    && typeof ctx.effect === 'function',
  );

  /**
   * Создать собственный сервис McpManager, если контекст это позволяет.
   * @param when причина/момент попытки (для лога)
   */
  const tryCreateOwnedManager = (when) => {
    if (ownedManager) return ownedManager;
    if (!isCordisLike()) return null;
    try {
      ownedManager = new McpManager(ctx);
      managerCreationFailed = false;
      return ownedManager;
    } catch (error) {
      managerCreationFailed = true;
      log.error(
        `dsh-mcp-hub: cannot create the built-in MCP manager (${when}): ${errorMessage(error)}; disable the old mcp-manager or restart the engine`,
      );
      return null;
    }
  };

  /**
   * Найти существующий ctx.mcpManager или (в реальном Cordis) создать собственный
   * сервис McpManager. В stub-контекстах без Cordis и без mcpManager менеджер не
   * создаётся — плагин не падает.
   */
  const resolveMcpManager = () => {
    let existing;
    try {
      // non-strict get: старый mcp-manager может быть уже зарегистрирован, но ещё
      // не активен (LOADING) — тогда его сервис уже занят, свой создавать нельзя.
      existing = typeof ctx.get === 'function' ? ctx.get('mcpManager', false) : undefined;
    } catch {
      existing = undefined;
    }
    if (existing === undefined) {
      try {
        existing = ctx.mcpManager;
      } catch {
        existing = undefined;
      }
    }
    if (existing !== undefined) return existing;
    if (!isCordisLike()) {
      log.info('dsh-mcp-hub: mcpManager is not provided and the context is not a Cordis host; built-in MCP manager not started');
      return undefined;
    }
    return tryCreateOwnedManager('at apply') ?? undefined;
  };
  resolveMcpManager();

  /** Запросить пересоздание рантаймов (смена сервиса mcpManager) — сделает reconcileOnce. */
  const requestRuntimeReset = (reason) => {
    if (disposed) return;
    if (pendingRuntimeReset === null) pendingRuntimeReset = reason;
    void reconcile();
  };

  /**
   * Реакция на появление/исчезновение сервиса mcpManager (Cordis internal/service):
   * чужой менеджер отключён → создаём свой (если можем); сервис появился/активировался →
   * рантаймы пересоздаются, чтобы регистрации шли через актуальный менеджер.
   */
  const onInternalService = (serviceName, value) => {
    if (disposed || serviceName !== 'mcpManager') return;
    if (value === undefined) {
      if (ownedManager || managerCreationFailed) return;
      if (!isCordisLike()) return;
      const created = tryCreateOwnedManager('after mcpManager disappeared');
      if (created) {
        log.info('dsh-mcp-hub: built-in MCP manager created after mcpManager disappeared');
        requestRuntimeReset('built-in mcpManager created');
      }
      return;
    }
    requestRuntimeReset(
      value === ownedManager ? 'built-in mcpManager became active' : 'external mcpManager became available',
    );
  };

  const readRoot = () => {
    const raw = readValue(config);
    return isPlainObject(raw) ? raw : {};
  };
  const readServers = () => readValue(readRoot().servers);

  /** Один проход сверки: валидирует актуальный volatile-конфиг и приводит рантаймы в соответствие. */
  async function reconcileOnce() {
    if (disposed) return;
    if (pendingRuntimeReset !== null) {
      const reason = pendingRuntimeReset;
      pendingRuntimeReset = null;
      log.info(`dsh-mcp-hub: mcpManager changed (${reason}); recreating runtimes`);
      for (const [name, runtime] of [...runtimes.entries()]) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await runtime.dispose();
        } catch (error) {
          log.warn(`dsh-mcp-hub(${name}): runtime dispose failed during mcpManager change: ${errorMessage(error)}`);
        }
      }
      runtimes.clear();
      if (disposed) return;
    }
    const root = readRoot();
    const serversRaw = readValue(root.servers);
    const invalidRoot = serversRaw !== undefined && !isPlainObject(serversRaw);
    const entries = invalidRoot ? [] : Object.entries(serversRaw ?? {});
    const usedLocalPorts = new Map();
    const next = new Map();
    let invalid = 0;
    if (invalidRoot) {
      invalid += 1;
      log.error('dsh-mcp-hub: "servers" must be an object; no servers started');
    }
    for (const [serverName, serverRaw] of entries) {
      let validated;
      try {
        validated = validateServer(serverName, serverRaw, root, log, usedLocalPorts);
      } catch (error) {
        invalid += 1;
        log.error(`dsh-mcp-hub(${serverName}): invalid config: ${errorMessage(error)}`);
        continue;
      }
      if (!validated) {
        invalid += 1;
        continue;
      }
      for (const upstream of validated.upstreams) {
        if (
          upstream.type === 'ssh'
          && typeof upstream.localPort === 'number'
          && upstream.localPort > 0
        ) {
          usedLocalPorts.set(upstream.localPort, serverName);
        }
      }
      let signature;
      try {
        signature = JSON.stringify(serverRaw);
      } catch {
        signature = `invalid-json-${serverName}`;
      }
      next.set(serverName, { signature, validated });
    }
    info.configured = entries.length;
    info.invalid = invalid;
    if (entries.length === 0 && !invalidRoot) {
      if (!emptyLogged) {
        emptyLogged = true;
        log.info('dsh-mcp-hub: no servers configured');
      }
    } else {
      emptyLogged = false;
    }

    // 1) Остановить рантаймы удалённых/изменённых серверов.
    for (const [serverName, runtime] of [...runtimes.entries()]) {
      const entry = next.get(serverName);
      if (entry && entry.signature === runtime.signature) {
        // Остановленный (collision/валидация/crash) рантайм с той же сигнатурой
        // пересоздаём: reconcile даёт ему шанс ожить (например, после «Проверить»
        // или сохранения другого сервера).
        let stopped = false;
        try {
          const snap = typeof runtime.snapshot === 'function' ? runtime.snapshot() : null;
          stopped = Boolean(snap && (snap.stopped === true || snap.disposed === true));
        } catch {
          stopped = false;
        }
        if (!stopped) continue;
      }
      runtimes.delete(serverName);
      try {
        await runtime.dispose();
      } catch (error) {
        log.warn(`dsh-mcp-hub(${serverName}): runtime dispose failed: ${errorMessage(error)}`);
      }
    }
    // 2) Запустить новые/изменённые серверы.
    for (const [serverName, entry] of next) {
      if (disposed) break;
      if (runtimes.has(serverName)) continue;
      let runtime = null;
      try {
        runtime = createRuntime({
          ctx,
          serverName,
          settings: entry.validated.settings,
          mcp: entry.validated.mcp,
          upstreams: entry.validated.upstreams,
          log,
        });
        runtime.signature = entry.signature;
        runtimes.set(serverName, runtime);
        runtime.start();
      } catch (error) {
        if (runtime && runtimes.get(serverName) === runtime) runtimes.delete(serverName);
        info.invalid += 1;
        log.error(
          `dsh-mcp-hub(${serverName}): failed to start supervisor: ${errorMessage(error)}`,
        );
      }
    }
  }

  /**
   * Пересобрать рантаймы под актуальный volatile-конфиг. Вызовы сериализуются;
   * первый проход выполняется синхронно до первого await (валидация/логи/создание
   * новых рантаймов), поэтому apply сохраняет синхронный эффект при пустом старте.
   */
  function reconcile() {
    if (disposed) return Promise.resolve();
    if (reconcileRunning) {
      reconcileAgain = true;
      return reconcilePromise;
    }
    reconcileRunning = true;
    reconcilePromise = (async () => {
      try {
        do {
          reconcileAgain = false;
          await reconcileOnce();
        } while (reconcileAgain && !disposed);
      } catch (error) {
        log.warn(`dsh-mcp-hub: reconcile failed: ${errorMessage(error)}`);
      } finally {
        reconcileRunning = false;
      }
    })();
    return reconcilePromise;
  }

  /** API редактора для панели DSH Go: чтение servers и запись через settings.mutate. */
  const settingsNamespace = () => {
    // В живом Host id строки профиля — это entry id (совпадает с cordis.patch.yml);
    // в тестовых/упрощённых контекстах без fiber используем дефолтный id строки.
    if (ctx && ctx.fiber) {
      const id = ctx.fiber.entry?.options?.id;
      if (typeof id === 'string' && id.length > 0) return id;
      return null;
    }
    return SETTINGS_NS;
  };
  const editor = {
    getServers: () => {
      const servers = readServers();
      if (!isPlainObject(servers)) return {};
      try {
        return JSON.parse(JSON.stringify(servers));
      } catch {
        return {};
      }
    },
    saveOps: async (ops) => {
      const namespace = settingsNamespace();
      if (namespace === null) return { ok: false, error: 'unavailable' };
      let settings;
      try {
        settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
      } catch {
        settings = undefined;
      }
      if (!settings || typeof settings.mutate !== 'function') return { ok: false, error: 'unavailable' };
      try {
        await settings.mutate(namespace, ops);
      } catch (error) {
        const message = errorMessage(error);
        if (/No configurable plugin entry|has no volatile fields/i.test(message)) {
          log.warn(`dsh-mcp-hub: settings unavailable: ${message}`);
          return { ok: false, error: 'unavailable' };
        }
        log.warn(`dsh-mcp-hub: settings update failed: ${message}`);
        return { ok: false, error: message };
      }
      // Не ждём reconcile внутри invoke (у bridge лимит 3 с): рантаймы обновит
      // подписчик loader/volatile-update; страховочный проход — в следующем тике.
      try {
        if (!reconcileRunning) {
          const timer = setTimeout(() => {
            void reconcile();
          }, 0);
          if (typeof timer?.unref === 'function') timer.unref();
        }
      } catch {
        // ignore
      }
      return { ok: true };
    },
  };

  /** Веб-сервис mcpHub (snapshot/config/action) — только на Cordis-подобном ctx. */
  let hubService = null;
  const resolveHubService = () => {
    if (hubService) return hubService;
    if (!isCordisLike()) return null;
    try {
      hubService = new McpHub(ctx, {
        getRuntimes: () => runtimes,
        getInfo: () => info,
        editor,
        log,
      });
      return hubService;
    } catch (error) {
      log.error(`dsh-mcp-hub: cannot create the mcpHub Remote service: ${errorMessage(error)}`);
      return null;
    }
  };
  resolveHubService();

  const setupRuntime = () => {
    ctx.effect(() => {
    // Событие mcp-manager/status: failed у нашего сервера → перепроверить здоровье
    // и перезапустить регистрацию. Обработчик не должен падать.
    try {
      offStatus = ctx.on('mcp-manager/status', (serverName, status) => {
        try {
          const runtime = runtimes.get(serverName);
          if (!runtime) return;
          if (status?.state === 'failed') runtime.onStatusFailed(status);
          else if (status?.state === 'connected') runtime.onStatusConnected();
        } catch {
          // ignore
        }
      });
    } catch (error) {
      log.warn(`dsh-mcp-hub: cannot listen to mcp-manager/status: ${errorMessage(error)}`);
    }
    // Volatile-обновление конфига (settings.mutate из панели/настроек) → сверка рантаймов.
    try {
      offVolatile = ctx.on('loader/volatile-update', () => {
        void reconcile();
      });
    } catch (error) {
      log.warn(`dsh-mcp-hub: cannot listen to loader/volatile-update: ${errorMessage(error)}`);
    }
    // Смена сервиса mcpManager (чужой отключён / наш активировался) → пересоздать рантаймы.
    try {
      offService = ctx.on('internal/service', (serviceName, value) => {
        try {
          onInternalService(serviceName, value);
        } catch (error) {
          log.warn(`dsh-mcp-hub: mcpManager service listener failed: ${errorMessage(error)}`);
        }
      });
    } catch (error) {
      log.warn(`dsh-mcp-hub: cannot listen to internal/service: ${errorMessage(error)}`);
    }
    // Не генерировать авто-страницу настроек для servers (её заменяет панель DSH Go).
    const configureSettingsPage = (settings) => {
      try {
        if (settings && typeof settings.configure === 'function' && ctx.fiber) {
          const off = settings.configure({ auto: false }, ctx.fiber);
          if (typeof off === 'function') offSettingsPage = off;
        }
      } catch (error) {
        log.warn(`dsh-mcp-hub: cannot configure the settings page policy: ${errorMessage(error)}`);
      }
    };
    try {
      const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
      if (settings && typeof settings.configure === 'function') {
        configureSettingsPage(settings);
      } else if (typeof ctx.inject === 'function') {
        // Плагин больше не зависит от mcpManager через inject, поэтому settings
        // может появиться позже — настраиваем политику, когда сервис доступен.
        ctx.inject(['settings'], (child) => {
          configureSettingsPage(child?.settings ?? (typeof child?.get === 'function' ? child.get('settings') : undefined));
        });
      }
    } catch (error) {
      log.warn(`dsh-mcp-hub: cannot configure the settings page policy: ${errorMessage(error)}`);
    }

    // Нативная панель DSH Go (если сервис dshGo есть): регистрируем до любых
    // проверок конфига, чтобы панель была видна всегда (пустой servers, servers:null).
    registerMcpHubPanel(ctx, {
      getRuntimes: () => runtimes,
      getInfo: () => ({ configured: info.configured, invalid: info.invalid }),
      editor,
      log,
    });

    void reconcile();

    return async () => {
      disposed = true;
      try {
        if (typeof offStatus === 'function') offStatus();
      } catch {
        // ignore
      }
      try {
        if (typeof offVolatile === 'function') offVolatile();
      } catch {
        // ignore
      }
      try {
        if (typeof offService === 'function') offService();
      } catch {
        // ignore
      }
      try {
        if (typeof offSettingsPage === 'function') offSettingsPage();
      } catch {
        // ignore
      }
      try {
        await reconcilePromise;
      } catch {
        // ignore
      }
      for (const runtime of [...runtimes.values()]) {
        try {
          await runtime.dispose();
        } catch {
          // ignore
        }
      }
      runtimes.clear();
      if (hubService) {
        const hub = hubService;
        hubService = null;
        try {
          await hub.dispose();
        } catch {
          // ignore
        }
      }
      if (ownedManager) {
        const manager = ownedManager;
        ownedManager = null;
        try {
          await manager.dispose();
        } catch (error) {
          log.warn(`dsh-mcp-hub: MCP manager dispose failed: ${errorMessage(error)}`);
        }
      }
    };
    }, 'dsh-mcp-hub.runtime');
  };

  try {
    setupRuntime();
  } catch (error) {
    if (hubService) {
      const hub = hubService;
      hubService = null;
      try {
        hub.dispose();
      } catch {
        // ignore
      }
    }
    // Настройка упала после создания своего менеджера — гасим его, чтобы не
    // оставить висящий сервис mcpManager без рантаймов.
    if (ownedManager) {
      const manager = ownedManager;
      ownedManager = null;
      try {
        void manager.dispose();
      } catch {
        // ignore
      }
    }
    throw error;
  }
}

/**
 * Точка входа Host-плагина. Никогда не бросает: ошибки конфигурации и запуска
 * логируются, а остальные серверы продолжают работать.
 */
export function apply(ctx, config) {
  try {
    applyPlugin(ctx, config);
  } catch (error) {
    try {
      createLogger(ctx).error(`dsh-mcp-hub: apply failed: ${errorMessage(error)}`);
    } catch {
      // ignore
    }
  }
}

// -------- экспорт для unit-тестов --------

export const _internals = {
  buildSshArgs,
  expandHome,
  resolveUrlPath,
  createRuntime,
  readValue,
};
