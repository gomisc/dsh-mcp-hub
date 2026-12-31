import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply, _internals, Config } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeSsh = path.join(here, 'fake-ssh.mjs');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(interval);
  }
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { agent: false }, (response) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        data += chunk;
      });
      response.on('end', () => {
        resolve(data);
      });
    });
    request.on('error', reject);
    request.setTimeout(4000, () => {
      request.destroy(new Error(`fetch timeout for ${url}`));
    });
  });
}

async function startHttpServer(body = 'ok') {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(body);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** Listen on loopback and never answer: an HTTP probe against it times out. */
async function startBlackhole() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    // accept and stay silent
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** Minimal HTTP responder that can be switched into a silent blackhole. */
async function startToggleServer(body) {
  let mode = 'ok';
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    let responded = false;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (mode === 'ok' && !responded && buffer.includes('\r\n\r\n')) {
        responded = true;
        const payload = Buffer.from(body, 'utf8');
        socket.write(
          `HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`,
        );
        socket.end(payload);
      }
      // in blackhole mode: never respond
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    blackhole() {
      mode = 'blackhole';
      for (const socket of sockets) socket.destroy();
    },
    ok() {
      mode = 'ok';
    },
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** Occupy a loopback port with a silent TCP listener. */
async function startPortBlocker(port = 0) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const bound = server.address().port;
  return {
    port: bound,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

async function getFreePort() {
  const blocker = await startPortBlocker(0);
  await blocker.close();
  return blocker.port;
}

function readPanelData(def, locale) {
  let value = null;
  const stop = def.data({}, (data) => {
    value = data;
  }, { locale });
  if (typeof stop === 'function') stop();
  return value;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function setAtPath(root, keys, value) {
  if (keys.length === 0) return cloneJson(value);
  const [head, ...rest] = keys;
  const base = root !== null && typeof root === 'object' && !Array.isArray(root) ? { ...root } : {};
  base[head] = setAtPath(base[head], rest, value);
  return base;
}

function unsetAtPath(root, keys) {
  if (keys.length === 0) return undefined;
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return root;
  const [head, ...rest] = keys;
  if (!Object.hasOwn(root, head)) return root;
  const copy = { ...root };
  if (rest.length === 0) {
    delete copy[head];
    return copy;
  }
  copy[head] = unsetAtPath(root[head], rest);
  return copy;
}

function applySettingsOps(servers, ops) {
  let current = cloneJson(servers);
  for (const op of ops) {
    if (!Array.isArray(op.path) || op.path[0] !== 'servers') throw new Error('unexpected settings op path');
    const keys = op.path.slice(1);
    current = op.op === 'set' ? setAtPath(current, keys, op.value) : unsetAtPath(current, keys);
  }
  return current;
}

/** Volatile-подобный конфиг: config.servers — ref с .get(), значение меняется в тесте. */
function createVolatileConfig(servers) {
  let current = cloneJson(servers);
  const ref = { get: () => current };
  return {
    config: { servers: ref },
    get: () => current,
    set: (next) => {
      current = cloneJson(next);
    },
  };
}

/** Стаб settings.mutate: применяет ops к volatile servers и эмитит loader/volatile-update. */
function attachSettingsStub(stub, volatile, { failWith } = {}) {
  const settings = {
    calls: [],
    async mutate(ns, ops) {
      settings.calls.push({ ns, ops: cloneJson(ops) });
      if (failWith) throw new Error(failWith);
      volatile.set(applySettingsOps(volatile.get(), ops));
      stub.emit('loader/volatile-update', [['servers']]);
    },
  };
  stub.ctx.get = (name) => (name === 'settings' ? settings : undefined);
  return settings;
}

function createStubContext({
  reservedNames = [],
  registerFailures = 0,
  registerErrors = {},
  restartDelayMs = 0,
  withDshGo = false,
  collisionCounts = {},
} = {}) {
  const logs = { info: [], warn: [], error: [] };
  const cleanups = [];
  const listeners = new Map();
  const active = [];
  const allRecords = [];
  const history = [];
  const restarts = [];
  const panels = [];
  const registerAttemptsByName = new Map();
  let nextId = 0;
  let registerFailuresLeft = registerFailures;
  const reserved = new Set(reservedNames);
  const errorFor = new Map(Object.entries(registerErrors));
  const collisionLeft = new Map(Object.entries(collisionCounts));

  const ctx = {
    logger: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
    },
    effect(fn, label) {
      const cleanup = fn();
      cleanups.push({ cleanup, label });
      return () => {};
    },
    on(event, fn) {
      let list = listeners.get(event);
      if (!list) {
        list = [];
        listeners.set(event, list);
      }
      list.push(fn);
      return () => {
        const current = listeners.get(event);
        if (!current) return;
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    inject(deps, callback) {
      if (!withDshGo) return () => {};
      const names = Array.isArray(deps) ? deps : Object.keys(deps ?? {});
      if (!names.includes('dshGo')) return () => {};
      callback({
        dshGo: {
          panel(id, def) {
            panels.push({ id, def });
            return () => {};
          },
        },
      });
      return () => {};
    },
    mcpManager: {
      register(name, entry) {
        registerAttemptsByName.set(name, (registerAttemptsByName.get(name) ?? 0) + 1);
        if (errorFor.has(name)) {
          throw new Error(errorFor.get(name));
        }
        const collisions = collisionLeft.get(name) ?? 0;
        if (collisions > 0) {
          collisionLeft.set(name, collisions - 1);
          throw new Error(`mcp-manager: server "${name}" is already configured or registered`);
        }
        if (registerFailuresLeft > 0) {
          registerFailuresLeft -= 1;
          throw new Error('temporary register failure (stub)');
        }
        if (reserved.has(name) || active.some((record) => record.name === name)) {
          throw new Error(`mcp-manager: server "${name}" is already configured or registered`);
        }
        const record = { id: (nextId += 1), name, entry, disposed: false };
        active.push(record);
        allRecords.push(record);
        history.push({ action: 'register', id: record.id, url: entry.url });
        return () => {
          if (record.disposed) return;
          record.disposed = true;
          const index = active.indexOf(record);
          if (index >= 0) active.splice(index, 1);
          history.push({ action: 'dispose', id: record.id, url: record.entry.url });
        };
      },
      async restart(name) {
        restarts.push(name);
        if (restartDelayMs > 0) await sleep(restartDelayMs);
      },
      list() {
        return active.map((record) => ({
          name: record.name,
          configured: true,
          status: { state: 'connected' },
        }));
      },
    },
  };

  return {
    ctx,
    emit(event, ...args) {
      return ctx.emit(event, ...args);
    },
    logs,
    history,
    restarts,
    records: allRecords,
    panels,
    activeRegistrations: () => active,
    registeredUrls: () => active.map((record) => record.entry.url),
    registerAttemptsFor: (name) => registerAttemptsByName.get(name) ?? 0,
    async dispose() {
      for (const { cleanup } of cleanups.splice(0).reverse()) {
        if (typeof cleanup !== 'function') continue;
        try {
          // eslint-disable-next-line no-await-in-loop
          await cleanup();
        } catch {
          // ignore
        }
      }
    },
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-hub-'));
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function checkAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// -------- tests --------

test('direct upstream: registers expected URL, headers and entry fields; dispose unregisters', async () => {
  const server = await startHttpServer('direct-ok');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        demo_direct: {
          probeTimeoutMs: 500,
          healthCheckIntervalMs: 200,
          mcp: {
            path: '/mcp',
            headers: { 'X-Server': 'server-value' },
            toolLoading: 'on-demand',
            reconnect: { enabled: true },
            startupTimeoutMs: 12345,
            toolCallTimeoutMs: 23456,
            closeTimeoutMs: 3456,
          },
          upstreams: [
            {
              type: 'direct',
              url: server.url,
              headers: { 'X-Upstream': 'upstream-value' },
            },
          ],
        },
      },
    });

    await waitFor(() => stub.registeredUrls().length === 1, { label: 'direct registration' });
    const record = stub.activeRegistrations()[0];
    assert.equal(record.name, 'demo_direct');
    assert.equal(record.entry.transport, 'streamable-http');
    assert.equal(record.entry.url, server.url);
    assert.deepEqual(record.entry.headers, {
      'X-Server': 'server-value',
      'X-Upstream': 'upstream-value',
    });
    assert.equal(record.entry.toolLoading, 'on-demand');
    assert.deepEqual(record.entry.reconnect, { enabled: true });
    assert.equal(record.entry.startupTimeoutMs, 12345);
    assert.equal(record.entry.toolCallTimeoutMs, 23456);
    assert.equal(record.entry.closeTimeoutMs, 3456);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);

    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
    assert.equal(record.disposed, true);
    assert.ok(stub.history.some((event) => event.action === 'dispose' && event.url === server.url));

    // disposal is idempotent
    await stub.dispose();
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('ssh upstream: tunnels to the local HTTP server; fake ssh dies on dispose', async () => {
  const server = await startHttpServer('via-ssh');
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  let pid = null;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        demo_ssh: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 600,
          healthCheckIntervalMs: 5000,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 1500,
          mcp: { path: '/mcp' },
          upstreams: [
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid', user: 'tester', port: 2222 },
              remoteHost: '127.0.0.1',
              remotePort: server.port,
              path: '/tunnel',
              headers: { 'X-Tunnel': '1' },
            },
          ],
        },
      },
    });

    await waitFor(() => stub.registeredUrls().length === 1, { label: 'ssh registration' });
    const record = stub.activeRegistrations()[0];
    const url = record.entry.url;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/tunnel$/);
    assert.equal(record.entry.transport, 'streamable-http');
    assert.deepEqual(record.entry.headers, { 'X-Tunnel': '1' });
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);

    // the registered loopback URL really proxies to the local HTTP server
    assert.equal(await fetchText(url), 'via-ssh');

    pid = await waitFor(() => {
      try {
        const text = fs.readFileSync(pidFile, 'utf8').trim();
        if (!text) return null;
        const value = Number(text);
        return Number.isInteger(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    }, { label: 'fake-ssh pid file' });
    assert.equal(checkAlive(pid), true);

    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
    await waitFor(() => checkAlive(pid) === false, { timeout: 5000, label: 'fake ssh process exit' });
    assert.equal(checkAlive(pid), false);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await server.close();
    removeDir(tempDir);
  }
});

