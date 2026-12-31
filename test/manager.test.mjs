import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  McpManager,
  ManagerCore,
  createManagerCore,
  ServerEntrySchema,
  deepEqualJson,
} from '../manager.js';
import { TYPERT } from '../typert.host.js';

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Cordis-подобный контекст-владелец: effect() запоминает cleanup, parallel() — события. */
function createFakeOwnerCtx() {
  const effects = [];
  const ctx = {
    effects,
    effect(fn, label) {
      const cleanup = fn();
      const disposer = async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
      effects.push({ disposer, label });
      return disposer;
    },
    get() {
      return undefined;
    },
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    async parallel() {},
  };
  return ctx;
}

/**
 * Fake McpClientHost: validate/mount/probe/authorization с управляемыми cell и ready.
 */
function createFakeHost() {
  const calls = {
    validated: [],
    mounted: [],
    probes: [],
    authorizations: [],
  };

  const host = {
    calls,
    autoReady: true,
    probeResult: { ok: true, serverInfo: { name: 'fake', version: '1' }, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: true },
    disposeResult: { closeConfirmed: true },

    validate(input, path) {
      const where = path.join('.');
      calls.validated.push({ input: JSON.parse(JSON.stringify(input)), path: [...path] });
      if (typeof input.serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(input.serverName)) {
        throw new Error(`${where}: server name must match /^[A-Za-z0-9_-]{1,32}$/`);
      }
      if (input.transport === 'stdio') {
        if (!input.command) throw new Error(`${where}: a stdio server requires "command"`);
      } else if (!input.url) {
        throw new Error(`${where}: a streamable-http server requires "url"`);
      }
      return {
        ...input,
        closeTimeoutMs: input.closeTimeoutMs ?? 5000,
        toolCallTimeoutMs: input.toolCallTimeoutMs ?? 60000,
        startupTimeoutMs: input.startupTimeoutMs ?? 30000,
        toolLoading: input.toolLoading ?? 'eager',
      };
    },

    mount(config) {
      let current = { state: 'connecting', attempt: 0 };
      const listeners = new Set();
      const cell = {
        current: () => current,
        onChange: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        publish: (next) => {
          current = next;
          for (const fn of [...listeners]) fn();
        },
        closure: () => ({ closeConfirmed: true }),
      };
      let resolveReady;
      let rejectReady;
      const instance = {
        config,
        cell,
        disposed: false,
        disposeCalls: 0,
        ready: new Promise((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        }),
        resolveReady: () => resolveReady(cell),
        rejectReady: (error) => rejectReady(error),
        dispose: async () => {
          instance.disposeCalls += 1;
          instance.disposed = true;
          return host.disposeResult;
        },
      };
      calls.mounted.push(instance);
      if (host.autoReady) queueMicrotask(() => instance.resolveReady());
      return instance;
    },

    probe(config, options) {
      calls.probes.push({ config, options });
      return Promise.resolve(host.probeResult);
    },

    authorization(config, changed) {
      const owner = {
        config,
        changed,
        retired: false,
        startCalls: 0,
        cancelCalls: [],
        disposeCalls: 0,
        currentAttempt: undefined,
        current() {
          return owner.currentAttempt;
        },
        async start() {
          owner.startCalls += 1;
          owner.currentAttempt = { id: `attempt-${owner.startCalls}`, phase: 'waiting-browser', authorizationUrl: 'https://auth.example/' };
          changed();
          return owner.currentAttempt;
        },
        async cancel(id) {
          owner.cancelCalls.push(id);
        },
        retire() {
          owner.retired = true;
        },
        async dispose() {
          owner.disposeCalls += 1;
          return { closeConfirmed: true };
        },
      };
      calls.authorizations.push(owner);
      return owner;
    },
  };
  return host;
}

