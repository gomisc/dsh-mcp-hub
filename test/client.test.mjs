import { test } from 'node:test';
import assert from 'node:assert/strict';
import z from 'zod';

let capturedDefinition = null;
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      capturedDefinition = definition;
    },
  },
};

await import('../client.js');

function createReactStub() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
}

function createRequire({ withPrimitives = true } = {}) {
  const calls = [];
  const react = createReactStub();
  const require = (name) => {
    calls.push(name);
    if (name === 'react') return react;
    if (name === 'zod') return z;
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') {
      if (!withPrimitives) throw new Error('no primitives');
      return { Button: function Button() {}, Input: function Input() {} };
    }
    throw new Error(`unexpected require: ${name}`);
  };
  require.calls = calls;
  return require;
}

function createClientContext(apiStub) {
  const state = {
    mountCalls: [],
    localeRegs: [],
    slotsInjected: [],
    registrations: [],
    effects: [],
    apiStub,
  };
  const ctx = {
    remote: {
      async $mount(info) {
        state.mountCalls.push(info);
        return async () => {};
      },
    },
    locale: {
      register(ns, dicts) {
        state.localeRegs.push({ ns, dicts });
        return () => {};
      },
      bind(ns) {
        return (key) => {
          const reg = state.localeRegs.find((item) => item.ns === ns);
          return reg && reg.dicts.ru && typeof reg.dicts.ru[key] === 'string' ? reg.dicts.ru[key] : key;
        };
      },
    },
    slots: {
      inject(slot, callback) {
        state.slotsInjected.push(slot);
        return callback();
      },
      register(options, component) {
        state.registrations.push({ options, component });
        return () => {};
      },
    },
    effect(fn, label) {
      const disposer = fn();
      state.effects.push({ disposer, label });
      return disposer;
    },
    get(name) {
      return name === 'remote.mcpHub' ? state.apiStub : undefined;
    },
  };
  return { ctx, state };
}

test('client.js registers through ModuleLoader with id @sh4de/dsh-mcp-hub and a pure factory', () => {
  assert.ok(capturedDefinition, 'window.__ModuleLoader__.load must be called');
  assert.equal(capturedDefinition.id, '@sh4de/dsh-mcp-hub');
  assert.equal(typeof capturedDefinition.factory, 'function');

  const require = createRequire();
  const plugin = capturedDefinition.factory(require);
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote']);
  assert.equal(typeof plugin.apply, 'function');
  // фабрика без побочных эффектов: remote/locale/slots ещё не трогались
  assert.deepEqual(require.calls.includes('react'), true);
  assert.deepEqual(require.calls.includes('zod'), true);

  // без primitives клиент всё равно собирается (fallback на нативные элементы)
  const noPrimitives = capturedDefinition.factory(createRequire({ withPrimitives: false }));
  assert.deepEqual(noPrimitives.inject, ['slots', 'locale', 'remote']);
  assert.equal(typeof noPrimitives.apply, 'function');
});

