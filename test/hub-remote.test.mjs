import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HubCore,
  createHubCore,
  McpHub,
  MCP_HUB_REMOTE_METHODS,
  safeOrigin,
  safeSshDetail,
} from '../hub-remote.js';
import { TYPERT } from '../typert.host.js';

const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function setAtPath(root, keys, value) {
  if (keys.length === 0) return cloneJson(value);
  const [head, ...rest] = keys;
  if (Array.isArray(root)) {
    const copy = root.slice();
    const index = Number(head);
    copy[index] = setAtPath(copy[index], rest, value);
    return copy;
  }
  const base = root !== null && typeof root === 'object' ? { ...root } : {};
  base[head] = setAtPath(base[head], rest, value);
  return base;
}

function unsetAtPath(root, keys) {
  if (keys.length === 0) return undefined;
  if (root === null || typeof root !== 'object') return root;
  const [head, ...rest] = keys;
  if (Array.isArray(root)) {
    const copy = root.slice();
    const index = Number(head);
    if (rest.length === 0) {
      copy.splice(index, 1);
      return copy;
    }
    copy[index] = unsetAtPath(copy[index], rest);
    return copy;
  }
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
    if (op.op === 'set') current = setAtPath(current, op.path, op.value);
    else if (op.op === 'unset') current = unsetAtPath(current, op.path);
    else throw new Error(`unexpected op ${op.op}`);
  }
  return current;
}

function createFakeEditor(initialServers) {
  const state = {
    servers: cloneJson(initialServers),
    saves: [],
    unavailable: false,
    failWith: null,
    throwWith: null,
    getError: null,
  };
  return {
    state,
    editor: {
      getServers() {
        if (state.getError) throw new Error(state.getError);
        return cloneJson(state.servers);
      },
      async saveOps(ops) {
        state.saves.push(cloneJson(ops));
        if (state.unavailable) return { ok: false, error: 'unavailable' };
        if (state.failWith) return { ok: false, error: state.failWith };
        if (state.throwWith) throw new Error(state.throwWith);
        // ops-пути начинаются с ['servers', ...] (как у settings.mutate) — применяем к корню.
        const root = applySettingsOps({ servers: state.servers }, ops);
        state.servers = root && typeof root === 'object' && !Array.isArray(root) && root.servers && typeof root.servers === 'object'
          ? root.servers
          : {};
        return { ok: true };
      },
    },
  };
}

const SAMPLE_SERVERS = {
  demo: {
    mcp: {
      path: '/',
      headers: { Authorization: 'Bearer SECRET_TOKEN', 'X-Key': 'SECRET_KEY' },
      toolLoading: 'on-demand',
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 5000, maxAttempts: 4, extra: 'SECRET_EXTRA' },
      startupTimeoutMs: 30000,
      oauth: { credentialKey: 'mcp/secret', clientSecret: 'SECRET_OAUTH' },
    },
    upstreams: [
      {
        name: 'lan-direct',
        type: 'direct',
        url: 'http://user:pass@203.0.113.10:7333/mcp/token/in/path?token=SECRET_QUERY#SECRET_FRAG',
        headers: { 'X-A': 'SECRET_HEADER' },
      },
      {
        name: 'lan-ssh',
        type: 'ssh',
        ssh: {
          host: 'demo-lan',
          user: 'alice',
          port: 2222,
          identityFile: '/home/user/.ssh/id_ed25519',
          options: { ServerAliveInterval: 30 },
          extraArgs: ['-4'],
        },
        remoteHost: '203.0.113.10',
        remotePort: 7333,
        localPort: 45999,
        headers: { 'X-B': 'SECRET_B' },
        path: '/mcp',
      },
    ],
  },
  solo: {
    mcp: { path: '/mcp', headers: {}, toolLoading: 'eager', startupTimeoutMs: 15000 },
    upstreams: [
      { name: 'only', type: 'direct', url: 'https://solo.example/mcp' },
    ],
  },
};

function sampleSnapshot(name = 'demo') {
  return {
    name,
    activeIndex: 0,
    manual: false,
    stopped: false,
    disposed: false,
    running: true,
    lastError: null,
    upstreams: [
      { index: 0, name: 'lan-direct', type: 'direct', active: true, detail: 'http://203.0.113.10:7333' },
      { index: 1, name: 'lan-ssh', type: 'ssh', active: false, detail: 'alice@demo-lan:2222 → 203.0.113.10:7333' },
    ],
  };
}