test('ServerEntrySchema defaults and deepEqualJson', () => {
  const resolved = ServerEntrySchema({ transport: 'streamable-http', url: 'http://x/' });
  assert.equal(resolved.command, '');
  assert.deepEqual(resolved.args, []);
  assert.deepEqual(resolved.env, {});
  assert.equal(resolved.cwd, '');
  assert.deepEqual(resolved.headers, {});
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.startupTimeoutMs, 30000);
  assert.equal(resolved.toolLoading, 'eager');
  assert.equal(resolved.oauth, undefined);
  assert.equal(resolved.reconnect, undefined);
  assert.throws(() => ServerEntrySchema({ url: 'http://x/' }));
  assert.throws(() => ServerEntrySchema({ transport: 'ftp' }));

  assert.equal(deepEqualJson({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(deepEqualJson({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(deepEqualJson({ a: 1 }, { a: 2 }), false);
  assert.equal(deepEqualJson([1, 2], [1, 2, 3]), false);
  assert.equal(deepEqualJson(null, {}), false);
});

test('register validates with host.validate, mounts, publishes status and unregisters', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const events = [];
  const core = createManagerCore({
    host,
    ctx,
    emitStatus: (name, status) => events.push([name, JSON.parse(JSON.stringify(status))]),
  });

  const dispose = core.register('srv1', {
    transport: 'streamable-http',
    url: 'http://127.0.0.1:1/mcp',
    headers: { 'X-Test': '1' },
  });
  assert.equal(typeof dispose, 'function');
  assert.equal(host.calls.validated.length, 1);
  assert.deepEqual(host.calls.validated[0].path, ['servers', 'srv1']);
  assert.deepEqual(host.calls.validated[0].input, {
    transport: 'streamable-http',
    serverName: 'srv1',
    url: 'http://127.0.0.1:1/mcp',
    headers: { 'X-Test': '1' },
    failOnStartupError: false,
    expandTemplates: true,
    startupTimeoutMs: 30000,
    toolLoading: 'eager',
  });

  await settle();
  assert.equal(host.calls.mounted.length, 1);
  assert.deepEqual(events.map(([, status]) => status.state), ['connecting']);
  assert.deepEqual(core.list().map((view) => [view.name, view.configured, view.status]), [
    ['srv1', true, { state: 'connecting', attempt: 0 }],
  ]);

  const instance = host.calls.mounted[0];
  instance.cell.publish({ state: 'connected', toolCount: 3, connectedAt: 10 });
  await settle();
  assert.deepEqual(events.at(-1), ['srv1', { state: 'connected', toolCount: 3, connectedAt: 10 }]);
  assert.equal(core.list()[0].status.state, 'connected');

  // дубль имени
  assert.throws(
    () => core.register('srv1', { transport: 'streamable-http', url: 'http://127.0.0.1:2/' }),
    /already configured or registered/,
  );
  assert.equal(host.calls.mounted.length, 1);

  // disposer снимает регистрацию и гасит инстанс
  dispose();
  await settle();
  assert.equal(instance.disposed, true);
  assert.deepEqual(core.list(), []);
  await core.dispose();
});

test('register rejects invalid entries with path-qualified errors', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx });

  assert.throws(() => core.register('bad', { transport: 'ftp' }));
  assert.throws(
    () => core.register('stdio_bad', { transport: 'stdio' }),
    /servers\.stdio_bad: a stdio server requires "command"/,
  );
  assert.throws(
    () => core.register('http_bad', { transport: 'streamable-http' }),
    /servers\.http_bad: a streamable-http server requires "url"/,
  );
  assert.throws(
    () => core.register('stdio_cross', { transport: 'stdio', command: 'echo', url: 'http://x/' }),
    /"url" is not a stdio field/,
  );
  assert.throws(
    () => core.register('http_cross', { transport: 'streamable-http', url: 'http://x/', command: 'echo' }),
    /"command" is not a streamable-http field/,
  );
  assert.throws(
    () => core.register('bad name', { transport: 'streamable-http', url: 'http://x/' }),
    /servers\.bad name: server name must match/,
  );
  assert.throws(
    () => core.register('oauth_stdio', { transport: 'stdio', command: 'echo', oauth: { credentialKey: 'mcp/one' } }),
    /OAuth requires streamable-http/,
  );
  assert.throws(
    () => core.register('oauth_bad', { transport: 'streamable-http', url: 'http://x/', oauth: { credentialKey: 'bad' } }),
    /servers\.oauth_bad\.oauth\.credentialKey/,
  );

  const kept = core.register('oauth1', {
    transport: 'streamable-http',
    url: 'http://x/',
    oauth: { credentialKey: 'mcp/one', clientId: 'cid' },
  });
  assert.throws(
    () => core.register('oauth2', { transport: 'streamable-http', url: 'http://y/', oauth: { credentialKey: 'mcp/one' } }),
    /OAuth credentialKey is already assigned to another server/,
  );
  await settle();
  assert.equal(core.list().length, 1);
  assert.equal(core.list()[0].name, 'oauth1');
  kept();
  await settle();
  await core.dispose();
});

test('registration is owned by the caller context effect', async () => {
  const host = createFakeHost();
  const owner = createFakeOwnerCtx();
  const caller = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx: owner });

  core.register('srv', { transport: 'streamable-http', url: 'http://x/' }, caller);
  assert.equal(caller.effects.length, 1);
  assert.equal(caller.effects[0].label, 'mcpManager.register()');
  assert.equal(owner.effects.length, 0);

  await settle();
  assert.equal(host.calls.mounted.length, 1);
  const instance = host.calls.mounted[0];

  // «выгрузка» плагина-владельца регистрации — cleanup его эффекта
  await caller.effects[0].disposer();
  await settle();
  assert.equal(instance.disposed, true);
  assert.deepEqual(core.list(), []);
  await core.dispose();
});