test('client apply mounts remoteInfo and registers the settings.section mcp-hub', async () => {
  const apiStub = {
    snapshot: async () => ({ ok: true, value: { servers: [], info: { configured: 0, invalid: 0 } } }),
    config: async () => ({ ok: true, value: { servers: [] } }),
    action: async () => ({ ok: true, value: { ok: true, saved: true } }),
  };
  const { ctx, state } = createClientContext(apiStub);
  const plugin = capturedDefinition.factory(createRequire());
  await plugin.apply(ctx);

  // remote $mount вызван с remoteInfo, содержащим mcpHub/snapshot|config|action
  assert.equal(state.mountCalls.length, 1);
  const remoteInfo = state.mountCalls[0];
  assert.equal(remoteInfo.package, '@sh4de/dsh-mcp-hub');
  assert.deepEqual(
    remoteInfo.descriptors.map((descriptor) => `${descriptor.namespace}/${descriptor.method}`),
    ['mcpHub/snapshot', 'mcpHub/config', 'mcpHub/action'],
  );
  for (const descriptor of remoteInfo.descriptors) {
    assert.equal(descriptor.id.startsWith('@sh4de/dsh-mcp-hub#'), true, descriptor.id);
    assert.equal(descriptor.service, 'mcpHub');
    assert.equal(descriptor.invocation.kind, 'direct');
    assert.equal(descriptor.result.mode, 'strict');
    assert.equal(typeof descriptor.result.create, 'function');
  }
  const actionDescriptor = remoteInfo.descriptors.find((descriptor) => descriptor.method === 'action');
  assert.equal(actionDescriptor.parameters.length, 1);
  assert.equal(actionDescriptor.parameters[0].name, 'request');
  assert.equal(actionDescriptor.parameters[0].wire, 'request');
  assert.equal(actionDescriptor.parameters[0].source, 'json');
  assert.equal(actionDescriptor.parameters[0].codec.mode, 'strict');
  assert.equal(typeof actionDescriptor.parameters[0].codec.create, 'function');
  assert.equal(actionDescriptor.parameters[0].strictCodec.mode, 'strict');

  // RemoteInfo.methods: прямой вызов раскладывает wire-аргументы
  const method = remoteInfo.methods['mcpHub/action'];
  assert.equal(typeof method.input, 'function');
  assert.equal(typeof method.invoke, 'function');
  const calls = [];
  const remote = {
    mcpHub: {
      action: (...args) => {
        calls.push(args);
        return 'ok';
      },
    },
  };
  const request = { action: 'recheck' };
  assert.equal(method.invoke(remote, { request }, undefined), 'ok');
  assert.deepEqual(calls, [[request]]);
  const snapshotCalls = [];
  const remote2 = {
    mcpHub: {
      snapshot: (...args) => {
        snapshotCalls.push(args);
        return 'snap';
      },
    },
  };
  assert.equal(remoteInfo.methods['mcpHub/snapshot'].invoke(remote2, {}, undefined), 'snap');
  assert.deepEqual(snapshotCalls, [[]]);

  // locale: ns mcpHub, ru/en словари с nav
  assert.equal(state.localeRegs.length, 1);
  assert.equal(state.localeRegs[0].ns, 'mcpHub');
  assert.equal(state.localeRegs[0].dicts.ru.nav, 'MCP-хаб');
  assert.equal(state.localeRegs[0].dicts.en.nav, 'MCP hub');
  assert.equal(typeof state.localeRegs[0].dicts.ru.errUnavailable, 'string');
  assert.equal(typeof state.localeRegs[0].dicts.en.errUnavailable, 'string');
  assert.equal(state.effects.length, 1);
  assert.equal(state.effects[0].label, 'mcp-hub: dictionaries');

  // settings.section: id mcp-hub, order 30, label по локали, locale mcpHub, inject с api/t
  assert.deepEqual(state.slotsInjected, ['settings.section']);
  assert.equal(state.registrations.length, 1);
  const { options, component } = state.registrations[0];
  assert.equal(options.name, 'settings.section');
  assert.equal(options.id, 'mcp-hub');
  assert.equal(options.order, 30);
  assert.equal(options.locale, 'mcpHub');
  assert.equal(typeof options.label, 'function');
  assert.equal(options.label(), 'MCP-хаб');
  assert.equal(typeof options.inject, 'function');
  assert.equal(typeof component, 'function');
  assert.equal(component.name, 'HubSection');
  const face = options.inject();
  assert.equal(face.api, apiStub);
  assert.equal(typeof face.t, 'function');
  assert.equal(face.t('nav'), 'MCP-хаб');
  assert.deepEqual(await face.api.snapshot(), {
    ok: true,
    value: { servers: [], info: { configured: 0, invalid: 0 } },
  });
  assert.deepEqual(await face.api.action({ action: 'recheck' }), { ok: true, value: { ok: true, saved: true } });
});

test('client apply resolves remote.mcpHub through ctx.get and tolerates a missing namespace', async () => {
  const { ctx, state } = createClientContext(undefined);
  ctx.get = () => undefined;
  const plugin = capturedDefinition.factory(createRequire());
  await plugin.apply(ctx);
  assert.equal(state.mountCalls.length, 1);
  const { options } = state.registrations[0];
  assert.equal(options.inject().api, null);
  assert.equal(options.label(), 'MCP-хаб');
});