function createFakeRuntime(snapshotValue, options = {}) {
  const calls = { check: 0, auto: 0, switch: [], restart: 0 };
  const runtime = {
    calls,
    snapshot() {
      if (options.snapshotThrows) throw new Error('snapshot boom');
      return cloneJson(snapshotValue);
    },
    requestCheck() {
      calls.check += 1;
      if (options.checkThrows) throw new Error('check boom');
      return options.checkResult !== false;
    },
    clearManual() {
      calls.auto += 1;
      if (options.autoThrows) throw new Error('auto boom');
      return options.autoResult !== false;
    },
    requestSwitch(index) {
      calls.switch.push(index);
      return options.switchResult !== false;
    },
  };
  if (options.noSwitch) delete runtime.requestSwitch;
  return runtime;
}

function coreWith({ servers = SAMPLE_SERVERS, runtimes = new Map(), info = { configured: 2, invalid: 0 } } = {}) {
  const fake = createFakeEditor(servers);
  const core = createHubCore({
    getRuntimes: () => runtimes,
    getInfo: () => info,
    editor: fake.editor,
    log: { warn() {}, error() {}, info() {} },
  });
  return { core, fake, runtimes };
}

test('safeOrigin and safeSshDetail never expose secrets', () => {
  assert.equal(safeOrigin('http://user:pass@host:7333/mcp?token=SECRET#frag'), 'http://host:7333');
  assert.equal(safeOrigin('https://example.com/a/b'), 'https://example.com');
  assert.equal(safeOrigin('ftp://host/x'), '');
  assert.equal(safeOrigin('not a url'), '');
  assert.equal(safeOrigin(undefined), '');
  assert.equal(
    safeSshDetail({ ssh: { host: 'demo-lan', user: 'alice', port: 2222, identityFile: 'SECRET_ID' }, remoteHost: '198.51.100.1', remotePort: 7333 }),
    'alice@demo-lan:2222 → 198.51.100.1:7333',
  );
  assert.equal(safeSshDetail({ ssh: { host: 'h' }, remoteHost: 'r', remotePort: 80 }), 'h → r:80');
  assert.equal(safeSshDetail({}), '');
});

test('HubCore.snapshot maps runtimes and info without leaking extra fields', () => {
  const runtimes = new Map();
  runtimes.set('demo', createFakeRuntime(sampleSnapshot('demo')));
  runtimes.set('manual_srv', createFakeRuntime({
    name: 'manual_srv',
    activeIndex: 1,
    manual: true,
    stopped: false,
    disposed: false,
    running: true,
    lastError: 'boom error',
    upstreams: [{ index: 0, name: 'a', type: 'direct', active: false, detail: 'http://a.example' }],
    secretExtra: 'SECRET_SHOULD_NOT_APPEAR',
  }));
  runtimes.set('broken', {});
  const core = createHubCore({
    getRuntimes: () => runtimes,
    getInfo: () => ({ configured: 4, invalid: 1 }),
    editor: createFakeEditor({}).editor,
  });
  const snap = core.snapshot();
  assert.deepEqual(snap.info, { configured: 4, invalid: 1 });
  assert.deepEqual(snap.servers.map((server) => server.name), ['demo', 'manual_srv', 'broken']);
  const demo = snap.servers[0];
  assert.deepEqual(demo, {
    name: 'demo',
    activeIndex: 0,
    manual: false,
    stopped: false,
    disposed: false,
    running: true,
    lastError: null,
    upstreams: [
      { index: 0, name: 'lan-direct', type: 'direct', active: true, detail: 'http://203.0.113.10:7333' },
      { index: 1, name: 'lan-ssh', type: 'ssh', active: false, detail: 'alice@demo-lan:2222 → 203.0.113.10:7333' },
    ],
  });
  assert.equal(snap.servers[1].manual, true);
  assert.equal(snap.servers[1].lastError, 'boom error');
  assert.equal(JSON.stringify(snap).includes('SECRET_SHOULD_NOT_APPEAR'), false);
  assert.deepEqual(snap.servers[2], {
    name: 'broken',
    activeIndex: -1,
    manual: false,
    stopped: false,
    disposed: false,
    running: true,
    lastError: null,
    upstreams: [],
  });

  // plain-object runtimes, snapshot throwing, getInfo throwing, Map entries as [key, runtime]
  const plain = {
    a: createFakeRuntime({ name: 'a', running: false, stopped: true, upstreams: [] }),
    b: createFakeRuntime({}, { snapshotThrows: true }),
  };
  const core2 = createHubCore({ getRuntimes: () => plain, getInfo: () => { throw new Error('info boom'); } });
  const snap2 = core2.snapshot();
  assert.deepEqual(snap2.info, { configured: 0, invalid: 0 });
  const byName = Object.fromEntries(snap2.servers.map((server) => [server.name, server]));
  assert.equal(byName.a.stopped, true);
  assert.equal(byName.a.running, false);
  assert.equal(byName.b.name, 'b');
  assert.equal(byName.b.running, true);
  assert.deepEqual(byName.b.upstreams, []);
});