test('restart unmounts the old instance and mounts a fresh one; unknown/disposed throw', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const events = [];
  const core = createManagerCore({
    host,
    ctx,
    emitStatus: (name, status) => events.push([name, JSON.parse(JSON.stringify(status))]),
  });
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  await settle();
  assert.equal(host.calls.mounted.length, 1);
  const first = host.calls.mounted[0];
  first.cell.publish({ state: 'connected', toolCount: 1, connectedAt: 1 });
  await settle();
  assert.equal(core.list()[0].status.state, 'connected');

  await core.restart('srv');
  await settle();
  assert.equal(first.disposeCalls, 1);
  assert.equal(host.calls.mounted.length, 2);
  const second = host.calls.mounted[1];
  assert.notEqual(second, first);
  assert.deepEqual(core.list().map((view) => view.status), [{ state: 'connecting', attempt: 0 }]);

  await assert.rejects(() => core.restart('nope'), /unknown server "nope"/);
  await core.dispose();
  await assert.rejects(() => core.restart('srv'), /manager is disposed/);
});

test('probe uses host.probe with a combined signal and reports cleanup failure', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx });
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  await settle();

  await assert.rejects(() => core.probe('nope'), /unknown server "nope"/);

  const controller = new AbortController();
  const result = await core.probe('srv', { timeoutMs: 100, signal: controller.signal });
  assert.equal(result.ok, true);
  assert.equal(host.calls.probes.length, 1);
  assert.equal(host.calls.probes[0].config.serverName, 'srv');
  assert.equal(host.calls.probes[0].options.timeoutMs, 100);
  assert.ok(host.calls.probes[0].options.signal instanceof AbortSignal);
  assert.equal(host.calls.probes[0].options.signal.aborted, false);

  // незавершённая очистка пробы → failed/cleanup и блокировка замены
  host.probeResult = {
    ok: true,
    toolNames: [],
    truncated: false,
    durationMs: 1,
    closeConfirmed: false,
    cleanupError: 'probe cleanup boom',
  };
  const bad = await core.probe('srv');
  assert.equal(bad.closeConfirmed, false);
  let view = core.list()[0];
  assert.equal(view.status.state, 'failed');
  assert.equal(view.status.reason, 'cleanup');
  assert.equal(view.status.result.closeConfirmed, false);
  assert.equal(view.status.result.cleanupError, 'probe cleanup boom');
  await assert.rejects(() => core.probe('srv'), /cleanup for "srv" is incomplete; restart the Host/);
  await assert.rejects(() => core.restart('srv'), /cleanup for "srv" is incomplete; restart the Host/);
  await core.dispose();
});

