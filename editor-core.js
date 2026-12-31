/**
 * Общие чистые функции редактора серверов MCP-хаба: разбор адресов апстримов и
 * строк заголовков, автоопределение типа по адресу, слияние полей при правке
 * апстрима и генерация имён. Используются панелью DSH Go (panel.js) и веб-секцией
 * (hub-remote.js), не зависят от Cordis/React и не содержат секретов.
 */

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const FORBIDDEN_SERVER_NAMES = new Set(['__proto__', 'prototype', 'constructor']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Разобрать адрес апстрима.
 * direct: http(s) URL.
 * ssh: `[user@]sshHost[:port] remoteHost:remotePort` (два токена через пробел;
 * IPv6 не поддерживается; host/user не могут начинаться с '-').
 * @returns {{ ok: true, type: 'direct', url: string } | { ok: true, type: 'ssh', ssh: object, remoteHost: string, remotePort: number } | { ok: false, error: string }}
 */
export function parseUpstreamAddress(type, raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text.length === 0) return { ok: false, error: 'empty' };
  if (type === 'direct') {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return { ok: false, error: 'invalid-url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'invalid-url' };
    }
    return { ok: true, type: 'direct', url: text };
  }
  if (type === 'ssh') {
    const tokens = text.split(/\s+/);
    if (tokens.length !== 2) return { ok: false, error: 'ssh-format' };
    const [sshToken, remoteToken] = tokens;

    const remoteColon = remoteToken.lastIndexOf(':');
    if (remoteColon <= 0 || remoteColon === remoteToken.length - 1) {
      return { ok: false, error: 'remote' };
    }
    const remoteHost = remoteToken.slice(0, remoteColon);
    const remotePortText = remoteToken.slice(remoteColon + 1);
    if (!HOST_RE.test(remoteHost) || !/^\d+$/.test(remotePortText)) {
      return { ok: false, error: 'remote' };
    }
    const remotePort = Number(remotePortText);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      return { ok: false, error: 'remote-port' };
    }

    let user;
    let hostPort = sshToken;
    const at = sshToken.indexOf('@');
    if (at >= 0) {
      user = sshToken.slice(0, at);
      hostPort = sshToken.slice(at + 1);
      if (!USER_RE.test(user)) return { ok: false, error: 'user' };
    }
    let sshHost = hostPort;
    let sshPort;
    const colon = hostPort.lastIndexOf(':');
    if (colon >= 0) {
      sshHost = hostPort.slice(0, colon);
      const portText = hostPort.slice(colon + 1);
      if (!/^\d+$/.test(portText)) return { ok: false, error: 'port' };
      sshPort = Number(portText);
      if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
        return { ok: false, error: 'port' };
      }
    }
    if (!HOST_RE.test(sshHost)) return { ok: false, error: 'host' };

    const ssh = { host: sshHost };
    if (user !== undefined) ssh.user = user;
    if (sshPort !== undefined) ssh.port = sshPort;
    return { ok: true, type: 'ssh', ssh, remoteHost, remotePort };
  }
  return { ok: false, error: 'type' };
}

/**
 * Разобрать строку заголовка `Name: Value` (по первому ':').
 * Пустое значение после trim → unset: true (удалить заголовок).
 */
export function parseHeaderLine(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const index = text.indexOf(':');
  if (index <= 0) return { ok: false, error: 'format' };
  const name = text.slice(0, index).trim();
  const value = text.slice(index + 1).trim();
  if (!HEADER_NAME_RE.test(name)) return { ok: false, error: 'name' };
  if (/[\r\n]/.test(value)) return { ok: false, error: 'value' };
  return { ok: true, name, value, unset: value.length === 0 };
}

function sanitizeSegment(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return text.length > 0 ? text.slice(0, 40) : '';
}

export function upstreamBaseName(parsed) {
  if (parsed.type === 'direct') {
    let host = '';
    try {
      host = new URL(parsed.url).hostname;
    } catch {
      host = '';
    }
    return `direct-${sanitizeSegment(host) || 'url'}`;
  }
  return `ssh-${sanitizeSegment(parsed.ssh.host) || 'host'}`;
}

export function uniqueUpstreamName(existingNames, base) {
  const used = new Set(existingNames);
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function upstreamFromParsed(parsed, name) {
  if (parsed.type === 'direct') {
    return { name, type: 'direct', url: parsed.url };
  }
  const ssh = { host: parsed.ssh.host };
  if (parsed.ssh.user !== undefined) ssh.user = parsed.ssh.user;
  if (parsed.ssh.port !== undefined) ssh.port = parsed.ssh.port;
  return { name, type: 'ssh', ssh, remoteHost: parsed.remoteHost, remotePort: parsed.remotePort };
}

/** Тип апстрима по адресу: http(s):// → direct, иначе ssh (адрес проверит parseUpstreamAddress). */
export function detectAddressType(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return /^https?:\/\//i.test(text) ? 'direct' : 'ssh';
}

/**
 * Правка апстрима: сохраняем ВСЕ поля старого апстрима (имя, identityFile, options,
 * extraArgs, localPort, headers, path и т.п.), перезаписывая только то, что пришло из
 * адреса. Имя при правке не генерируется заново (fallback — только если его не было).
 *  - ssh→ssh: ssh.host/user/port и remoteHost/remotePort — из адреса, остальное из old;
 *  - direct→direct: url из адреса, name/headers из old;
 *  - ssh→direct: name/headers из old (path/localPort/ssh-поля не переносятся);
 *  - direct→ssh: name/headers из old, path — только если был у старого.
 */
export function replaceUpstream(oldUpstream, parsed, fallbackName) {
  const old = isPlainObject(oldUpstream) ? oldUpstream : null;
  const name = old && typeof old.name === 'string' && old.name.length > 0 ? old.name : fallbackName;
  if (parsed.type === 'direct') {
    if (old && old.type === 'direct') {
      return { ...old, name, type: 'direct', url: parsed.url };
    }
    const next = { name, type: 'direct', url: parsed.url };
    if (old && old.headers !== undefined) next.headers = old.headers;
    return next;
  }
  if (old && old.type === 'ssh') {
    const next = { ...old, name, type: 'ssh' };
    const ssh = { ...(isPlainObject(old.ssh) ? old.ssh : {}) };
    ssh.host = parsed.ssh.host;
    if (parsed.ssh.user !== undefined) ssh.user = parsed.ssh.user;
    else delete ssh.user;
    if (parsed.ssh.port !== undefined) ssh.port = parsed.ssh.port;
    else delete ssh.port;
    next.ssh = ssh;
    next.remoteHost = parsed.remoteHost;
    next.remotePort = parsed.remotePort;
    return next;
  }
  const next = {
    name,
    type: 'ssh',
    ssh: { ...parsed.ssh },
    remoteHost: parsed.remoteHost,
    remotePort: parsed.remotePort,
  };
  if (old && old.headers !== undefined) next.headers = old.headers;
  if (old && old.path !== undefined) next.path = old.path;
  return next;
}