test('HubCore.config strips secrets: no header values, URL userinfo/path/query, identityFile/options/extraArgs', () => {
  const { core } = coreWith();
  const config = core.config();
  const text = JSON.stringify(config);
  for (const secret of [
    'SECRET_TOKEN',
    'SECRET_KEY',
    'SECRET_EXTRA',
    'SECRET_OAUTH',
    'SECRET_QUERY',
    'SECRET_FRAG',
    'id_ed25519',
    '/home/user',
    'SECRET_HEADER',
    'SECRET_B',
    'user:pass',
    'token/in/path',
    'identityFile',
    'extraArgs',
    'localPort',
    'oauth',
    'X-A',
    'X-B',
  ]) {
    assert.equal(text.includes(secret), false, `config must not leak ${secret}: ${text}`);
  }
  assert.deepEqual(config.servers.map((server) => server.name), ['demo', 'solo']);
  const demo = config.servers[0];
  assert.deepEqual(demo.mcp, {
    path: '/',
    toolLoading: 'on-demand',
    reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 5000, maxAttempts: 4 },
    startupTimeoutMs: 30000,
    headerNames: ['Authorization', 'X-Key'],
  });
  assert.deepEqual(demo.upstreams, [
    { name: 'lan-direct', type: 'direct', detail: 'http://203.0.113.10:7333' },
    { name: 'lan-ssh', type: 'ssh', detail: 'alice@demo-lan:2222 → 203.0.113.10:7333' },
  ]);
  const solo = config.servers[1];
  assert.deepEqual(solo.mcp, {
    path: '/mcp',
    toolLoading: 'eager',
    reconnect: null,
    startupTimeoutMs: 15000,
    headerNames: [],
  });
  assert.deepEqual(solo.upstreams, [{ name: 'only', type: 'direct', detail: 'https://solo.example' }]);

  // invalid/non-plain entries degrade safely
  const broken = createFakeEditor({ bad: 'not-an-object', weird: { mcp: 'x', upstreams: [null, { type: 'direct', url: 'ftp://x/y' }] } });
  const core2 = createHubCore({ editor: broken.editor });
  const config2 = core2.config();
  assert.deepEqual(config2.servers.map((server) => server.name), ['bad', 'weird']);
  assert.deepEqual(config2.servers[0].upstreams, []);
  assert.equal(config2.servers[1].mcp.path, '/');
  assert.deepEqual(config2.servers[1].upstreams, [
    { name: '#0', type: 'direct', detail: '' },
    { name: '#1', type: 'direct', detail: '' },
  ]);

  // missing editor / throwing getServers
  assert.deepEqual(createHubCore({}).config(), { servers: [] });
  const failing = createFakeEditor({});
  failing.state.getError = 'read boom';
  assert.deepEqual(createHubCore({ editor: failing.editor }).config(), { servers: [] });
});

test('action recheck/auto count accepted runtimes and tolerate broken ones', async () => {
  const runtimes = new Map();
  const r1 = createFakeRuntime(sampleSnapshot('a'));
  const r2 = createFakeRuntime(sampleSnapshot('b'), { checkResult: false, autoResult: false });
  const r3 = createFakeRuntime(sampleSnapshot('c'), { checkThrows: true, autoThrows: true });
  runtimes.set('a', r1);
  runtimes.set('b', r2);
  runtimes.set('c', r3);
  const { core } = coreWith({ runtimes });

  assert.deepEqual(await core.action({ action: 'recheck' }), { ok: true, accepted: 1 });
  assert.equal(r1.calls.check, 1);
  assert.equal(r2.calls.check, 1);
  assert.equal(r3.calls.check, 1);

  assert.deepEqual(await core.action({ action: 'auto' }), { ok: true, accepted: 1 });
  assert.equal(r1.calls.auto, 1);
  assert.equal(r2.calls.auto, 1);
  assert.equal(r3.calls.auto, 1);

  const empty = coreWith({ runtimes: new Map() }).core;
  assert.deepEqual(await empty.action({ action: 'recheck' }), { ok: true, accepted: 0 });
  assert.deepEqual(await empty.action({ action: 'auto' }), { ok: true, accepted: 0 });
});