test('failover: first direct upstream unreachable, second ssh upstream becomes active', async () => {
  const dead = await startBlackhole();
  const target = await startHttpServer('failover-target');
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        demo_failover: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 1500,
          returnToPreferred: false,
          upstreams: [
            { name: 'lan-direct', type: 'direct', url: dead.url },
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
            },
          ],
        },
      },
    });

    await waitFor(() => stub.registeredUrls().length >= 1, { label: 'failover registration' });
    const urls = stub.registeredUrls();
    assert.equal(urls.length, 1);
    assert.match(urls[0], /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.notEqual(urls[0], dead.url);
    assert.equal(stub.records[0].entry.url, urls[0]);
    assert.equal(await fetchText(urls[0]), 'failover-target');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);

    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await dead.close();
    await target.close();
    removeDir(tempDir);
  }
});

test('active upstream failure: registration moves from primary to the ssh backup', async () => {
  const primary = await startToggleServer('primary');
  const backup = await startHttpServer('backup');
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        demo_switch: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 400,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 1500,
          returnToPreferred: false,
          upstreams: [
            { name: 'lan-direct', type: 'direct', url: primary.url },
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid' },
              remoteHost: '127.0.0.1',
              remotePort: backup.port,
            },
          ],
        },
      },
    });

    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    const first = stub.activeRegistrations()[0];
    assert.equal(first.entry.url, primary.url);

    primary.blackhole();

    await waitFor(() => stub.records.length >= 2, { label: 'second registration', timeout: 8000 });
    const second = stub.records[1];
    assert.match(second.entry.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.notEqual(second.entry.url, primary.url);
    assert.equal(second.name, 'demo_switch');
    assert.equal(second.entry.transport, 'streamable-http');
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.activeRegistrations()[0].entry.url, second.entry.url);
    assert.equal(first.disposed, true);
    const firstDisposeIndex = stub.history.findIndex(
      (event) => event.action === 'dispose' && event.url === primary.url,
    );
    const secondRegisterIndex = stub.history.findIndex(
      (event) => event.action === 'register' && event.url === second.entry.url,
    );
    assert.ok(firstDisposeIndex >= 0, 'old registration was disposed');
    assert.ok(secondRegisterIndex >= 0, 'new registration was made');
    assert.ok(firstDisposeIndex < secondRegisterIndex, 'old registration is disposed before the new one is registered');
    assert.equal(await fetchText(second.entry.url), 'backup');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);

    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await primary.close();
    await backup.close();
    removeDir(tempDir);
  }
});

test('invalid configuration: apply does not throw, logs errors, starts nothing', async () => {
  const stub = createStubContext();
  try {
    assert.doesNotThrow(() => {
      apply(stub.ctx, {
        servers: {
          'bad name!': {
            upstreams: [{ type: 'direct', url: 'http://127.0.0.1:1/' }],
          },
          empty_upstreams: { upstreams: [] },
          bad_ssh: {
            upstreams: [
              { type: 'ssh', ssh: {}, remoteHost: 'remote.example', remotePort: 7333 },
            ],
          },
          bad_direct: {
            upstreams: [{ type: 'direct', url: 'ftp://example.com/' }],
          },
        },
      });
    });

    assert.ok(stub.logs.error.some((line) => line.includes('bad name!') && line.includes('name')));
    assert.ok(stub.logs.error.some((line) => line.includes('empty_upstreams') && line.includes('upstreams')));
    assert.ok(stub.logs.error.some((line) => line.includes('bad_ssh') && line.includes('ssh.host')));
    assert.ok(stub.logs.error.some((line) => line.includes('bad_direct') && line.includes('url')));
    assert.ok(stub.logs.error.length >= 4);

    await sleep(150);
    assert.equal(stub.records.length, 0);
    assert.equal(stub.restarts.length, 0);
  } finally {
    await stub.dispose();
  }
});

test('reactive config with get() is supported', async () => {
  const server = await startHttpServer('reactive-ok');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      get: () => ({
        servers: {
          reactive_srv: {
            probeTimeoutMs: 500,
            healthCheckIntervalMs: 5000,
            upstreams: [{ type: 'direct', url: server.url }],
          },
        },
      }),
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'reactive registration' });
    assert.equal(stub.activeRegistrations()[0].entry.url, server.url);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('failed with a non-recoverable reason: restart is not called, warning is logged once', async () => {
  const server = await startHttpServer('perm-failed');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        perm_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          failuresBeforeSwitch: 1,
          retryDelayMs: 60000,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: server.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'initial registration' });

    stub.emit('mcp-manager/status', 'perm_srv', { state: 'failed', reason: 'cleanup' });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('non-recoverable') && line.includes('reason=cleanup')),
      { label: 'non-recoverable warning' },
    );
    stub.emit('mcp-manager/status', 'perm_srv', { state: 'failed', reason: 'unclosed-generation' });
    await sleep(500);

    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.records.length, 1);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    assert.equal(
      stub.logs.warn.filter((line) => line.includes('non-recoverable')).length,
      1,
      'non-recoverable failure must be logged once',
    );
    await stub.dispose();
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('failed with a non-recoverable reason triggers failover to the backup upstream', async () => {
  const primary = await startHttpServer('perm-primary');
  const backup = await startHttpServer('perm-backup');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        perm_failover: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'backup', type: 'direct', url: backup.url },
          ],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.activeRegistrations()[0].entry.url, primary.url);

    stub.emit('mcp-manager/status', 'perm_failover', { state: 'failed', reason: 'cleanup' });
    await waitFor(
      () => stub.registeredUrls().length === 1 && stub.registeredUrls()[0] === backup.url,
      { label: 'backup registration' },
    );
    assert.equal(stub.records.length, 2);
    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.activeRegistrations()[0].entry.url, backup.url);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await sleep(400);
    assert.equal(stub.restarts.length, 0);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await primary.close();
    await backup.close();
  }
});

test('failed gave-up with a healthy probe: restart is called, bounded by the limit', async () => {
  const server = await startHttpServer('gave-up');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        restart_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: server.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'registration' });

    stub.emit('mcp-manager/status', 'restart_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(() => stub.restarts.length === 1, { label: 'first restart' });
    stub.emit('mcp-manager/status', 'restart_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(() => stub.restarts.length === 2, { label: 'second restart' });
    stub.emit('mcp-manager/status', 'restart_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(() => stub.restarts.length === 3, { label: 'third restart' });
    stub.emit('mcp-manager/status', 'restart_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('restart limit')),
      { label: 'restart limit warning' },
    );
    await sleep(500);

    assert.equal(stub.restarts.length, 3, 'restart must be limited per registration');
    assert.equal(stub.restarts.every((name) => name === 'restart_srv'), true);
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('failed load with a healthy probe: restart is called and bounded, not treated as non-recoverable', async () => {
  const server = await startHttpServer('load-restart');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        load_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: server.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'registration' });

    stub.emit('mcp-manager/status', 'load_srv', { state: 'failed', reason: 'load', lastError: 'boom' });
    await waitFor(() => stub.restarts.length === 1, { label: 'first restart for load' });
    assert.ok(
      stub.logs.info.some((line) => line.includes('restarted the MCP server') && line.includes('attempt 1/3')),
      stub.logs.info.join(' | '),
    );
    stub.emit('mcp-manager/status', 'load_srv', { state: 'failed', reason: 'load', lastError: 'boom' });
    await waitFor(() => stub.restarts.length === 2, { label: 'second restart for load' });
    stub.emit('mcp-manager/status', 'load_srv', { state: 'failed', reason: 'load', lastError: 'boom' });
    await waitFor(() => stub.restarts.length === 3, { label: 'third restart for load' });
    stub.emit('mcp-manager/status', 'load_srv', { state: 'failed', reason: 'load', lastError: 'boom' });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('restart limit')),
      { label: 'restart limit warning for load' },
    );
    await sleep(400);
    assert.equal(stub.restarts.length, 3);
    assert.equal(stub.logs.warn.some((line) => line.includes('non-recoverable')), false);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('failed arriving during await restart is not overwritten', async () => {
  const server = await startHttpServer('failed-during-restart');
  const stub = createStubContext({ restartDelayMs: 300 });
  try {
    apply(stub.ctx, {
      servers: {
        inflight_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: server.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'registration' });

    stub.emit('mcp-manager/status', 'inflight_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(() => stub.restarts.length === 1, { label: 'first restart started' });
    // новый failed приходит, пока restart ещё выполняется
    stub.emit('mcp-manager/status', 'inflight_srv', { state: 'failed', reason: 'gave-up' });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('new failed status arrived during the restart')),
      { label: 'in-flight failed warning' },
    );
    await waitFor(() => stub.restarts.length === 2, { label: 'second restart', timeout: 8000 });
    await waitFor(
      () => stub.logs.info.some((line) => line.includes('attempt 2/3')),
      { label: 'second restart info' },
    );
    await sleep(500);
    assert.equal(stub.restarts.length, 2);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await server.close();
  }
});

test('ssh tunnel death after readiness: restart on the same localPort without re-registration', async () => {
  const target = await startHttpServer('ssh-restart-target');
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        ssh_restart: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 400,
          healthCheckIntervalMs: 150,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 1000,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid', extraArgs: ['--exit-after-ms=1500'] },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
            },
          ],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'ssh registration' });
    const url = stub.registeredUrls()[0];
    const portMatch = /^http:\/\/127\.0\.0\.1:(\d+)\/$/.exec(url);
    assert.ok(portMatch, `unexpected ssh url: ${url}`);
    const readPid = () => {
      try {
        const value = Number(fs.readFileSync(pidFile, 'utf8').trim());
        return Number.isInteger(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    };
    const firstPid = await waitFor(readPid, { label: 'first fake-ssh pid' });
    // fake-ssh умирает через 1500 мс после старта; плагин должен поднять новый
    // туннель на том же localPort и не перерегистрировать сервер (URL тот же).
    const secondPid = await waitFor(() => {
      const pid = readPid();
      return pid !== null && pid !== firstPid ? pid : null;
    }, { timeout: 6000, label: 'second fake-ssh pid' });
    assert.notEqual(secondPid, firstPid);
    await waitFor(async () => {
      try {
        return (await fetchText(url)) === 'ssh-restart-target';
      } catch {
        return false;
      }
    }, { timeout: 6000, interval: 100, label: 'restarted tunnel serves traffic' });
    assert.equal(stub.registeredUrls().length, 1);
    assert.equal(stub.registeredUrls()[0], url);
    assert.equal(stub.records.length, 1, 'same URL must not re-register the server');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);

    await stub.dispose();
    const lastPid = readPid();
    if (lastPid !== null) {
      await waitFor(() => checkAlive(lastPid) === false, { timeout: 5000, label: 'last fake ssh exit' });
    }
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await target.close();
    removeDir(tempDir);
  }
});