test('watch streams coalesced lists and whenSettled waits for first attempts', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx });

  const ac = new AbortController();
  const iterator = core.watch(ac.signal)[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.deepEqual(first.value, []);
  const nextPromise = iterator.next();
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  const second = await nextPromise;
  assert.equal(second.value.length, 1);
  assert.equal(second.value[0].name, 'srv');
  assert.deepEqual(second.value[0].status, { state: 'connecting', attempt: 0 });
  ac.abort();
  const done = await iterator.next();
  assert.equal(done.done, true);

  await settle();
  const instance = host.calls.mounted[0];
  const settledPromise = core.whenSettled(new AbortController().signal);
  instance.cell.publish({ state: 'connected', toolCount: 1, connectedAt: 1 });
  await settle();
  assert.deepEqual(await settledPromise, []);

  // новый сервер в первой попытке: отмена whenSettled возвращает его имя
  core.register('srv2', { transport: 'streamable-http', url: 'http://y/' });
  const cancel = new AbortController();
  const waiting = core.whenSettled(cancel.signal);
  cancel.abort();
  assert.deepEqual(await waiting, ['srv2']);
  await core.dispose();
});

test('OAuth: authorization owner, list view, cancel and signOut', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const deleted = [];
  const credentials = {
    async deleteRecord(key) {
      deleted.push(key);
    },
  };
  const core = createManagerCore({
    host,
    ctx,
    getCredentials: () => credentials,
  });
  core.register('oauth_srv', {
    transport: 'streamable-http',
    url: 'http://x/',
    oauth: { credentialKey: 'mcp/oauth1', clientId: 'cid' },
  });
  core.register('plain_srv', { transport: 'streamable-http', url: 'http://y/' });
  await settle();

  await assert.rejects(() => core.startAuthorization('plain_srv'), /OAuth is not configured for this server/);
  await assert.rejects(() => core.signOut('plain_srv'), /OAuth is not configured for this server/);

  const attempt = await core.startAuthorization('oauth_srv');
  assert.equal(attempt.id, 'attempt-1');
  assert.equal(host.calls.authorizations.length, 1);
  const owner = host.calls.authorizations[0];
  assert.equal(owner.config.oauth.credentialKey, 'mcp/oauth1');
  const view = core.list().find((entry) => entry.name === 'oauth_srv');
  assert.equal(view.authorization.id, 'attempt-1');
  assert.equal(view.authorization.phase, 'waiting-browser');

  // повторный startAuthorization переиспользует владельца
  await core.startAuthorization('oauth_srv');
  assert.equal(host.calls.authorizations.length, 1);
  assert.equal(owner.startCalls, 2);

  await core.cancelAuthorization('oauth_srv', 'attempt-1');
  assert.deepEqual(owner.cancelCalls, ['attempt-1']);

  const before = host.calls.mounted.find((instance) => instance.config.serverName === 'oauth_srv');
  await core.signOut('oauth_srv');
  await settle();
  assert.equal(before.disposeCalls, 1);
  assert.equal(owner.disposeCalls, 1);
  assert.deepEqual(deleted, ['mcp/oauth1']);
  const mountsAfter = host.calls.mounted.filter((instance) => instance.config.serverName === 'oauth_srv');
  assert.equal(mountsAfter.length, 2, 'server remounted after sign-out');
  await core.dispose();

  // без credentials provider signOut отказывает понятной ошибкой
  const host2 = createFakeHost();
  const core2 = createManagerCore({ host: host2, ctx: createFakeOwnerCtx(), getCredentials: () => undefined });
  core2.register('o', { transport: 'streamable-http', url: 'http://x/', oauth: { credentialKey: 'mcp/o' } });
  await settle();
  await assert.rejects(() => core2.signOut('o'), /OAuth requires a credentials provider/);
  await core2.dispose();
});