test('action switch finds the upstream by name in the runtime snapshot', async () => {
  const runtimes = new Map();
  const runtime = createFakeRuntime(sampleSnapshot('demo'));
  runtimes.set('demo', runtime);
  const { core } = coreWith({ runtimes });

  assert.deepEqual(await core.action({ action: 'switch', server: 'demo', upstreamName: 'lan-ssh' }), { ok: true, index: 1 });
  assert.deepEqual(runtime.calls.switch, [1]);
  assert.deepEqual(await core.action({ action: 'switch', server: 'demo', upstreamName: 'lan-direct' }), { ok: true, index: 0 });
  assert.deepEqual(runtime.calls.switch, [1, 0]);

  for (const request of [
    { action: 'switch', server: 'nope', upstreamName: 'lan-ssh' },
    { action: 'switch', server: 'demo', upstreamName: 'gone' },
    { action: 'switch', server: 'demo' },
    { action: 'switch' },
  ]) {
    assert.equal((await core.action(request)).ok, false);
    assert.equal((await core.action(request)).error.code, 'not-found');
  }
  const refusing = createHubCore({ getRuntimes: () => new Map([['demo', createFakeRuntime(sampleSnapshot('demo'), { switchResult: false })]]) });
  const failed = await refusing.action({ action: 'switch', server: 'demo', upstreamName: 'lan-ssh' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'failed');

  const noSwitch = createHubCore({ getRuntimes: () => new Map([['demo', createFakeRuntime(sampleSnapshot('demo'), { noSwitch: true })]]) });
  assert.equal((await noSwitch.action({ action: 'switch', server: 'demo', upstreamName: 'lan-ssh' })).error.code, 'not-found');
});

test('action addServer validates names/addresses and writes a new server', async () => {
  const fake = createFakeEditor({ demo: SAMPLE_SERVERS.demo, solo: SAMPLE_SERVERS.solo });
  const core = createHubCore({ editor: fake.editor });

  for (const [name, code] of [
    ['bad name', 'invalid-name'],
    ['__proto__', 'invalid-name'],
    ['constructor', 'invalid-name'],
    ['x'.repeat(33), 'invalid-name'],
    ['', 'invalid-name'],
  ]) {
    const result = await core.action({ action: 'addServer', name, type: 'direct', address: 'http://198.51.100.1:8080/mcp' });
    assert.deepEqual(result, { ok: false, error: { code, message: result.error.message } }, name);
  }
  for (const type of ['ftp', undefined]) {
    const result = await core.action({ action: 'addServer', name: 'new_srv', type, address: 'http://198.51.100.1:8080/mcp' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'invalid-address');
  }
  const badAddress = await core.action({ action: 'addServer', name: 'new_srv', type: 'direct', address: 'not a url' });
  assert.equal(badAddress.error.code, 'invalid-address');
  const badSsh = await core.action({ action: 'addServer', name: 'new_srv', type: 'ssh', address: 'only-one-token' });
  assert.equal(badSsh.error.code, 'invalid-address');
  const exists = await core.action({ action: 'addServer', name: 'demo', type: 'direct', address: 'http://198.51.100.1/' });
  assert.equal(exists.ok, false);
  assert.equal(exists.error.code, 'exists');
  assert.equal(fake.state.saves.length, 0);

  const added = await core.action({ action: 'addServer', name: 'new_srv', type: 'direct', address: 'http://198.51.100.1:8080/mcp' });
  assert.deepEqual(added, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves, [[{
    op: 'set',
    path: ['servers', 'new_srv'],
    value: { mcp: { path: '/' }, upstreams: [{ name: 'direct-198.51.100.1', type: 'direct', url: 'http://198.51.100.1:8080/mcp' }] },
  }]]);
  assert.deepEqual(fake.state.servers.new_srv.upstreams[0].url, 'http://198.51.100.1:8080/mcp');

  const ssh = await core.action({ action: 'addServer', name: 'ssh_srv', type: 'ssh', address: 'root@nas.example:22 198.51.100.5:7333' });
  assert.deepEqual(ssh, { ok: true, saved: true });
  assert.deepEqual(fake.state.servers.ssh_srv.upstreams, [{
    name: 'ssh-nas.example',
    type: 'ssh',
    ssh: { host: 'nas.example', user: 'root', port: 22 },
    remoteHost: '198.51.100.5',
    remotePort: 7333,
  }]);
});

test('action addUpstream appends by index and generates unique names', async () => {
  const { core, fake } = coreWith();
  const result = await core.action({ action: 'addUpstream', server: 'demo', type: 'direct', address: 'https://new.example/mcp' });
  assert.deepEqual(result, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves, [[{
    op: 'set',
    path: ['servers', 'demo', 'upstreams', '2'],
    value: { name: 'direct-new.example', type: 'direct', url: 'https://new.example/mcp' },
  }]]);
  assert.equal(fake.state.servers.demo.upstreams.length, 3);

  const collision = createFakeEditor({
    s: { mcp: { path: '/' }, upstreams: [{ name: 'direct-198.51.100.1', type: 'direct', url: 'http://198.51.100.1/' }] },
  });
  const core2 = createHubCore({ editor: collision.editor });
  const added = await core2.action({ action: 'addUpstream', server: 's', type: 'direct', address: 'http://198.51.100.1:8080/mcp' });
  assert.deepEqual(added, { ok: true, saved: true });
  assert.equal(collision.state.saves[0][0].value.name, 'direct-198.51.100.1-2');
  assert.deepEqual(collision.state.saves[0][0].path, ['servers', 's', 'upstreams', '1']);

  const noServer = await core.action({ action: 'addUpstream', server: 'nope', type: 'direct', address: 'http://198.51.100.1/' });
  assert.equal(noServer.error.code, 'not-found');
  const badAddress = await core.action({ action: 'addUpstream', server: 'demo', type: 'ssh', address: 'bad' });
  assert.equal(badAddress.error.code, 'invalid-address');
  const notObject = createFakeEditor({ s: 'oops' });
  const core3 = createHubCore({ editor: notObject.editor });
  assert.equal((await core3.action({ action: 'addUpstream', server: 's', type: 'direct', address: 'http://198.51.100.1/' })).error.code, 'not-found');
});

test('action editUpstream auto-detects the type and preserves fields of the old upstream', async () => {
  const { core, fake } = coreWith();

  // ssh → ssh: name/identityFile/options/extraArgs/localPort/headers/path сохраняются
  const saved = await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-ssh', address: 'root@new-host:2200 198.51.100.7:7443' });
  assert.deepEqual(saved, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves[0], [{
    op: 'set',
    path: ['servers', 'demo', 'upstreams', '1'],
    value: {
      name: 'lan-ssh',
      type: 'ssh',
      ssh: {
        host: 'new-host',
        user: 'root',
        port: 2200,
        identityFile: '/home/user/.ssh/id_ed25519',
        options: { ServerAliveInterval: 30 },
        extraArgs: ['-4'],
      },
      remoteHost: '198.51.100.7',
      remotePort: 7443,
      localPort: 45999,
      headers: { 'X-B': 'SECRET_B' },
      path: '/mcp',
    },
  }]);
  // результат действия не содержит значений полей апстрима
  assert.equal(JSON.stringify(saved).includes('SECRET'), false);

  // ssh → ssh без user/port удаляет старые user/port
  await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-ssh', address: 'other-host 198.51.100.8:7444' });
  const sshNoUser = fake.state.saves[1][0].value;
  assert.deepEqual(sshNoUser.ssh, {
    host: 'other-host',
    identityFile: '/home/user/.ssh/id_ed25519',
    options: { ServerAliveInterval: 30 },
    extraArgs: ['-4'],
  });
  assert.equal(sshNoUser.path, '/mcp');
  assert.equal(sshNoUser.name, 'lan-ssh');

  // direct → direct: только url меняется (headers сохраняются), тип по http(s)://
  await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-direct', address: 'http://203.0.113.11:7334/' });
  assert.deepEqual(fake.state.saves[2][0].value, {
    name: 'lan-direct',
    type: 'direct',
    url: 'http://203.0.113.11:7334/',
    headers: { 'X-A': 'SECRET_HEADER' },
  });

  // ssh → direct: name/headers сохраняются, path/localPort/ssh-поля не переносятся
  await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-ssh', address: 'https://example.test/mcp' });
  assert.deepEqual(fake.state.saves[3][0].value, {
    name: 'lan-ssh',
    type: 'direct',
    url: 'https://example.test/mcp',
    headers: { 'X-B': 'SECRET_B' },
  });

  // direct → ssh: name/headers, path только если был у старого (у direct нет)
  await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-direct', address: 'root@nas:22 198.51.100.1:80' });
  assert.deepEqual(fake.state.saves[4][0].value, {
    name: 'lan-direct',
    type: 'ssh',
    ssh: { host: 'nas', user: 'root', port: 22 },
    remoteHost: '198.51.100.1',
    remotePort: 80,
    headers: { 'X-A': 'SECRET_HEADER' },
  });

  // ошибки
  const gone = await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'gone', address: 'http://x/' });
  assert.equal(gone.error.code, 'not-found');
  const noServer = await core.action({ action: 'editUpstream', server: 'nope', upstreamName: 'lan-ssh', address: 'http://x/' });
  assert.equal(noServer.error.code, 'not-found');
  const badAddress = await core.action({ action: 'editUpstream', server: 'demo', upstreamName: 'lan-direct', address: 'bad url' });
  assert.equal(badAddress.error.code, 'invalid-address');
  assert.equal(fake.state.saves.length, 5);

  // имя апстрима с '|' находится (поля передаются отдельно, не кодируются строкой)
  const weird = createFakeEditor({
    s: {
      mcp: { path: '/' },
      upstreams: [
        { name: 'weird|name', type: 'direct', url: 'http://127.0.0.1:1/' },
        { name: 'other', type: 'direct', url: 'http://127.0.0.1:2/' },
      ],
    },
  });
  const weirdCore = createHubCore({ editor: weird.editor });
  const weirdResult = await weirdCore.action({ action: 'editUpstream', server: 's', upstreamName: 'weird|name', address: 'http://127.0.0.1:3/' });
  assert.deepEqual(weirdResult, { ok: true, saved: true });
  assert.deepEqual(weird.state.saves[0][0].path, ['servers', 's', 'upstreams', '0']);
  assert.equal(weird.state.saves[0][0].value.name, 'weird|name');
  assert.equal(weird.state.saves[0][0].value.url, 'http://127.0.0.1:3/');
});