test('register permanent errors (manager disposed, entry validation) stop the supervisor without spam', async () => {
  const disposedTarget = await startHttpServer('disposed-target');
  const invalidTarget = await startHttpServer('invalid-target');
  const okTarget = await startHttpServer('ok-target');
  const stub = createStubContext({
    registerErrors: {
      disposed_srv: 'mcp-manager: the manager is disposed',
      invalid_srv: 'servers.invalid_srv.url: expected string',
    },
  });
  try {
    apply(stub.ctx, {
      servers: {
        disposed_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: disposedTarget.url }],
        },
        invalid_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: invalidTarget.url }],
        },
        ok_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: okTarget.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'ok_srv registration' });
    assert.equal(stub.activeRegistrations()[0].name, 'ok_srv');
    await waitFor(
      () => stub.logs.error.some((line) => line.includes('disposed_srv') && line.includes('manager is disposed'))
        && stub.logs.error.some((line) => line.includes('invalid_srv') && line.includes('expected string')),
      { label: 'permanent register errors' },
    );
    await sleep(400);
    assert.equal(stub.registerAttemptsFor('disposed_srv'), 1);
    assert.equal(stub.registerAttemptsFor('invalid_srv'), 1);
    assert.equal(stub.logs.error.filter((line) => line.includes('disposed_srv')).length, 1);
    assert.equal(stub.logs.error.filter((line) => line.includes('invalid_srv')).length, 1);
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.activeRegistrations()[0].entry.url, okTarget.url);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await disposedTarget.close();
    await invalidTarget.close();
    await okTarget.close();
  }
});

test('after failover to a new URL the fresh registration is not restarted', async () => {
  const primary = await startToggleServer('primary');
  const backup = await startHttpServer('backup');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        failover_reset: {
          probeTimeoutMs: 250,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'backup', type: 'direct', url: backup.url },
          ],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.activeRegistrations()[0].entry.url, primary.url);

    stub.emit('mcp-manager/status', 'failover_reset', { state: 'failed', reason: 'gave-up' });
    primary.blackhole();
    await waitFor(() => stub.records.length >= 2, { label: 'backup registration', timeout: 8000 });
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.activeRegistrations()[0].entry.url, backup.url);
    await sleep(600);
    assert.equal(stub.restarts.length, 0, 'fresh registration after failover must not be restarted');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await primary.close();
    await backup.close();
  }
});

test('returnToPreferred switches back to the higher-priority upstream', async () => {
  const primary = await startToggleServer('pref-primary');
  const backup = await startHttpServer('pref-backup');
  const stub = createStubContext();
  try {
    apply(stub.ctx, {
      servers: {
        pref_srv: {
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          preferredRecheckMs: 150,
          returnToPreferred: true,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'backup', type: 'direct', url: backup.url },
          ],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.activeRegistrations()[0].entry.url, primary.url);

    primary.blackhole();
    await waitFor(
      () => stub.registeredUrls().length === 1 && stub.registeredUrls()[0] === backup.url,
      { label: 'failover to backup', timeout: 8000 },
    );
    primary.ok();
    await waitFor(
      () => stub.registeredUrls().length === 1 && stub.registeredUrls()[0] === primary.url,
      { label: 'return to preferred', timeout: 8000 },
    );
    assert.equal(stub.records.length, 3);
    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await primary.close();
    await backup.close();
  }
});

test('occupied explicit localPort: no registration, no false-ready, no ssh spawn', async () => {
  const target = await startHttpServer('port-blocked-target');
  const blocker = await startPortBlocker(0);
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        blocked_port: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 200,
          failuresBeforeSwitch: 1,
          retryDelayMs: 150,
          sshStartupTimeoutMs: 2000,
          killTimeoutMs: 1000,
          returnToPreferred: false,
          upstreams: [
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
              localPort: blocker.port,
            },
          ],
        },
      },
    });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('lan-ssh') && line.includes('is not available')),
      { label: 'occupied localPort warning' },
    );
    await sleep(500);
    assert.equal(stub.records.length, 0);
    assert.equal(stub.registeredUrls().length, 0);
    assert.equal(fs.existsSync(pidFile), false, 'ssh must not be spawned for an occupied explicit localPort');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.records.length, 0);
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await blocker.close();
    await target.close();
    removeDir(tempDir);
  }
});

test('duplicate localPort is rejected within a server and across servers', async () => {
  const target = await startHttpServer('dup-target');
  const freePort = await getFreePort();
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    const sshBase = {
      sshCommand: fakeSsh,
      probeTimeoutMs: 400,
      healthCheckIntervalMs: 5000,
      sshStartupTimeoutMs: 4000,
      killTimeoutMs: 1000,
      returnToPreferred: false,
    };
    apply(stub.ctx, {
      servers: {
        dup_local: {
          ...sshBase,
          upstreams: [
            {
              name: 'a',
              type: 'ssh',
              ssh: { host: 'h.example' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
              localPort: 45871,
            },
            {
              name: 'b',
              type: 'ssh',
              ssh: { host: 'h.example' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
              localPort: 45871,
            },
          ],
        },
        first_owner: {
          ...sshBase,
          upstreams: [
            {
              name: 'owner',
              type: 'ssh',
              ssh: { host: 'h.example' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
              localPort: freePort,
            },
          ],
        },
        second_owner: {
          ...sshBase,
          upstreams: [
            {
              name: 'taker',
              type: 'ssh',
              ssh: { host: 'h.example' },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
              localPort: freePort,
            },
          ],
        },
      },
    });
    assert.ok(
      stub.logs.error.some(
        (line) => line.includes('dup_local') && line.includes('upstreams[1].localPort') && line.includes('duplicates'),
      ),
      `missing duplicate error: ${stub.logs.error.join(' | ')}`,
    );
    assert.ok(
      stub.logs.error.some(
        (line) => line.includes('second_owner') && line.includes('localPort') && line.includes('first_owner'),
      ),
      `missing cross-server error: ${stub.logs.error.join(' | ')}`,
    );
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'first_owner registration' });
    assert.equal(stub.activeRegistrations()[0].name, 'first_owner');
    assert.equal(stub.activeRegistrations()[0].entry.url, `http://127.0.0.1:${freePort}/`);
    assert.equal(await fetchText(`http://127.0.0.1:${freePort}/`), 'dup-target');
    assert.equal(stub.records.length, 1);
    assert.equal(stub.logs.error.length, 2);
    await stub.dispose();
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await target.close();
    removeDir(tempDir);
  }
});