test('dispose retires instances, ends watch and refuses new operations', async () => {
  const host = createFakeHost();
  const ctx = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx });
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  await settle();
  const instance = host.calls.mounted[0];
  const iterator = core.watch(new AbortController().signal)[Symbol.asyncIterator]();
  await iterator.next();

  await core.dispose();
  assert.equal(instance.disposed, true);
  assert.deepEqual(core.list(), []);
  const done = await iterator.next();
  assert.equal(done.done, true, 'watch ends when the manager is disposed');
  assert.throws(
    () => core.register('late', { transport: 'streamable-http', url: 'http://late/' }),
    /manager is disposed/,
  );
  await assert.rejects(() => core.restart('srv'), /manager is disposed/);
});

test('failed instance startup is reported as failed/load with confirmed cleanup', async () => {
  const host = createFakeHost();
  host.autoReady = false;
  const ctx = createFakeOwnerCtx();
  const events = [];
  const core = createManagerCore({
    host,
    ctx,
    emitStatus: (name, status) => events.push([name, JSON.parse(JSON.stringify(status))]),
  });
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  await settle();
  assert.equal(host.calls.mounted.length, 1);
  const instance = host.calls.mounted[0];
  instance.rejectReady(new Error('load boom'));
  await settle();
  const view = core.list()[0];
  assert.deepEqual(view.status, { state: 'failed', reason: 'load', lastError: 'Error: load boom' });
  assert.equal(instance.disposeCalls, 1);
  assert.ok(events.some(([, status]) => status.state === 'failed' && status.reason === 'load'));
  await core.dispose();
});

test('incomplete cleanup on unmount is retained and blocks replacement', async () => {
  const host = createFakeHost();
  host.autoReady = false;
  host.disposeResult = { closeConfirmed: false, cleanupError: 'cleanup boom' };
  const ctx = createFakeOwnerCtx();
  const core = createManagerCore({ host, ctx });
  core.register('srv', { transport: 'streamable-http', url: 'http://x/' });
  await settle();
  const instance = host.calls.mounted[0];
  instance.rejectReady(new Error('load boom'));
  await settle();

  const view = core.list()[0];
  assert.equal(view.configured, true);
  assert.equal(view.status.state, 'failed');
  assert.equal(view.status.reason, 'cleanup');
  assert.equal(view.status.result.closeConfirmed, false);
  assert.equal(view.status.result.cleanupError, 'cleanup boom');
  await assert.rejects(() => core.restart('srv'), /cleanup for "srv" is incomplete; restart the Host/);
  await core.dispose();
});