test('action remove unsets by index/name and guards the last upstream', async () => {
  const { core, fake } = coreWith();

  const removedUpstream = await core.action({ action: 'remove', kind: 'upstream', server: 'demo', upstreamName: 'lan-direct' });
  assert.deepEqual(removedUpstream, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves[0], [{ op: 'unset', path: ['servers', 'demo', 'upstreams', '0'] }]);
  assert.deepEqual(fake.state.servers.demo.upstreams.map((item) => item.name), ['lan-ssh']);

  // последний апстрим удалить можно — сервер остаётся с пустым списком
  const last = await core.action({ action: 'remove', kind: 'upstream', server: 'solo', upstreamName: 'only' });
  assert.deepEqual(last, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves.at(-1), [{ op: 'unset', path: ['servers', 'solo', 'upstreams', '0'] }]);
  assert.deepEqual(fake.state.servers.solo.upstreams, []);

  // перестановка апстримов извне — ищем по имени
  const reordered = createFakeEditor({
    s2: {
      mcp: { path: '/' },
      upstreams: [
        { name: 'second', type: 'direct', url: 'http://127.0.0.1:2/' },
        { name: 'first', type: 'direct', url: 'http://127.0.0.1:1/' },
      ],
    },
  });
  const reorderedCore = createHubCore({ editor: reordered.editor });
  await reorderedCore.action({ action: 'remove', kind: 'upstream', server: 's2', upstreamName: 'first' });
  assert.deepEqual(reordered.state.saves[0], [{ op: 'unset', path: ['servers', 's2', 'upstreams', '1'] }]);

  const removedServer = await core.action({ action: 'remove', kind: 'server', server: 'demo' });
  assert.deepEqual(removedServer, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves.at(-1), [{ op: 'unset', path: ['servers', 'demo'] }]);
  assert.equal(fake.state.servers.demo, undefined);

  for (const request of [
    { action: 'remove', kind: 'server', server: 'nope' },
    { action: 'remove', kind: 'upstream', server: 'nope', upstreamName: 'x' },
    { action: 'remove', kind: 'upstream', server: 'solo', upstreamName: 'gone' },
    { action: 'remove', kind: 'other', server: 'solo' },
  ]) {
    const result = await core.action(request);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, request.kind === 'other' ? 'failed' : 'not-found');
  }
});