test('invalid mcp.reconnect, out-of-range timers and direct path are rejected per server', async () => {
  const stub = createStubContext();
  const directUrl = 'http://127.0.0.1:1/';
  try {
    assert.doesNotThrow(() => {
      apply(stub.ctx, {
        servers: {
          bad_max_attempts: {
            mcp: { reconnect: { maxAttempts: 0 } },
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_reconnect_order: {
            mcp: { reconnect: { initialDelayMs: 5000, maxDelayMs: 1000 } },
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_reconnect_key: {
            mcp: { reconnect: { bogus: 1 } },
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_reconnect_type: {
            mcp: { reconnect: { enabled: 'yes' } },
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_mcp_timer: {
            mcp: { startupTimeoutMs: 2147483648 },
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_setting_timer: {
            probeTimeoutMs: 2147483648,
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_failures_before_switch: {
            failuresBeforeSwitch: 2147483648,
            upstreams: [{ type: 'direct', url: directUrl }],
          },
          bad_direct_path: {
            upstreams: [{ type: 'direct', url: directUrl, path: '/mcp' }],
          },
        },
      });
    });
    const has = (name, field) => stub.logs.error.some((line) => line.includes(name) && line.includes(field));
    assert.ok(has('bad_max_attempts', 'mcp.reconnect.maxAttempts'), stub.logs.error.join(' | '));
    assert.ok(has('bad_reconnect_order', 'mcp.reconnect.initialDelayMs'), stub.logs.error.join(' | '));
    assert.ok(has('bad_reconnect_key', 'mcp.reconnect.bogus'), stub.logs.error.join(' | '));
    assert.ok(has('bad_reconnect_type', 'mcp.reconnect.enabled'), stub.logs.error.join(' | '));
    assert.ok(has('bad_mcp_timer', 'mcp.startupTimeoutMs'), stub.logs.error.join(' | '));
    assert.ok(has('bad_setting_timer', 'probeTimeoutMs'), stub.logs.error.join(' | '));
    assert.ok(has('bad_failures_before_switch', 'failuresBeforeSwitch'), stub.logs.error.join(' | '));
    assert.ok(has('bad_direct_path', 'upstreams[0].path'), stub.logs.error.join(' | '));
    assert.equal(stub.logs.error.length, 8);
    await sleep(100);
    assert.equal(stub.records.length, 0);
    assert.equal(stub.restarts.length, 0);
  } finally {
    await stub.dispose();
  }
});

test('register name collision: supervisor stops, error is logged once, other servers keep working', async () => {
  const takenTarget = await startHttpServer('taken-target');
  const otherTarget = await startHttpServer('other-target');
  const stub = createStubContext({ reservedNames: ['taken'] });
  try {
    apply(stub.ctx, {
      servers: {
        taken: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: takenTarget.url }],
        },
        other: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: otherTarget.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'other registration' });
    assert.equal(stub.activeRegistrations()[0].name, 'other');
    const takenErrors = () => stub.logs.error.filter((line) => line.includes('taken') && line.includes('cannot register'));
    await waitFor(() => takenErrors().length === 1, { label: 'collision error log' });
    await sleep(500);
    assert.equal(takenErrors().length, 1, 'collision error must not spam');
    assert.equal(takenErrors()[0].includes('already configured or registered'), true);
    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.activeRegistrations()[0].entry.url, otherTarget.url);
    assert.equal(stub.records.length, 1);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await takenTarget.close();
    await otherTarget.close();
  }
});

test('transient register failure: logged as warning and retried until success', async () => {
  const target = await startHttpServer('retry-target');
  const stub = createStubContext({ registerFailures: 1 });
  try {
    apply(stub.ctx, {
      servers: {
        retry_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          failuresBeforeSwitch: 5,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ type: 'direct', url: target.url }],
        },
      },
    });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'registration after retry' });
    assert.equal(stub.activeRegistrations()[0].entry.url, target.url);
    assert.equal(stub.logs.warn.filter((line) => line.includes('cannot register')).length, 1);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.records.length, 1);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('dispose during ssh tunnel startup: no hang and no orphan ssh process', async () => {
  const target = await startHttpServer('slow-target');
  const stub = createStubContext();
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        slow_ssh: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 1000,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 1000,
          retryDelayMs: 1000,
          returnToPreferred: false,
          upstreams: [
            {
              name: 'slow',
              type: 'ssh',
              ssh: { host: 'host.example.invalid', extraArgs: ['--delay-ms=5000'] },
              remoteHost: '127.0.0.1',
              remotePort: target.port,
            },
          ],
        },
      },
    });
    const pid = await waitFor(() => {
      try {
        const text = fs.readFileSync(pidFile, 'utf8').trim();
        const value = Number(text);
        return Number.isInteger(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    }, { label: 'fake-ssh pid file' });
    assert.equal(checkAlive(pid), true);
    assert.equal(stub.records.length, 0);

    const started = Date.now();
    await stub.dispose();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `dispose took too long: ${elapsed}ms`);
    await waitFor(() => checkAlive(pid) === false, { timeout: 5000, label: 'slow fake ssh process exit' });
    assert.equal(stub.records.length, 0);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await target.close();
    removeDir(tempDir);
  }
});

test('panel runtime: manual switch disables returnToPreferred, auto restores priority', async () => {
  const primary = await startToggleServer('panel-primary');
  const backup = await startHttpServer('panel-backup');
  const stub = createStubContext({ withDshGo: true });
  try {
    apply(stub.ctx, {
      servers: {
        panel_srv: {
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          preferredRecheckMs: 150,
          returnToPreferred: true,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'backup', type: 'direct', url: backup.url },
          ],
        },
      },
    });
    const panel = stub.panels.find((item) => item.id === 'mcp-hub');
    assert.ok(panel, 'panel mcp-hub must be registered');
    const { def } = panel;

    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.activeRegistrations()[0].entry.url, primary.url);

    let data = readPanelData(def, 'ru-RU');
    assert.equal(data.summary, 'Серверов: 1 · активных: 1');
    assert.equal(data.upstreams[0].trailing, 'активен');
    assert.equal(data.upstreams[0].tone, 'good');
    assert.equal(data.upstreams[1].trailing, 'резерв');
    assert.deepEqual(
      data.switchOptions.map((option) => option.value),
      ['panel_srv|0', 'panel_srv|1'],
    );

    // ручной выбор резерва (index 1) через action панели
    const switched = await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'panel_srv|1' } });
    assert.deepEqual(switched, { toast: 'Переключаю апстрим', refresh: true });
    await waitFor(() => stub.records.length >= 2, { label: 'manual switch registration', timeout: 8000 });
    assert.equal(stub.registeredUrls()[0], backup.url);
    data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'резерв');
    assert.equal(data.upstreams[1].trailing, 'выбран вручную');
    assert.equal(data.upstreams[1].tone, 'warn');

    // ручной режим: автовозврат на приоритетный выключен, несмотря на preferredRecheckMs=150
    await sleep(700);
    assert.equal(stub.registeredUrls()[0], backup.url, 'manual mode must disable returnToPreferred');
    assert.equal(stub.records.length, 2);

    // «Авто» снимает ручной режим и возвращает приоритетный апстрим
    const auto = await def.actions.auto({}, { locale: 'ru-RU' });
    assert.deepEqual(auto, { toast: 'Автовыбор включён', refresh: true });
    await waitFor(
      () => stub.registeredUrls().length === 1 && stub.registeredUrls()[0] === primary.url,
      { label: 'auto return to preferred', timeout: 8000 },
    );
    assert.equal(stub.records.length, 3);
    data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'активен');
    assert.equal(data.upstreams[0].tone, 'good');
    assert.equal(data.upstreams[1].trailing, 'резерв');

    // «Проверить»: toast/refresh и активный апстрим не меняется
    const recheck = await def.actions.recheck({}, { locale: 'en-US' });
    assert.deepEqual(recheck, { toast: 'Rechecking upstreams', refresh: true });
    await sleep(200);
    assert.equal(stub.registeredUrls()[0], primary.url);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    assert.equal(stub.registeredUrls().length, 0);
  } finally {
    await stub.dispose();
    await primary.close();
    await backup.close();
  }
});

test('manual switch to an unreachable upstream fails and clears manual mode', async () => {
  const primary = await startHttpServer('manual-fail-primary');
  const blackhole = await startBlackhole();
  const stub = createStubContext({ withDshGo: true });
  try {
    apply(stub.ctx, {
      servers: {
        manual_fail: {
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 5,
          retryDelayMs: 100,
          preferredRecheckMs: 150,
          returnToPreferred: true,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'dead', type: 'direct', url: blackhole.url },
          ],
        },
      },
    });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });

    // невалидные значения не дергают runtime и дают toast ошибки
    for (const value of [{ value: 'manual_fail|x' }, { value: 'nope|0' }, { value: 'manual_fail|9' }, undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await def.actions.switch({}, { locale: 'ru-RU', value });
      assert.deepEqual(result, { toast: 'Не удалось переключиться' }, `value=${JSON.stringify(value)}`);
    }
    assert.equal(stub.records.length, 1);

    const result = await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'manual_fail|1' } });
    assert.deepEqual(result, { toast: 'Переключаю апстрим', refresh: true });
    await waitFor(
      () => stub.logs.warn.some((line) => line.includes('manual switch') && line.includes('failed')),
      { label: 'manual switch failure warning', timeout: 8000 },
    );
    await sleep(300);
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.activeRegistrations()[0].entry.url, primary.url, 'active upstream must stay primary');
    assert.equal(stub.records.length, 1);
    const data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'активен');
    assert.equal(data.upstreams[1].trailing, 'резерв');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await primary.close();
    await blackhole.close();
  }
});

test('panel snapshot details never expose secrets', async () => {
  const stub = createStubContext({ withDshGo: true });
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        secret_srv: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 5000,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 500,
          retryDelayMs: 500,
          returnToPreferred: false,
          upstreams: [
            {
              name: 'lan-direct',
              type: 'direct',
              url: 'http://alice:SECRET_PASS@127.0.0.1:1/mcp/SECRET_PATH?token=SECRET_QUERY',
              headers: { Authorization: 'Bearer SECRET_HEADER' },
            },
            {
              name: 'lan-ssh',
              type: 'ssh',
              ssh: { host: 'demo-lan', user: 'alice', port: 2222, extraArgs: ['--delay-ms=5000'] },
              remoteHost: '127.0.0.1',
              remotePort: 1,
              headers: { Authorization: 'Bearer SECRET_HEADER' },
            },
          ],
        },
      },
    });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    const data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams.length, 2);
    assert.equal(data.upstreams[0].title, 'secret_srv · lan-direct');
    assert.equal(data.upstreams[0].subtitle, 'direct: http://127.0.0.1:1');
    assert.equal(data.upstreams[0].icon, 'globe');
    assert.equal(data.upstreams[1].title, 'secret_srv · lan-ssh');
    assert.equal(data.upstreams[1].subtitle, 'ssh: alice@demo-lan:2222 → 127.0.0.1:1');
    assert.equal(data.upstreams[1].icon, 'terminal');
    assert.deepEqual(
      data.switchOptions.map((option) => option.value),
      ['secret_srv|0', 'secret_srv|1'],
    );
    const serialized = JSON.stringify(data);
    for (const forbidden of ['SECRET_PASS', 'SECRET_QUERY', 'SECRET_HEADER', 'SECRET_PATH', 'Bearer', 'Authorization', 'token=', '/mcp']) {
      assert.equal(serialized.includes(forbidden), false, `panel data leaked ${forbidden}`);
    }
    assert.equal(data.summary, 'Серверов: 1 · активных: 0');
    await stub.dispose();
    const pidText = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : null;
    if (Number.isInteger(pidText) && pidText > 0) {
      await waitFor(() => checkAlive(pidText) === false, { timeout: 5000, label: 'delayed fake ssh exit' });
    }
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    removeDir(tempDir);
  }
});