test('McpManager wrapper: service binding, API surface and remote markers', async () => {
  const provided = new Map();
  const effects = [];
  const ctx = {
    reflect: {
      provide(name, value) {
        provided.set(name, value);
        return () => {};
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    parallel: async () => {},
    get: () => undefined,
    effect(fn) {
      const cleanup = fn();
      const disposer = async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
      effects.push(disposer);
      return disposer;
    },
    provide() {},
    plugin() {},
  };
  const manager = new McpManager(ctx);
  try {
    assert.equal(provided.get('mcpManager'), manager);
    assert.equal(provided.has('mcpClientHost'), true);
    assert.equal(manager.name, 'mcpManager');
    assert.equal(manager.typertRemote.serviceKey, 'mcpManager');
    assert.equal(manager.typertRemote.namespace, 'mcpManager');
    for (const method of ['register', 'list', 'watch', 'whenSettled', 'restart', 'probeFromClient', 'probe', 'startAuthorization', 'cancelAuthorization', 'signOut', 'dispose']) {
      assert.equal(typeof manager[method], 'function', method);
    }
    assert.equal(McpManager.prototype.watch.constructor.name, 'AsyncGeneratorFunction');
    assert.deepEqual(manager.list(), []);

    // Remote-маркеры лежат на прототипе (gateway читает их без декораторов)
    const descriptor = Object.getOwnPropertyDescriptor(McpManager.prototype, REMOTE_METHODS_KEY);
    assert.ok(descriptor, 'remote-methods descriptor exists');
    assert.equal(descriptor.configurable, true);
    assert.equal(descriptor.value.version, 1);
    assert.deepEqual(descriptor.value.methods, [
      { method: 'watch', mode: 'stream', invocation: { kind: 'direct' } },
      { method: 'restart', invocation: { kind: 'direct' } },
      { method: 'probeFromClient', exportName: 'probe', invocation: { kind: 'direct' } },
    ]);
    // SRC-режим gateway читает имена параметров из исходника метода
    assert.match(String(McpManager.prototype.watch), /watch\(signal\)/);
    assert.match(String(McpManager.prototype.restart), /restart\(name\)/);
    assert.match(String(McpManager.prototype.probeFromClient), /probeFromClient\(name, signal\)/);
  } finally {
    await manager.dispose();
  }
});

test('ManagerCore is exported and instance of createManagerCore', () => {
  const host = createFakeHost();
  const core = createManagerCore({ host, ctx: createFakeOwnerCtx() });
  assert.ok(core instanceof ManagerCore);
});

test('typert.host.js: strict manifest is owned by @sh4de/dsh-mcp-hub and exports manager endpoints', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./typert'], './typert.host.js');
  assert.equal(pkg.files.includes('typert.host.js'), true);
  assert.equal(pkg.dependencies.zod, '4.6.6');

  assert.equal(TYPERT.package, '@sh4de/dsh-mcp-hub');
  assert.equal(TYPERT.face, 'host');
  assert.deepEqual(TYPERT.schemas, []);
  // В манифесте также есть mcpHub/* для веб-секции; здесь проверяем manager-эндпоинты.
  const invocations = TYPERT.invocations.filter((descriptor) => descriptor.namespace === 'mcpManager');
  assert.deepEqual(
    invocations.map((descriptor) => `${descriptor.namespace}/${descriptor.method}`),
    ['mcpManager/probe', 'mcpManager/restart', 'mcpManager/watch'],
  );
  for (const descriptor of invocations) {
    assert.equal(descriptor.id.startsWith('@sh4de/dsh-mcp-hub#'), true, descriptor.id);
    assert.equal(descriptor.service, 'mcpManager');
    assert.equal(descriptor.invocation.kind, 'direct');
    assert.equal(descriptor.result.mode, 'strict');
    assert.equal(typeof descriptor.result.create, 'function');
    assert.equal(String(descriptor.result.typeSymbol).includes('@deepseek-ai/dsh-mcp-manager'), false);
  }
  const byEndpoint = Object.fromEntries(
    invocations.map((descriptor) => [`${descriptor.namespace}/${descriptor.method}`, descriptor]),
  );
  assert.equal(byEndpoint['mcpManager/probe'].implementation, 'probeFromClient');
  assert.deepEqual(byEndpoint['mcpManager/probe'].cancellation, { parameter: 'signal' });
  assert.equal(byEndpoint['mcpManager/probe'].parameters[0].wire, 'name');
  assert.equal(byEndpoint['mcpManager/probe'].parameters[0].codec.mode, 'strict');
  assert.equal(byEndpoint['mcpManager/probe'].parameters[0].strictCodec.mode, 'strict');
  assert.equal(byEndpoint['mcpManager/restart'].parameters[0].wire, 'name');
  assert.equal(byEndpoint['mcpManager/watch'].mode, 'stream');
  assert.deepEqual(byEndpoint['mcpManager/watch'].cancellation, { parameter: 'signal' });
  assert.equal(byEndpoint['mcpManager/watch'].result.mode, 'strict');
  assert.equal(TYPERT.model.services[0].key, 'mcpManager');
  assert.equal(
    TYPERT.model.events.some((event) => event.name === 'mcp-manager/status' && event.mode === 'parallel'),
    true,
  );
});