test('action setHeader is case-insensitive, removes by empty value and never returns header values', async () => {
  const { core, fake } = coreWith();

  const updated = await core.action({ action: 'setHeader', server: 'demo', header: 'authorization: Bearer NEW_VALUE' });
  assert.deepEqual(updated, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves[0], [{
    op: 'set',
    path: ['servers', 'demo', 'mcp', 'headers', 'Authorization'],
    value: 'Bearer NEW_VALUE',
  }]);
  assert.equal(fake.state.servers.demo.mcp.headers.Authorization, 'Bearer NEW_VALUE');
  assert.equal(fake.state.servers.demo.mcp.headers['X-Key'], 'SECRET_KEY');
  assert.equal(JSON.stringify(updated).includes('NEW_VALUE'), false);

  const added = await core.action({ action: 'setHeader', server: 'demo', header: 'X-Trace: 1' });
  assert.deepEqual(added, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves[1], [{
    op: 'set',
    path: ['servers', 'demo', 'mcp', 'headers', 'X-Trace'],
    value: '1',
  }]);

  const removed = await core.action({ action: 'setHeader', server: 'demo', header: 'AUTHORIZATION:   ' });
  assert.deepEqual(removed, { ok: true, saved: true });
  assert.deepEqual(fake.state.saves[2], [{
    op: 'unset',
    path: ['servers', 'demo', 'mcp', 'headers', 'Authorization'],
  }]);

  const missing = await core.action({ action: 'setHeader', server: 'demo', header: 'X-Gone:   ' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'header-not-found');
  assert.equal(fake.state.saves.length, 3);

  for (const [header, code] of [
    ['NoColon', 'invalid-name'],
    ['Bad Name: 1', 'invalid-name'],
    [': value', 'invalid-name'],
    ['X-A: a\nb', 'invalid-name'],
  ]) {
    const result = await core.action({ action: 'setHeader', server: 'demo', header });
    assert.equal(result.ok, false, header);
    assert.equal(result.error.code, code, header);
  }
  const noServer = await core.action({ action: 'setHeader', server: 'nope', header: 'X-Trace: 1' });
  assert.equal(noServer.error.code, 'not-found');
  assert.equal(fake.state.saves.length, 3);
});

test('action maps editor/settings failures and malformed requests to error codes without throwing', async () => {
  const fake = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  const core = createHubCore({ editor: fake.editor });
  const request = { action: 'setHeader', server: 'demo', header: 'X-Trace: 1' };

  fake.state.unavailable = true;
  let result = await core.action(request);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unavailable');
  fake.state.unavailable = false;

  fake.state.failWith = 'boom';
  result = await core.action(request);
  assert.equal(result.error.code, 'failed');
  fake.state.failWith = null;

  fake.state.throwWith = 'No configurable plugin entry "mcp-hub"';
  result = await core.action(request);
  assert.equal(result.error.code, 'unavailable');
  fake.state.throwWith = null;

  fake.state.throwWith = 'unexpected disk error';
  result = await core.action(request);
  assert.equal(result.error.code, 'failed');
  fake.state.throwWith = null;

  // нет редактора — editor-действия недоступны
  const noEditor = createHubCore({ getRuntimes: () => new Map() });
  result = await noEditor.action({ action: 'addServer', name: 'x', type: 'direct', address: 'http://198.51.100.1/' });
  assert.equal(result.error.code, 'unavailable');
  result = await noEditor.action({ action: 'remove', kind: 'server', server: 'x' });
  assert.equal(result.error.code, 'unavailable');

  // кривые запросы
  for (const bad of [null, undefined, {}, { action: 42 }, { action: 'unknown' }]) {
    const badResult = await core.action(bad);
    assert.equal(badResult.ok, false);
    assert.equal(badResult.error.code, 'failed');
    assert.equal(typeof badResult.error.message, 'string');
  }

  // getServers падает — editor-действия тоже unavailable, config пуст
  const broken = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  broken.state.getError = 'read boom';
  const brokenCore = createHubCore({ editor: broken.editor });
  assert.deepEqual(await brokenCore.action(request), {
    ok: false,
    error: { code: 'unavailable', message: 'Настройки недоступны' },
  });
});

test('McpHub service: binding, API surface and remote markers', async () => {
  const provided = new Map();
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
      return async () => {
        if (typeof cleanup === 'function') await cleanup();
      };
    },
    provide() {},
    plugin() {},
  };
  const fake = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  const runtime = createFakeRuntime(sampleSnapshot('demo'));
  const hub = new McpHub(ctx, {
    getRuntimes: () => new Map([['demo', runtime]]),
    getInfo: () => ({ configured: 1, invalid: 0 }),
    editor: fake.editor,
    log: { warn() {} },
  });
  try {
    assert.equal(provided.get('mcpHub'), hub);
    assert.equal(hub.name, 'mcpHub');
    assert.equal(hub.typertRemote.serviceKey, 'mcpHub');
    assert.equal(hub.typertRemote.namespace, 'mcpHub');
    assert.equal(typeof hub.snapshot, 'function');
    assert.equal(typeof hub.config, 'function');
    assert.equal(typeof hub.action, 'function');
    assert.equal(typeof hub.dispose, 'function');

    assert.deepEqual(hub.snapshot().servers.map((server) => server.name), ['demo']);
    assert.deepEqual(hub.config().servers.map((server) => server.name), ['demo']);
    assert.deepEqual(
      await hub.action({ action: 'remove', kind: 'upstream', server: 'demo', upstreamName: 'lan-direct' }),
      { ok: true, saved: true },
    );
    assert.equal(fake.state.servers.demo.upstreams.length, 1);

    const descriptor = Object.getOwnPropertyDescriptor(McpHub.prototype, REMOTE_METHODS_KEY);
    assert.ok(descriptor);
    assert.equal(descriptor.configurable, true);
    assert.deepEqual(descriptor.value, MCP_HUB_REMOTE_METHODS);
    assert.deepEqual(descriptor.value.methods, [
      { method: 'snapshot', invocation: { kind: 'direct' } },
      { method: 'config', invocation: { kind: 'direct' } },
      { method: 'action', invocation: { kind: 'direct' } },
    ]);
    // SRC-режим gateway читает имена параметров из исходника методов
    assert.match(String(McpHub.prototype.snapshot), /snapshot\(\)/);
    assert.match(String(McpHub.prototype.config), /config\(\)/);
    assert.match(String(McpHub.prototype.action), /action\(request\)/);
    hub.dispose();
  } finally {
    hub.dispose();
  }
});