test('manual switch is not marked until success and Auto during a slow switch wins', async () => {
  const primary = await startHttpServer('race-primary');
  const sshTarget = await startHttpServer('race-ssh-target');
  const stub = createStubContext({ withDshGo: true });
  const tempDir = makeTempDir();
  const pidFile = path.join(tempDir, 'fake-ssh.pid');
  process.env.FAKE_SSH_PID_FILE = pidFile;
  try {
    fs.chmodSync(fakeSsh, 0o755);
    apply(stub.ctx, {
      servers: {
        race_srv: {
          sshCommand: fakeSsh,
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          preferredRecheckMs: 150,
          returnToPreferred: true,
          sshStartupTimeoutMs: 6000,
          killTimeoutMs: 500,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            {
              name: 'slow-ssh',
              type: 'ssh',
              ssh: { host: 'host.example.invalid', extraArgs: ['--delay-ms=1500'] },
              remoteHost: '127.0.0.1',
              remotePort: sshTarget.port,
            },
          ],
        },
      },
    });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.registeredUrls()[0], primary.url);

    // Медленный ручной switch на ssh-апстрим (туннель поднимается ~1.8 с).
    const switchResult = await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'race_srv|1' } });
    assert.deepEqual(switchResult, { toast: 'Переключаю апстрим', refresh: true });

    // Пока switch не завершился, ручной режим не отображается (manualIndex ещё null).
    await sleep(200);
    let data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'активен');
    assert.equal(data.upstreams[1].trailing, 'резерв', 'manual label must not appear before success');
    assert.equal(stub.registeredUrls()[0], primary.url);

    // «Авто» во время медленного switch: эпоха меняется, ручной режим не включается.
    const autoResult = await def.actions.auto({}, { locale: 'ru-RU' });
    assert.deepEqual(autoResult, { toast: 'Автовыбор включён', refresh: true });
    await waitFor(() => stub.records.length >= 3, { label: 'slow switch and auto return', timeout: 10000 });
    await waitFor(
      () => stub.registeredUrls().length === 1 && stub.registeredUrls()[0] === primary.url,
      { label: 'primary active after Auto', timeout: 10000 },
    );
    data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'активен');
    assert.equal(data.upstreams[0].tone, 'good');
    assert.equal(data.upstreams[1].trailing, 'резерв', 'manual mode must not stick after Auto');
    await sleep(500);
    assert.equal(stub.registeredUrls()[0], primary.url, 'forcePreferred must not stick');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
    const pidText = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : null;
    if (Number.isInteger(pidText) && pidText > 0) {
      await waitFor(() => checkAlive(pidText) === false, { timeout: 5000, label: 'slow fake ssh exit' });
    }
  } finally {
    delete process.env.FAKE_SSH_PID_FILE;
    await stub.dispose();
    await primary.close();
    await sshTarget.close();
    removeDir(tempDir);
  }
});

test('Auto clears manual mode without forcing priority when returnToPreferred is false', async () => {
  const primary = await startHttpServer('no-pref-primary');
  const backup = await startHttpServer('no-pref-backup');
  const stub = createStubContext({ withDshGo: true });
  try {
    apply(stub.ctx, {
      servers: {
        no_pref_srv: {
          probeTimeoutMs: 200,
          healthCheckIntervalMs: 150,
          failuresBeforeSwitch: 1,
          retryDelayMs: 100,
          preferredRecheckMs: 100,
          returnToPreferred: false,
          upstreams: [
            { name: 'primary', type: 'direct', url: primary.url },
            { name: 'backup', type: 'direct', url: backup.url },
          ],
        },
      },
    });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'primary registration' });
    assert.equal(stub.registeredUrls()[0], primary.url);

    const switched = await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'no_pref_srv|1' } });
    assert.deepEqual(switched, { toast: 'Переключаю апстрим', refresh: true });
    await waitFor(() => stub.records.length >= 2, { label: 'manual switch to backup', timeout: 8000 });
    assert.equal(stub.registeredUrls()[0], backup.url);
    let data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[1].trailing, 'выбран вручную');
    assert.equal(data.upstreams[1].tone, 'warn');

    const auto = await def.actions.auto({}, { locale: 'ru-RU' });
    assert.deepEqual(auto, { toast: 'Автовыбор включён', refresh: true });
    await sleep(600);
    assert.equal(stub.registeredUrls()[0], backup.url, 'returnToPreferred=false must not force priority');
    assert.equal(stub.records.length, 2);
    data = readPanelData(def, 'ru-RU');
    assert.equal(data.upstreams[0].trailing, 'резерв');
    assert.equal(data.upstreams[1].trailing, 'активен', 'manual mode must be cleared by Auto');
    assert.equal(data.upstreams[1].tone, 'good');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await primary.close();
    await backup.close();
  }
});

test('stopped server (register collision) shows as stopped in the panel and actions refuse', async () => {
  const target = await startHttpServer('stopped-target');
  const stub = createStubContext({ withDshGo: true, reservedNames: ['stopped_srv'] });
  try {
    apply(stub.ctx, {
      servers: {
        stopped_srv: {
          probeTimeoutMs: 300,
          healthCheckIntervalMs: 100,
          retryDelayMs: 100,
          returnToPreferred: false,
          upstreams: [{ name: 'lan-direct', type: 'direct', url: target.url }],
        },
      },
    });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(
      () => stub.logs.error.some((line) => line.includes('stopped_srv') && line.includes('already configured or registered')),
      { label: 'collision error log' },
    );
    await waitFor(
      () => readPanelData(def, 'ru-RU').upstreams[0]?.trailing === 'остановлен',
      { label: 'panel shows stopped' },
    );
    const data = readPanelData(def, 'ru-RU');
    assert.equal(data.summary, 'Серверов: 1 · активных: 0');
    assert.equal(data.upstreams[0].title, 'stopped_srv · lan-direct');
    assert.equal(data.upstreams[0].tone, 'bad');
    assert.equal(data.upstreams[0].icon, 'warning');
    assert.equal(data.upstreams[0].subtitle, `direct: ${target.url.replace(/\/$/, '')}`);
    assert.equal(stub.records.length, 0);

    assert.deepEqual(await def.actions.recheck({}, { locale: 'ru-RU' }), { toast: 'Серверы не запущены' });
    assert.deepEqual(await def.actions.auto({}, { locale: 'ru-RU' }), { toast: 'Серверы не запущены' });
    assert.deepEqual(
      await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'stopped_srv|0' } }),
      { toast: 'Не удалось переключиться' },
    );
    assert.equal(stub.restarts.length, 0);
    assert.equal(stub.logs.error.length, 1);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('panel is registered even when servers is null, empty or invalid', async () => {
  const nullStub = createStubContext({ withDshGo: true });
  try {
    assert.doesNotThrow(() => apply(nullStub.ctx, { servers: null }));
    assert.equal(nullStub.panels.length, 1);
    assert.equal(nullStub.panels[0].id, 'mcp-hub');
    const data = readPanelData(nullStub.panels[0].def, 'ru-RU');
    assert.equal(data.summary, 'Серверы не запущены — проверьте конфиг');
    assert.deepEqual(data.upstreams, []);
    assert.equal(nullStub.logs.error.some((line) => line.includes('"servers" must be an object')), true);
    await nullStub.dispose();
  } finally {
    await nullStub.dispose();
  }

  const emptyStub = createStubContext({ withDshGo: true });
  try {
    assert.doesNotThrow(() => apply(emptyStub.ctx, { servers: {} }));
    assert.equal(emptyStub.panels.length, 1);
    const data = readPanelData(emptyStub.panels[0].def, 'en-US');
    assert.equal(data.summary, 'No servers configured');
    await emptyStub.dispose();
  } finally {
    await emptyStub.dispose();
  }

  const invalidStub = createStubContext({ withDshGo: true });
  try {
    assert.doesNotThrow(() => apply(invalidStub.ctx, { servers: { bad_srv: { upstreams: [] } } }));
    assert.equal(invalidStub.panels.length, 1);
    const data = readPanelData(invalidStub.panels[0].def, 'ru-RU');
    assert.equal(data.summary, 'Серверы не запущены — проверьте конфиг');
    assert.equal(invalidStub.logs.error.length, 1);
    assert.equal(invalidStub.logs.error[0].includes('bad_srv'), true);
    await invalidStub.dispose();
  } finally {
    await invalidStub.dispose();
  }
});

test('runtime snapshot: fields, origin-only detail and control methods', async () => {
  const logs = { info: [], warn: [], error: [] };
  const runtime = _internals.createRuntime({
    ctx: {
      mcpManager: {
        register() {
          throw new Error('unused');
        },
        restart: async () => {},
      },
    },
    serverName: 'snap_srv',
    settings: {
      sshCommand: 'ssh',
      probeTimeoutMs: 200,
      healthCheckIntervalMs: 5000,
      failuresBeforeSwitch: 2,
      returnToPreferred: true,
      preferredRecheckMs: 30000,
      retryDelayMs: 3000,
      sshStartupTimeoutMs: 15000,
      killTimeoutMs: 2000,
    },
    mcp: {},
    upstreams: [
      {
        index: 0,
        name: 'lan-direct',
        type: 'direct',
        url: 'https://host.example/mcp/secret-token?token=SECRET_QUERY#frag',
        headers: { Authorization: 'Bearer SECRET_HEADER' },
      },
      {
        index: 1,
        name: 'lan-ssh',
        type: 'ssh',
        ssh: { host: 'demo-lan', user: 'alice', port: 2222 },
        remoteHost: '198.51.100.5',
        remotePort: 7333,
        headers: { Authorization: 'Bearer SECRET_HEADER' },
      },
    ],
    log: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
    },
  });
  try {
    assert.deepEqual(runtime.snapshot(), {
      name: 'snap_srv',
      activeIndex: -1,
      manual: false,
      stopped: false,
      disposed: false,
      running: true,
      lastError: null,
      upstreams: [
        { index: 0, name: 'lan-direct', type: 'direct', active: false, detail: 'https://host.example' },
        { index: 1, name: 'lan-ssh', type: 'ssh', active: false, detail: 'alice@demo-lan:2222 → 198.51.100.5:7333' },
      ],
    });
    const serialized = JSON.stringify(runtime.snapshot());
    for (const forbidden of ['secret-token', 'SECRET_QUERY', 'SECRET_HEADER', 'Bearer', 'Authorization', 'token=', 'frag', '/mcp']) {
      assert.equal(serialized.includes(forbidden), false, `snapshot leaked ${forbidden}`);
    }

    // requestSwitch не выставляет manualIndex до успешного switch
    assert.equal(runtime.requestSwitch(1), true);
    assert.equal(runtime.snapshot().manual, false);
    assert.equal(runtime.requestSwitch(9), false);
    assert.equal(runtime.requestSwitch(-1), false);
    assert.equal(runtime.requestSwitch('1'), false);
    assert.equal(runtime.requestCheck(), true);
    assert.equal(runtime.clearManual(), true);
    assert.equal(runtime.snapshot().manual, false);
  } finally {
    await runtime.dispose();
  }
  const after = runtime.snapshot();
  assert.equal(after.disposed, true);
  assert.equal(after.running, false);
  assert.equal(runtime.requestCheck(), false);
  assert.equal(runtime.requestSwitch(0), false);
  assert.equal(runtime.clearManual(), false);
});

test('runtime snapshot reports stopped state and lastError after a register collision', async () => {
  const server = await startHttpServer('snap-collision');
  const logs = { info: [], warn: [], error: [] };
  const runtime = _internals.createRuntime({
    ctx: {
      mcpManager: {
        register() {
          throw new Error('mcp-manager: server "snap_srv" is already configured or registered');
        },
        restart: async () => {},
      },
    },
    serverName: 'snap_srv',
    settings: {
      sshCommand: 'ssh',
      probeTimeoutMs: 200,
      healthCheckIntervalMs: 100,
      failuresBeforeSwitch: 1,
      returnToPreferred: false,
      preferredRecheckMs: 1000,
      retryDelayMs: 100,
      sshStartupTimeoutMs: 1000,
      killTimeoutMs: 200,
    },
    mcp: {},
    upstreams: [{ index: 0, name: 'a', type: 'direct', url: server.url, headers: {} }],
    log: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
    },
  });
  try {
    runtime.start();
    await waitFor(() => runtime.snapshot().stopped === true, { label: 'runtime stopped after collision' });
    const snap = runtime.snapshot();
    assert.equal(snap.stopped, true);
    assert.equal(snap.disposed, false);
    assert.equal(snap.running, false);
    assert.equal(snap.manual, false);
    assert.equal(typeof snap.lastError, 'string');
    assert.equal(snap.lastError.includes('already configured or registered'), true);
    assert.equal(logs.error.length, 1);
    assert.equal(runtime.requestCheck(), false);
    assert.equal(runtime.requestSwitch(0), false);
    assert.equal(runtime.clearManual(), false);
    await runtime.dispose();
    const after = runtime.snapshot();
    assert.equal(after.disposed, true);
    assert.equal(after.running, false);
  } finally {
    await runtime.dispose();
    await server.close();
  }
});

test('Config schema: defaults, volatile servers ref and validation', () => {
  const result = Config['~standard'].validate({});
  assert.equal(result.issues, undefined);
  const value = result.value;
  assert.equal(value.sshCommand, 'ssh');
  assert.equal(value.probeTimeoutMs, 2000);
  assert.equal(value.healthCheckIntervalMs, 5000);
  assert.equal(value.failuresBeforeSwitch, 2);
  assert.equal(value.returnToPreferred, true);
  assert.equal(value.preferredRecheckMs, 30000);
  assert.equal(value.retryDelayMs, 3000);
  assert.equal(value.sshStartupTimeoutMs, 15000);
  assert.equal(value.killTimeoutMs, 2000);
  assert.equal(typeof value.servers.get, 'function');
  assert.deepEqual(value.servers.get(), {});
  assert.equal(Config.dict.servers.meta.volatile, true);
  assert.equal(Config.dict.servers.meta.role, 'secret');

  // Корневые поля — z.any(): неверный тип не роняет схему (обрабатывает validateServer/normalizeSettings).
  const loose = Config['~standard'].validate({ probeTimeoutMs: 'oops', failuresBeforeSwitch: 'bad' });
  assert.equal(loose.issues, undefined);
  assert.equal(loose.value.probeTimeoutMs, 'oops');
  assert.equal(loose.value.failuresBeforeSwitch, 'bad');

  const custom = Config['~standard'].validate({
    probeTimeoutMs: 123,
    servers: { srv: { upstreams: [] } },
  });
  assert.equal(custom.issues, undefined);
  assert.equal(custom.value.probeTimeoutMs, 123);
  assert.deepEqual(custom.value.servers.get(), { srv: { upstreams: [] } });
});

test('apply reads volatile servers ref and root ref values', async () => {
  const target = await startHttpServer('volatile-target');
  const stub = createStubContext();
  const volatile = createVolatileConfig({
    vol_srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  const config = {
    sshCommand: { get: () => 'ssh' },
    probeTimeoutMs: { get: () => 250 },
    servers: volatile.config.servers,
  };
  try {
    apply(stub.ctx, config);
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'volatile server registration' });
    assert.equal(stub.activeRegistrations()[0].name, 'vol_srv');
    assert.equal(stub.registeredUrls()[0], target.url);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('reconcile reacts to loader/volatile-update: change, add and remove servers', async () => {
  const targetA = await startHttpServer('rec-a');
  const targetB = await startHttpServer('rec-b');
  const targetC = await startHttpServer('rec-c');
  const stub = createStubContext();
  const serverConfig = (url) => ({
    probeTimeoutMs: 300,
    healthCheckIntervalMs: 100,
    failuresBeforeSwitch: 1,
    retryDelayMs: 100,
    returnToPreferred: false,
    upstreams: [{ name: 'u', type: 'direct', url }],
  });
  const volatile = createVolatileConfig({ srv_a: serverConfig(targetA.url) });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'srv_a registration' });
    assert.equal(stub.registeredUrls()[0], targetA.url);

    // Изменение URL: старый рантайм dispose, новый регистрирует новый URL.
    volatile.set({ srv_a: serverConfig(targetB.url) });
    stub.emit('loader/volatile-update', [['servers']]);
    await waitFor(() => stub.records.length >= 2, { label: 'changed server re-registered', timeout: 8000 });
    assert.equal(stub.activeRegistrations().length, 1);
    assert.equal(stub.registeredUrls()[0], targetB.url);
    const disposeIndex = stub.history.findIndex((event) => event.action === 'dispose' && event.url === targetA.url);
    const registerIndex = stub.history.findIndex((event) => event.action === 'register' && event.url === targetB.url);
    assert.ok(disposeIndex >= 0, 'old runtime disposed');
    assert.ok(registerIndex >= 0, 'new runtime registered');
    assert.ok(disposeIndex < registerIndex, 'old disposed before new registration');

    // Добавление второго сервера: существующий не пересоздаётся.
    const recordsBeforeAdd = stub.records.length;
    volatile.set({ srv_a: serverConfig(targetB.url), srv_b: serverConfig(targetC.url) });
    stub.emit('loader/volatile-update', [['servers']]);
    await waitFor(() => stub.activeRegistrations().length === 2, { label: 'added server registered', timeout: 8000 });
    assert.equal(stub.records.length, recordsBeforeAdd + 1);
    assert.deepEqual([...stub.registeredUrls()].sort(), [targetB.url, targetC.url].sort());

    // Удаление всех серверов → все рантаймы остановлены.
    volatile.set({});
    stub.emit('loader/volatile-update', [['servers']]);
    await waitFor(() => stub.registeredUrls().length === 0, { label: 'all servers removed', timeout: 8000 });
    assert.ok(stub.history.some((event) => event.action === 'dispose' && event.url === targetB.url));
    assert.ok(stub.history.some((event) => event.action === 'dispose' && event.url === targetC.url));
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await targetA.close();
    await targetB.close();
    await targetC.close();
  }
});

test('panel addServer writes servers via settings.mutate and reconcile starts the new server', async () => {
  const existingTarget = await startHttpServer('exists-target');
  const newTarget = await startHttpServer('new-target');
  const stub = createStubContext({ withDshGo: true });
  const volatile = createVolatileConfig({
    existing: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      failuresBeforeSwitch: 1,
      retryDelayMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: existingTarget.url }],
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    const settings = attachSettingsStub(stub, volatile);
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'existing registration' });

    // Первый вызов — prompt-эффект, mutate ещё не вызыван.
    const prompt = await def.actions.addServer({}, { locale: 'ru-RU' });
    assert.equal(prompt.type, 'prompt');
    assert.equal(prompt.action, 'addServer');
    assert.deepEqual(prompt.fields.map((field) => field.name), ['name', 'type', 'address']);
    assert.equal(settings.calls.length, 0);

    // Отмена — mutate не вызывается.
    const cancelled = await def.actions.addServer({}, { locale: 'ru-RU', value: { submitted: false } });
    assert.deepEqual(cancelled, { toast: 'Отменено' });
    assert.equal(settings.calls.length, 0);

    // Успешное сохранение.
    const newUrl = `${newTarget.url}mcp`;
    const saved = await def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { name: 'new_srv', type: 'direct', address: newUrl } },
    });
    assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
    assert.equal(settings.calls.length, 1);
    assert.equal(settings.calls[0].ns, 'mcp-hub');
    assert.deepEqual(settings.calls[0].ops, [{
      op: 'set',
      path: ['servers', 'new_srv'],
      value: {
        mcp: { path: '/' },
        upstreams: [{ name: 'direct-127.0.0.1', type: 'direct', url: newUrl }],
      },
    }]);
    assert.ok(volatile.get().new_srv, 'volatile servers must contain the new server');
    await waitFor(() => stub.registeredUrls().length === 2, { label: 'new server registered', timeout: 8000 });
    assert.ok(stub.registeredUrls().includes(newUrl));
    assert.ok(stub.registeredUrls().includes(existingTarget.url));
    assert.equal(stub.records.length, 2, 'existing server must not be recreated');
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await existingTarget.close();
    await newTarget.close();
  }
});