test('typert.host.js exposes mcpHub endpoints and model service; package.json has web client wiring', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.exports['./typert'], './typert.host.js');
  for (const file of ['client.js', 'hub-remote.js', 'editor-core.js', 'typert.host.js']) {
    assert.equal(pkg.files.includes(file), true, file);
  }
  assert.deepEqual(pkg.dsh.client, {
    platform: 'web',
    immediately: true,
    inject: [
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-api-remotes',
    ],
  });

  const invocations = TYPERT.invocations;
  const byEndpoint = Object.fromEntries(invocations.map((descriptor) => [`${descriptor.namespace}/${descriptor.method}`, descriptor]));
  for (const endpoint of ['mcpHub/snapshot', 'mcpHub/config', 'mcpHub/action']) {
    const descriptor = byEndpoint[endpoint];
    assert.ok(descriptor, `missing invocation ${endpoint}`);
    assert.equal(descriptor.service, 'mcpHub');
    assert.equal(descriptor.invocation.kind, 'direct');
    assert.equal(descriptor.id.startsWith('@sh4de/dsh-mcp-hub#'), true);
    assert.equal(descriptor.result.mode, 'strict');
    assert.equal(typeof descriptor.result.create, 'function');
    assert.equal(descriptor.result.typeSymbol.includes('@sh4de/dsh-mcp-hub#mcpHub/'), true);
  }
  assert.deepEqual(byEndpoint['mcpHub/snapshot'].parameters, []);
  assert.deepEqual(byEndpoint['mcpHub/config'].parameters, []);
  const action = byEndpoint['mcpHub/action'];
  assert.equal(action.parameters.length, 1);
  assert.equal(action.parameters[0].name, 'request');
  assert.equal(action.parameters[0].wire, 'request');
  assert.equal(action.parameters[0].source, 'json');
  assert.equal(action.parameters[0].codec.mode, 'strict');
  assert.equal(typeof action.parameters[0].codec.create, 'function');
  assert.equal(action.parameters[0].strictCodec.mode, 'strict');
  assert.equal(typeof action.parameters[0].strictCodec.create, 'function');

  const hubService = TYPERT.model.services.find((service) => service.key === 'mcpHub');
  assert.ok(hubService, 'mcpHub model service missing');
  assert.equal(hubService.exportName, 'McpHub');
  assert.deepEqual(hubService.members.map((member) => member.name), ['snapshot', 'config', 'action']);
  for (const member of hubService.members) {
    assert.equal(member.kind, 'method');
    assert.equal(typeof member.signature, 'string');
  }
  // mcpManager-сервис и событие статуса остались
  assert.equal(TYPERT.model.services.some((service) => service.key === 'mcpManager'), true);
  assert.equal(TYPERT.model.events.some((event) => event.name === 'mcp-manager/status'), true);
});