test('editor reports unavailable or failing settings without changing servers', async () => {
  const target = await startHttpServer('settings-fail-target');
  const stub = createStubContext({ withDshGo: true });
  const volatile = createVolatileConfig({
    srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'initial registration' });
    const values = { name: 'new_srv', type: 'direct', address: `${target.url}other` };

    // Сервис settings отсутствует → тост «Настройки недоступны».
    stub.ctx.get = () => undefined;
    const noSettings = await def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values },
    });
    assert.deepEqual(noSettings, { toast: 'Настройки недоступны' });
    assert.equal(volatile.get().new_srv, undefined);

    // settings.mutate бросает ошибку → тост «Не удалось сохранить», warn в лог.
    const settings = attachSettingsStub(stub, volatile, { failWith: 'boom settings failure' });
    const failed = await def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values },
    });
    assert.deepEqual(failed, { toast: 'Не удалось сохранить' });
    assert.equal(settings.calls.length, 1);
    assert.equal(volatile.get().new_srv, undefined);
    assert.ok(stub.logs.warn.some((line) => line.includes('settings update failed') && line.includes('boom')));
    await sleep(150);
    assert.equal(stub.records.length, 1);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('__proto__ and other reserved server names are rejected', async () => {
  const stub = createStubContext();
  const servers = JSON.parse('{"__proto__":{"upstreams":[{"type":"direct","url":"http://127.0.0.1:1/"}]},"constructor":{"upstreams":[{"type":"direct","url":"http://127.0.0.1:1/"}]}}');
  try {
    assert.doesNotThrow(() => apply(stub.ctx, { servers }));
    assert.ok(stub.logs.error.some((line) => line.includes('__proto__') && line.includes('name')));
    assert.ok(stub.logs.error.some((line) => line.includes('constructor') && line.includes('name')));
    await sleep(100);
    assert.equal(stub.records.length, 0);
  } finally {
    await stub.dispose();
  }
});

test('reconcile recreates a stopped runtime with the same signature (revive on next reconcile)', async () => {
  const target = await startHttpServer('revive-target');
  const stub = createStubContext({ withDshGo: true, collisionCounts: { revive_srv: 1 } });
  const volatile = createVolatileConfig({
    revive_srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      failuresBeforeSwitch: 1,
      retryDelayMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    await waitFor(
      () => stub.logs.error.some((line) => line.includes('revive_srv') && line.includes('already configured or registered')),
      { label: 'first collision' },
    );
    assert.equal(stub.records.length, 0);
    assert.equal(stub.logs.error.length, 1);
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(
      () => readPanelData(def, 'ru-RU').upstreams[0]?.trailing === 'остановлен',
      { label: 'panel shows stopped before reconcile' },
    );

    // Следующий reconcile (volatile-update) пересоздаёт остановленный рантайм с той же
    // сигнатурой: register теперь проходит (collision исчерпан), сервер оживает.
    stub.emit('loader/volatile-update', [['servers']]);
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'revived registration', timeout: 8000 });
    assert.equal(stub.registeredUrls()[0], target.url);
    assert.equal(stub.records.length, 1);
    assert.equal(stub.logs.error.length, 1, 'no extra error after successful revive');
    assert.equal(readPanelData(def, 'ru-RU').upstreams[0].trailing, 'активен');
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('saveOps returns before reconcile finishes (slow runtime dispose does not block invoke)', async () => {
  const blackhole = await startBlackhole();
  const stub = createStubContext({ withDshGo: true });
  const volatile = createVolatileConfig({
    slow_stop: {
      probeTimeoutMs: 1500,
      healthCheckIntervalMs: 100,
      failuresBeforeSwitch: 1,
      retryDelayMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: blackhole.url }],
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    const settings = attachSettingsStub(stub, volatile);
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    // Даём рантайму начать HTTP-пробу к blackhole (висит probeTimeoutMs=1500).
    await sleep(150);
    const started = Date.now();
    const result = await def.actions.remove({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'server|slow_stop' } },
    });
    const elapsed = Date.now() - started;
    assert.deepEqual(result, { toast: 'Сохранено', refresh: true });
    assert.ok(elapsed < 800, `saveOps must not await reconcile (took ${elapsed}ms)`);
    assert.equal(settings.calls.length, 1);
    assert.deepEqual(settings.calls[0].ops, [{ op: 'unset', path: ['servers', 'slow_stop'] }]);
    // Reconcile дорабатывает в фоне: dispose ждёт завершения текущей HTTP-пробы.
    await sleep(1700);
    assert.equal(volatile.get().slow_stop, undefined);
    assert.equal(stub.records.length, 0);
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await blackhole.close();
  }
});

test('settings namespace comes from ctx.fiber.entry.options.id, with fallback and unavailable cases', async () => {
  const target = await startHttpServer('ns-target');
  const stub = createStubContext({ withDshGo: true });
  stub.ctx.fiber = { entry: { options: { id: 'custom-ns' } } };
  const volatile = createVolatileConfig({
    srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    const settings = attachSettingsStub(stub, volatile);
    const def = stub.panels.find((item) => item.id === 'mcp-hub')?.def;
    assert.ok(def, 'panel must be registered');
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'srv registration' });
    const values = { name: 'ns_srv', type: 'direct', address: `${target.url}ns` };
    const saved = await def.actions.addServer({}, { locale: 'ru-RU', value: { submitted: true, values } });
    assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
    assert.equal(settings.calls.length, 1);
    assert.equal(settings.calls[0].ns, 'custom-ns');
    await waitFor(() => stub.registeredUrls().length === 2, { label: 'new server registered', timeout: 8000 });

    // fiber есть, но entry id отсутствует → saveOps unavailable → тост «Настройки недоступны»
    stub.ctx.fiber = { entry: { options: {} } };
    const unavailable = await def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { name: 'ns_srv2', type: 'direct', address: `${target.url}ns2` } },
    });
    assert.deepEqual(unavailable, { toast: 'Настройки недоступны' });
    assert.equal(settings.calls.length, 1);

    // settings.mutate: «No configurable plugin entry» → unavailable (тост «Настройки недоступны»)
    stub.ctx.fiber = { entry: { options: { id: 'custom-ns' } } };
    const originalMutate = settings.mutate;
    settings.mutate = async () => {
      throw new Error('No configurable plugin entry "custom-ns"');
    };
    const noEntry = await def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { name: 'ns_srv3', type: 'direct', address: `${target.url}ns3` } },
    });
    assert.deepEqual(noEntry, { toast: 'Настройки недоступны' });
    settings.mutate = originalMutate;
    assert.equal(stub.logs.error.length, 0, `unexpected errors: ${stub.logs.error.join(' | ')}`);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('apply creates the built-in MCP manager on a Cordis-like context without mcpManager', async () => {
  const provided = new Map();
  const effects = [];
  const logs = { info: [], warn: [], error: [] };
  const ctx = {
    reflect: {
      provide(name, value) {
        provided.set(name, value);
        return () => {};
      },
    },
    logger: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
      debug: () => {},
    },
    parallel: async () => {},
    get: (name) => provided.get(name),
    provide() {},
    plugin() {},
    on() {
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      const disposer = async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
      effects.push(disposer);
      return disposer;
    },
  };
  try {
    assert.doesNotThrow(() => apply(ctx, { servers: {} }));
    const manager = provided.get('mcpManager');
    assert.ok(manager, 'mcpManager service must be provided by the plugin');
    assert.equal(manager.name, 'mcpManager');
    assert.equal(typeof manager.register, 'function');
    assert.equal(typeof manager.restart, 'function');
    assert.equal(provided.has('mcpClientHost'), true);
    assert.deepEqual(manager.list(), []);
    const hub = provided.get('mcpHub');
    assert.ok(hub, 'mcpHub web service must be provided by the plugin');
    assert.equal(hub.name, 'mcpHub');
    assert.equal(typeof hub.snapshot, 'function');
    assert.equal(typeof hub.config, 'function');
    assert.equal(typeof hub.action, 'function');
    assert.deepEqual(hub.snapshot(), { servers: [], info: { configured: 0, invalid: 0 } });
    assert.deepEqual(hub.config(), { servers: [] });
    assert.deepEqual(logs.error, []);
  } finally {
    for (const dispose of effects.reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await dispose();
    }
  }
  const manager = provided.get('mcpManager');
  await assert.rejects(() => manager.restart('after-dispose'), /manager is disposed/);
  assert.deepEqual(logs.error, []);
});

test('mcp.oauth is validated as an object and passed to the register entry', async () => {
  const target = await startHttpServer('oauth-entry-target');
  const stub = createStubContext({ withDshGo: true });
  const volatile = createVolatileConfig({
    oauth_srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
      mcp: { oauth: { credentialKey: 'mcp/oauth-entry', clientId: 'cid' } },
    },
  });
  try {
    apply(stub.ctx, { servers: volatile.config.servers });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'oauth server registration', timeout: 8000 });
    const entry = stub.records[0].entry;
    assert.deepEqual(entry.oauth, { credentialKey: 'mcp/oauth-entry', clientId: 'cid' });
    assert.equal(entry.transport, 'streamable-http');
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }

  // не-объект mcp.oauth → ошибка валидации сервера, рантайм не стартует
  const badStub = createStubContext();
  try {
    apply(badStub.ctx, createVolatileConfig({
      bad_oauth: {
        upstreams: [{ name: 'u', type: 'direct', url: 'http://127.0.0.1:1/' }],
        mcp: { oauth: 'nope' },
      },
    }).config);
    await waitFor(
      () => badStub.logs.error.some((line) => line.includes('mcp.oauth') && line.includes('must be an object')),
      { label: 'oauth validation error' },
    );
    assert.equal(badStub.records.length, 0);
  } finally {
    await badStub.dispose();
  }
});

test('runtime registers through ctx.get("mcpManager") when the service is not a property', async () => {
  const target = await startHttpServer('get-only-manager');
  const stub = createStubContext({ withDshGo: false });
  const manager = stub.ctx.mcpManager;
  // Свойство недоступно (как без inject в Cordis), сервис виден только через get().
  Object.defineProperty(stub.ctx, 'mcpManager', {
    configurable: true,
    get() {
      throw new Error('cannot get property "mcpManager" without inject');
    },
  });
  stub.ctx.get = (name) => (name === 'mcpManager' ? manager : undefined);
  const volatile = createVolatileConfig({
    srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  try {
    assert.throws(() => stub.ctx.mcpManager, /without inject/);
    apply(stub.ctx, { servers: volatile.config.servers });
    await waitFor(() => stub.registeredUrls().length === 1, { label: 'get-only manager registration', timeout: 8000 });
    assert.equal(stub.registeredUrls()[0], target.url);
    await stub.dispose();
  } finally {
    await stub.dispose();
    await target.close();
  }
});

test('internal/service: when mcpManager disappears, the plugin creates its own and recreates runtimes', async () => {
  const target = await startHttpServer('service-change-target');
  const provided = new Map();
  const effects = [];
  const logs = { info: [], warn: [], error: [] };
  const listeners = new Map();
  const foreignRegistrations = [];
  const foreign = {
    register(name, entry) {
      const record = { name, entry, disposed: false };
      foreignRegistrations.push(record);
      return () => {
        if (record.disposed) return;
        record.disposed = true;
      };
    },
    async restart() {},
    list() {
      return [];
    },
  };
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  const ctx = {
    reflect: {
      provide(name, value) {
        provided.set(name, value);
        ctx[name] = value;
        return () => {};
      },
    },
    logger: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
      debug: () => {},
    },
    parallel: async () => {},
    get(name) {
      if (name === 'mcpManager' && !provided.has('mcpManager')) return foreign;
      return provided.get(name);
    },
    provide() {},
    plugin() {},
    effect(fn) {
      const cleanup = fn();
      const disposer = async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
      effects.push(disposer);
      return disposer;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
  };
  const volatile = createVolatileConfig({
    srv: {
      probeTimeoutMs: 300,
      healthCheckIntervalMs: 100,
      returnToPreferred: false,
      upstreams: [{ name: 'u', type: 'direct', url: target.url }],
    },
  });
  try {
    apply(ctx, { servers: volatile.config.servers });
    await waitFor(() => foreignRegistrations.length === 1, { label: 'foreign manager registration', timeout: 8000 });
    assert.equal(provided.has('mcpManager'), false, 'no own manager while an external one exists');
    assert.equal(foreignRegistrations[0].disposed, false);

    // Внешний менеджер исчез (отключён/выгружен) → создаётся свой, рантаймы пересоздаются.
    emit('internal/service', 'mcpManager', undefined);
    const manager = provided.get('mcpManager');
    assert.ok(manager, 'built-in manager must be created after mcpManager disappeared');
    await waitFor(() => foreignRegistrations[0].disposed === true, { label: 'old foreign registration released' });
    await waitFor(
      () => manager.list().some((view) => view.name === 'srv' && view.configured === true),
      { label: 'server registered in the built-in manager', timeout: 8000 },
    );
  } finally {
    for (const dispose of effects.reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await dispose();
    }
    await target.close();
  }
});

test('failure to create the built-in manager logs a clear message and does not retry forever', async () => {
  const logs = { info: [], warn: [], error: [] };
  const listeners = new Map();
  const effects = [];
  const provided = new Map();
  let failProvide = false;
  const foreign = {
    register: () => () => {},
    async restart() {},
    list: () => [],
  };
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
  };
  const ctx = {
    reflect: {
      provide(name, value) {
        if (failProvide && name === 'mcpManager') {
          throw new Error('service "mcpManager" has been registered at <old>');
        }
        provided.set(name, value);
        ctx[name] = value;
        return () => {};
      },
    },
    logger: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error: (message) => logs.error.push(String(message)),
      debug: () => {},
    },
    parallel: async () => {},
    get(name) {
      if (name === 'mcpManager' && !provided.has('mcpManager')) return foreign;
      return provided.get(name);
    },
    provide() {},
    plugin() {},
    effect(fn) {
      const cleanup = fn();
      const disposer = async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
      effects.push(disposer);
      return disposer;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
  };
  try {
    apply(ctx, { servers: {} });
    failProvide = true;
    emit('internal/service', 'mcpManager', undefined);
    assert.ok(
      logs.error.some((line) => line.includes('cannot create the built-in MCP manager')
        && line.includes('disable the old mcp-manager or restart the engine')),
      `unexpected errors: ${logs.error.join(' | ')}`,
    );
    const errorCount = logs.error.length;
    emit('internal/service', 'mcpManager', undefined);
    assert.equal(logs.error.length, errorCount, 'creation must not be retried in a loop');
  } finally {
    for (const dispose of effects.reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await dispose();
    }
  }
});

test('buildSshArgs: order, defaults, overrides and IdentitiesOnly', () => {
  const { buildSshArgs, expandHome } = _internals;

  const args = buildSshArgs(
    {
      ssh: {
        host: 'example.com',
        user: 'alice',
        port: 2200,
        identityFile: '~/.ssh/id_ed25519',
        options: { ServerAliveInterval: 30, IdentitiesOnly: 'no' },
        extraArgs: ['-4'],
      },
      remoteHost: '198.51.100.5',
      remotePort: 8080,
    },
    { localPort: 4567, probeTimeoutMs: 2500 },
  );

  assert.deepEqual(args.slice(0, 4), ['-N', '-T', '-L', '127.0.0.1:4567:198.51.100.5:8080']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.ok(args.includes('ServerAliveInterval=30'));
  assert.ok(!args.includes('ServerAliveInterval=15'));
  assert.ok(args.includes('ServerAliveCountMax=3'));
  assert.ok(args.includes('StrictHostKeyChecking=accept-new'));
  assert.ok(args.includes('ConnectTimeout=3'));
  assert.ok(args.includes('ControlMaster=no'));
  assert.ok(args.includes('IdentitiesOnly=no'));
  assert.ok(!args.includes('IdentitiesOnly=yes'));

  const pIndex = args.indexOf('-p');
  const iIndex = args.indexOf('-i');
  const lIndex = args.indexOf('-l');
  const extraIndex = args.indexOf('-4');
  const hostIndex = args.length - 1;
  assert.equal(args[pIndex + 1], '2200');
  assert.equal(args[iIndex + 1], path.join(os.homedir(), '.ssh/id_ed25519'));
  assert.equal(args[lIndex + 1], 'alice');
  assert.ok(pIndex < iIndex);
  assert.ok(iIndex < lIndex);
  assert.ok(lIndex < extraIndex);
  assert.ok(extraIndex < hostIndex);
  assert.equal(args[hostIndex], 'example.com');
  const optionIndexes = args.map((arg, index) => (arg === '-o' ? index : -1)).filter((index) => index >= 0);
  assert.ok(optionIndexes.length > 0);
  assert.ok(optionIndexes.every((index) => index < pIndex));

  const minimal = buildSshArgs(
    { ssh: { host: 'h.example', identityFile: '/keys/id' }, remoteHost: 'r.example', remotePort: 7333 },
    { localPort: 1000, probeTimeoutMs: 1000 },
  );
  assert.deepEqual(minimal.slice(0, 4), ['-N', '-T', '-L', '127.0.0.1:1000:r.example:7333']);
  assert.ok(minimal.includes('ConnectTimeout=1'));
  const minimalI = minimal.indexOf('-i');
  assert.equal(minimal[minimalI + 1], '/keys/id');
  assert.equal(minimal[minimalI + 2], '-o');
  assert.equal(minimal[minimalI + 3], 'IdentitiesOnly=yes');
  assert.ok(!minimal.includes('-p'));
  assert.ok(!minimal.includes('-l'));
  assert.equal(minimal[minimal.length - 1], 'h.example');

  const noIdentity = buildSshArgs(
    { ssh: { host: 'h.example' }, remoteHost: 'r.example', remotePort: 7333 },
    { localPort: 1001, probeTimeoutMs: 1000 },
  );
  assert.ok(!noIdentity.includes('-i'));
  assert.ok(!noIdentity.includes('IdentitiesOnly=yes'));
  assert.ok(noIdentity.includes('ConnectTimeout=1'));
  assert.deepEqual(noIdentity.slice(0, 4), ['-N', '-T', '-L', '127.0.0.1:1001:r.example:7333']);
  assert.equal(noIdentity[noIdentity.length - 1], 'h.example');

  assert.equal(expandHome('~'), os.homedir());
  assert.equal(expandHome('~/keys/id'), path.join(os.homedir(), 'keys/id'));
  assert.equal(expandHome('/abs/key'), '/abs/key');
  assert.equal(_internals.resolveUrlPath(undefined, undefined), '/');
  assert.equal(_internals.resolveUrlPath('mcp', undefined), '/mcp');
  assert.equal(_internals.resolveUrlPath(undefined, '/srv'), '/srv');
  assert.equal(_internals.resolveUrlPath('/up', '/srv'), '/up');
});
