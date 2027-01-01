import { test } from 'node:test';
import assert from 'node:assert/strict';

import { registerMcpHubPanel, _panelInternals } from '../panel.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ctx-заглушка с dshGo: захватывает зарегистрированную панель. */
function capturePanel(getRuntimes, options = {}) {
  const panels = [];
  const logs = { warn: [] };
  const ctx = {
    inject(deps, callback) {
      if (!Array.isArray(deps) || !deps.includes('dshGo')) return () => {};
      if (options.noDshGo) return () => {};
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
  };
  registerMcpHubPanel(ctx, {
    getRuntimes,
    getInfo: options.getInfo,
    editor: options.editor,
    log: { warn: (message) => logs.warn.push(String(message)) },
  });
  return { panels, logs, def: panels[0]?.def };
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Фейковый редактор для prompt-действий панели: отдаёт servers и копит ops. */
function createFakeEditor(servers, options = {}) {
  const state = {
    servers: cloneJson(servers),
    saves: [],
    fail: options.fail ?? null,
  };
  const editor = {
    getServers: () => cloneJson(state.servers),
    saveOps: async (ops) => {
      state.saves.push(cloneJson(ops));
      if (state.fail === 'unavailable') return { ok: false, error: 'unavailable' };
      if (state.fail === 'error') return { ok: false, error: 'boom' };
      return { ok: true };
    },
  };
  return { editor, state };
}

function makeFakeRuntimes() {
  const calls = { check: 0, clear: 0, switches: [] };
  const map = new Map();
  map.set('demo', {
    snapshot: () => ({
      name: 'demo',
      activeIndex: 0,
      manual: false,
      upstreams: [
        { index: 0, name: 'lan-direct', type: 'direct', active: true, detail: 'http://203.0.113.10:7333/' },
        { index: 1, name: 'lan-ssh', type: 'ssh', active: false, detail: 'alice@demo-lan:2222 → 203.0.113.10:7333' },
      ],
    }),
    requestCheck: () => {
      calls.check += 1;
      return true;
    },
    requestSwitch: (index) => {
      if (![0, 1, 2].includes(index)) return false;
      calls.switches.push(['demo', index]);
      return true;
    },
    clearManual: () => {
      calls.clear += 1;
      return true;
    },
  });
  map.set('other', {
    snapshot: () => ({
      name: 'other',
      activeIndex: 1,
      manual: true,
      upstreams: [
        { index: 0, name: 'a', type: 'direct', active: false, detail: 'http://example.test/mcp' },
        { index: 1, name: 'b', type: 'ssh', active: true, detail: 'u@h → 127.0.0.1:9' },
      ],
    }),
    requestCheck: () => {
      calls.check += 1;
      return true;
    },
    requestSwitch: (index) => {
      if (![0, 1].includes(index)) return false;
      calls.switches.push(['other', index]);
      return true;
    },
    clearManual: () => {
      calls.clear += 1;
      return true;
    },
  });
  return { map, calls };
}

function readPanelData(def, locale) {
  let value = null;
  const stop = def.data({}, (data) => {
    value = data;
  }, { locale });
  if (typeof stop === 'function') stop();
  return value;
}

test('panel registration: registers mcp-hub and tolerates a host without dshGo', () => {
  const { panels, logs, def } = capturePanel(() => new Map());
  assert.equal(panels.length, 1);
  assert.equal(panels[0].id, 'mcp-hub');
  assert.equal(typeof def.view, 'function');
  assert.equal(typeof def.data, 'function');
  assert.equal(typeof def.actions.recheck, 'function');
  assert.equal(typeof def.actions.switch, 'function');
  assert.equal(typeof def.actions.auto, 'function');
  assert.equal(logs.warn.length, 0);

  // хост без dshGo: callback не вызывается, предупреждений нет
  const noGo = capturePanel(() => new Map(), { noDshGo: true });
  assert.equal(noGo.panels.length, 0);
  assert.equal(noGo.logs.warn.length, 0);

  // падение inject / panel не выходит наружу
  const warn = [];
  const brokenInject = { inject() { throw new Error('inject boom'); } };
  assert.doesNotThrow(() => registerMcpHubPanel(brokenInject, {
    getRuntimes: () => new Map(),
    log: { warn: (message) => warn.push(String(message)) },
  }));
  assert.ok(warn.some((line) => line.includes('inject boom')));

  const brokenPanel = {
    inject(deps, callback) {
      callback({ dshGo: { panel() { throw new Error('panel boom'); } } });
    },
  };
  assert.doesNotThrow(() => registerMcpHubPanel(brokenPanel, {
    getRuntimes: () => new Map(),
    log: { warn: (message) => warn.push(String(message)) },
  }));
  assert.ok(warn.some((line) => line.includes('panel boom')));

  // ctx без inject и без log не бросает
  assert.doesNotThrow(() => registerMcpHubPanel({}, {}));
  assert.doesNotThrow(() => registerMcpHubPanel(undefined, undefined));
});

test('panel view: v1 stack with summary/list/options/actions/hint and ru/en labels', () => {
  const { def } = capturePanel(() => new Map());

  const ru = def.view({}, { locale: 'ru-RU' });
  assert.equal(ru.v, undefined);
  assert.equal(ru.type, 'stack');
  assert.equal(ru.title, 'MCP-хаб');
  assert.ok(Array.isArray(ru.children));
  assert.deepEqual(
    ru.children.map((child) => child.type),
    ['text', 'list', 'options', 'actions', 'actions', 'actions', 'text'],
  );
  assert.deepEqual(ru.children[0], { type: 'text', text: { $: 'data.summary' }, tone: 'muted' });
  assert.deepEqual(ru.children[1], { type: 'list', items: { $: 'data.upstreams' } });
  assert.deepEqual(ru.children[2], {
    type: 'options',
    id: 'switch',
    selected: { $: 'data.switchSelected' },
    options: { $: 'data.switchOptions' },
  });
  assert.deepEqual(ru.children[6], { type: 'text', text: { $: 'data.hint' }, tone: 'muted' });

  const items = ru.children[3].items;
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], { label: 'Проверить', action: 'recheck', icon: 'refresh', style: 'primary' });
  assert.deepEqual(items[1], { label: 'Авто', action: 'auto', icon: 'repeat' });
  assert.equal(items.filter((item) => item.style === 'primary').length, 1);

  // редактор: добавить сервер/апстрим, изменить, удалить и заголовок
  const editItems = ru.children[4].items;
  assert.equal(editItems.length, 4);
  assert.deepEqual(editItems.map((item) => item.action), ['addServer', 'addUpstream', 'editUpstream', 'remove']);
  assert.deepEqual(editItems.map((item) => item.label), [
    'Добавить сервер',
    'Добавить апстрим',
    'Изменить апстрим',
    'Удалить',
  ]);
  assert.deepEqual(editItems.map((item) => item.icon), ['add', 'link', 'edit', 'remove']);
  assert.deepEqual(ru.children[5].items, [{ label: 'Заголовок', action: 'header', icon: 'document' }]);
  // лимиты v1: actions ≤4 на компонент, ≤1 primary на компонент
  for (const group of [ru.children[3], ru.children[4], ru.children[5]]) {
    assert.ok(group.items.length <= 4);
    assert.ok(group.items.filter((item) => item.style === 'primary').length <= 1);
  }

  // регрессия §3 dsh-go-plugin-design: каждый options в view имеет selected
  assertOptionsHaveSelected(ru);

  const en = def.view({}, { locale: 'en-US' });
  assert.equal(en.title, 'MCP hub');
  assertOptionsHaveSelected(en);
  assert.equal(en.children[3].items[0].label, 'Recheck');
  assert.equal(en.children[3].items[1].label, 'Auto');
  assert.deepEqual(en.children[4].items.map((item) => item.label), [
    'Add server',
    'Add upstream',
    'Edit upstream',
    'Remove',
  ]);
  assert.deepEqual(en.children[5].items, [{ label: 'Header', action: 'header', icon: 'document' }]);

  // zh → zh-тексты; без locale → ru
  const zh = def.view({}, { locale: 'zh-CN' });
  assert.equal(zh.title, _panelInternals.TEXTS.zh.title);
  assert.notEqual(zh.title, 'MCP hub');
  assert.equal(zh.children[4].items[0].label, _panelInternals.TEXTS.zh.addServer);
  assert.equal(def.view({}, {}).title, 'MCP-хаб');
  assert.equal(def.view(undefined, undefined).title, 'MCP-хаб');
});

/** Все type='options' компоненты view (вглубь по children/items) имеют selected. */
function assertOptionsHaveSelected(node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const child of node) assertOptionsHaveSelected(child, seen);
    return;
  }
  if (node.type === 'options') {
    assert.notEqual(node.selected, undefined, 'options must declare selected');
  }
  for (const key of ['children', 'items']) {
    if (node[key] !== undefined) assertOptionsHaveSelected(node[key], seen);
  }
}

test('panel data: summary, upstream rows, switch options and hint for ru/en and empty state', () => {
  const { map } = makeFakeRuntimes();
  const { def, logs } = capturePanel(() => map);

  const ru = readPanelData(def, 'ru-RU');
  assert.equal(ru.summary, 'Серверов: 2 · активных: 2');
  assert.equal(ru.upstreams.length, 4);
  assert.deepEqual(ru.upstreams[0], {
    title: 'demo · lan-direct',
    subtitle: 'direct: http://203.0.113.10:7333/',
    trailing: 'активен',
    tone: 'good',
    icon: 'globe',
  });
  assert.deepEqual(ru.upstreams[1], {
    title: 'demo · lan-ssh',
    subtitle: 'ssh: alice@demo-lan:2222 → 203.0.113.10:7333',
    trailing: 'резерв',
    tone: 'muted',
    icon: 'terminal',
  });
  assert.equal(ru.upstreams[2].trailing, 'резерв');
  assert.equal(ru.upstreams[2].tone, 'muted');
  assert.equal(ru.upstreams[3].trailing, 'выбран вручную');
  assert.equal(ru.upstreams[3].tone, 'warn');
  assert.equal(ru.upstreams[3].icon, 'terminal');

  assert.deepEqual(ru.switchOptions, [
    { label: 'demo → lan-direct', value: 'demo|0' },
    { label: 'demo → lan-ssh', value: 'demo|1' },
    { label: 'other → a', value: 'other|0' },
    { label: 'other → b', value: 'other|1' },
  ]);
  assert.equal(typeof ru.hint, 'string');
  assert.ok(ru.hint.includes('Авто'));

  // регрессия: selected — массив строк; каждое значение есть среди switchOptions
  assert.ok(Array.isArray(ru.switchSelected));
  assert.deepEqual(ru.switchSelected, ['demo|0', 'other|1']);
  for (const value of ru.switchSelected) {
    assert.ok(ru.switchOptions.some((option) => option.value === value), `selected ${value} missing`);
  }

  const en = readPanelData(def, 'en-US');
  assert.equal(en.summary, 'Servers: 2 · active: 2');
  assert.equal(en.upstreams[0].trailing, 'active');
  assert.equal(en.upstreams[1].trailing, 'backup');
  assert.equal(en.upstreams[3].trailing, 'manual');
  assert.ok(en.hint.includes('Auto'));

  // пустой реестр серверов
  const emptyDef = capturePanel(() => new Map()).def;
  const emptyRu = readPanelData(emptyDef, 'ru-RU');
  assert.deepEqual(emptyRu.switchOptions, []);
  assert.deepEqual(emptyRu.switchSelected, []);
  assert.deepEqual(emptyRu.upstreams, []);
  assert.equal(emptyRu.summary, 'Серверы не настроены');
  assert.equal(typeof emptyRu.hint, 'string');
  const emptyEn = readPanelData(emptyDef, 'en-US');
  assert.equal(emptyEn.summary, 'No servers configured');

  // сломанный runtime не ломает панель
  const warn = [];
  const brokenMap = new Map([['bad', { snapshot() { throw new Error('snapshot boom'); } }]]);
  const broken = _panelInternals.buildPanelData({ locale: 'ru-RU' }, () => brokenMap, (message) => warn.push(String(message)));
  assert.equal(broken.summary, 'Серверы не настроены');
  assert.ok(warn.some((line) => line.includes('snapshot boom')));

  // getRuntimes бросает — панель показывает пустое состояние
  const throwing = _panelInternals.buildPanelData({ locale: 'ru-RU' }, () => { throw new Error('map boom'); }, () => {});
  assert.equal(throwing.summary, 'Серверы не настроены');
  assert.equal(logs.warn.length, 0);
});

test('panel data truncates long upstream lists to the panel limits', () => {
  const upstreams = Array.from({ length: 60 }, (_, index) => ({
    index,
    name: `u${index}`,
    type: index % 2 === 0 ? 'direct' : 'ssh',
    active: index === 0,
    detail: `d${index}`,
  }));
  const map = new Map([['big', { snapshot: () => ({ name: 'big', activeIndex: 0, manual: false, upstreams }) }]]);
  const data = _panelInternals.buildPanelData({ locale: 'ru-RU' }, () => map, () => {});
  assert.equal(data.upstreams.length, 50);
  assert.equal(data.switchOptions.length, 8);
  assert.equal(data.switchOptions[0].value, 'big|0');
  assert.equal(data.switchOptions[7].value, 'big|7');
  // регрессия: активный big|0 вошёл в обрезанный список — подсвечен
  assert.deepEqual(data.switchSelected, ['big|0']);
  for (const value of data.switchSelected) {
    assert.ok(data.switchOptions.some((option) => option.value === value));
  }

  // активный апстрим отброшен обрезкой до 8 → не попадает в selected
  const late = Array.from({ length: 12 }, (_, index) => ({
    index,
    name: `u${index}`,
    type: 'direct',
    active: index === 10,
    detail: `d${index}`,
  }));
  const lateMap = new Map([['big', { snapshot: () => ({ name: 'big', activeIndex: 10, manual: false, upstreams: late }) }]]);
  const lateData = _panelInternals.buildPanelData({ locale: 'ru-RU' }, () => lateMap, () => {});
  assert.equal(lateData.switchOptions.length, 8);
  assert.deepEqual(lateData.switchSelected, []);
});

test('panel data emits immediately and every 1.5s until cleanup', async () => {
  const { map } = makeFakeRuntimes();
  const { def } = capturePanel(() => map);
  const emitted = [];
  const stop = def.data({}, (value) => emitted.push(value), { locale: 'ru-RU' });
  assert.equal(emitted.length, 1);
  assert.equal(typeof stop, 'function');
  const deadline = Date.now() + 4000;
  while (emitted.length < 2 && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(50);
  }
  assert.ok(emitted.length >= 2, `expected periodic emit, got ${emitted.length}`);
  stop();
  const count = emitted.length;
  await sleep(1900);
  assert.equal(emitted.length, count, 'cleanup must stop the timer');
});

test('panel actions: recheck, switch by server|index, auto and invalid values', async () => {
  const { map, calls } = makeFakeRuntimes();
  const { def } = capturePanel(() => map);

  const recheck = await def.actions.recheck({}, { locale: 'ru-RU' });
  assert.deepEqual(recheck, { toast: 'Проверяю апстримы', refresh: true });
  assert.equal(calls.check, 2);

  const switched = await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'demo|1' } });
  assert.deepEqual(switched, { toast: 'Переключаю апстрим', refresh: true });
  assert.deepEqual(calls.switches, [['demo', 1]]);

  // значение без обёртки { value }
  const plain = await def.actions.switch({}, { locale: 'en-US', value: 'other|0' });
  assert.deepEqual(plain, { toast: 'Switching upstream', refresh: true });
  assert.deepEqual(calls.switches, [['demo', 1], ['other', 0]]);

  // невалидные значения: runtime не вызывается, возвращается toast ошибки
  const before = calls.switches.length;
  const invalidValues = [
    undefined,
    { value: '' },
    { value: { value: 'demo' } },
    { value: { value: 'demo|x' } },
    { value: { value: 'demo|-1' } },
    { value: { value: 'unknown|0' } },
    { value: { value: 'demo|9' } },
    { value: { value: 42 } },
  ];
  for (const value of invalidValues) {
    // eslint-disable-next-line no-await-in-loop
    const result = await def.actions.switch({}, { locale: 'ru-RU', value });
    assert.deepEqual(result, { toast: 'Не удалось переключиться' }, `value=${JSON.stringify(value)}`);
  }
  assert.equal(calls.switches.length, before, 'invalid values must not call requestSwitch');

  const auto = await def.actions.auto({}, { locale: 'ru-RU' });
  assert.deepEqual(auto, { toast: 'Автовыбор включён', refresh: true });
  assert.equal(calls.clear, 2);

  // пустой реестр: кнопки всё равно отвечают toast
  const empty = capturePanel(() => new Map()).def;
  assert.deepEqual(await empty.actions.recheck({}, { locale: 'ru-RU' }), { toast: 'Нет настроенных серверов' });
  assert.deepEqual(await empty.actions.auto({}, { locale: 'en-US' }), { toast: 'No servers configured' });
  assert.deepEqual(
    await empty.actions.switch({}, { locale: 'ru-RU', value: { value: 'demo|0' } }),
    { toast: 'Не удалось переключиться' },
  );
});

test('panel shows stopped servers and refuses actions when nothing is running', async () => {
  const map = new Map();
  map.set('stopped_srv', {
    snapshot: () => ({
      name: 'stopped_srv',
      activeIndex: -1,
      manual: false,
      stopped: true,
      disposed: false,
      running: false,
      lastError: 'mcp-manager: server "stopped_srv" is already configured or registered',
      upstreams: [
        { index: 0, name: 'lan-direct', type: 'direct', active: false, detail: 'http://203.0.113.10:7333' },
      ],
    }),
    requestCheck: () => false,
    requestSwitch: () => false,
    clearManual: () => false,
  });
  const { def } = capturePanel(() => map);

  const ru = readPanelData(def, 'ru-RU');
  assert.equal(ru.summary, 'Серверов: 1 · активных: 0');
  assert.deepEqual(ru.upstreams[0], {
    title: 'stopped_srv · lan-direct',
    subtitle: 'direct: http://203.0.113.10:7333',
    trailing: 'остановлен',
    tone: 'bad',
    icon: 'warning',
  });
  const en = readPanelData(def, 'en-US');
  assert.equal(en.upstreams[0].trailing, 'stopped');

  assert.deepEqual(await def.actions.recheck({}, { locale: 'ru-RU' }), { toast: 'Серверы не запущены' });
  assert.deepEqual(await def.actions.auto({}, { locale: 'en-US' }), { toast: 'Servers are not running' });
  assert.deepEqual(
    await def.actions.switch({}, { locale: 'ru-RU', value: { value: 'stopped_srv|0' } }),
    { toast: 'Не удалось переключиться' },
  );
});

test('panel distinguishes an empty config from servers that did not start', () => {
  const noopWarn = () => {};
  const empty = _panelInternals.buildPanelData(
    { locale: 'ru-RU' },
    () => new Map(),
    noopWarn,
    () => ({ configured: 0, invalid: 0 }),
  );
  assert.equal(empty.summary, 'Серверы не настроены');

  const notStarted = _panelInternals.buildPanelData(
    { locale: 'ru-RU' },
    () => new Map(),
    noopWarn,
    () => ({ configured: 2, invalid: 2 }),
  );
  assert.equal(notStarted.summary, 'Серверы не запущены — проверьте конфиг');
  assert.deepEqual(notStarted.upstreams, []);
  assert.deepEqual(notStarted.switchOptions, []);
  assert.deepEqual(notStarted.switchSelected, []);

  const invalidOnly = _panelInternals.buildPanelData(
    { locale: 'en-US' },
    () => new Map(),
    noopWarn,
    () => ({ configured: 0, invalid: 1 }),
  );
  assert.equal(invalidOnly.summary, 'Servers did not start — check config');

  // getInfo бросает — считаем пустым конфигом
  const broken = _panelInternals.buildPanelData(
    { locale: 'ru-RU' },
    () => new Map(),
    noopWarn,
    () => {
      throw new Error('info boom');
    },
  );
  assert.equal(broken.summary, 'Серверы не настроены');
});

test('panel data logs snapshot and getRuntimes failures with throttling', () => {
  const snapshotMap = new Map([['bad', { snapshot() { throw new Error('boom'); } }]]);
  const snapshotPanel = capturePanel(() => snapshotMap);
  for (let i = 0; i < 4; i += 1) readPanelData(snapshotPanel.def, 'ru-RU');
  const snapshotWarns = snapshotPanel.logs.warn.filter((line) => line.includes('snapshot failed'));
  assert.equal(snapshotWarns.length, 1, 'snapshot failure warning must be throttled');
  assert.ok(snapshotWarns[0].includes('boom'));

  const mapPanel = capturePanel(() => {
    throw new Error('map boom');
  });
  for (let i = 0; i < 4; i += 1) readPanelData(mapPanel.def, 'ru-RU');
  const runtimeWarns = mapPanel.logs.warn.filter((line) => line.includes('getRuntimes failed'));
  assert.equal(runtimeWarns.length, 1, 'getRuntimes failure warning must be throttled');
  assert.ok(runtimeWarns[0].includes('map boom'));
});

// -------- редактор серверов/апстримов (prompt-действия) --------

const SAMPLE_SERVERS = {
  demo: {
    mcp: { path: '/', headers: { Authorization: 'Bearer old' } },
    upstreams: [
      { name: 'lan-direct', type: 'direct', url: 'http://203.0.113.10:7333/', headers: { 'X-A': '1' } },
      {
        name: 'lan-ssh',
        type: 'ssh',
        ssh: {
          host: 'demo-lan',
          user: 'alice',
          port: 2222,
          identityFile: '~/.ssh/id_ed25519',
          options: { ServerAliveInterval: 30 },
          extraArgs: ['-4'],
        },
        remoteHost: '203.0.113.10',
        remotePort: 7333,
        localPort: 45999,
        headers: { 'X-B': '2' },
        path: '/mcp',
      },
    ],
  },
};

/** Проверка prompt-эффекта по лимитам dsh-go bridge (effects.js promptEffect). */
function assertPromptValid(prompt, expectedAction) {
  assert.equal(prompt.type, 'prompt');
  assert.equal(prompt.action, expectedAction);
  assert.ok(typeof prompt.title === 'string' && prompt.title.length >= 1 && prompt.title.length <= 24, `title: ${prompt.title}`);
  if (prompt.description !== undefined) {
    assert.ok(prompt.description.length >= 1 && prompt.description.length <= 80, `description: ${prompt.description}`);
  }
  if (prompt.submitLabel !== undefined) {
    assert.ok(prompt.submitLabel.length >= 1 && prompt.submitLabel.length <= 12, `submitLabel: ${prompt.submitLabel}`);
  }
  assert.ok(Array.isArray(prompt.fields) && prompt.fields.length >= 1 && prompt.fields.length <= 3);
  const names = new Set();
  for (const field of prompt.fields) {
    assert.ok(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(field.name), `field name ${field.name}`);
    assert.equal(names.has(field.name), false);
    names.add(field.name);
    assert.ok(['text', 'number', 'toggle', 'select'].includes(field.type));
    assert.ok(field.label.length >= 1 && field.label.length <= 24, `label ${field.label}`);
    if (field.placeholder !== undefined) {
      assert.ok(['text', 'number'].includes(field.type));
      assert.ok(field.placeholder.length >= 1 && field.placeholder.length <= 40, `placeholder ${field.placeholder}`);
    }
    if (field.type === 'text' && field.maxLength !== undefined) {
      assert.ok(Number.isInteger(field.maxLength) && field.maxLength >= 1 && field.maxLength <= 500);
    }
    if (field.type === 'select') {
      assert.ok(Array.isArray(field.options) && field.options.length >= 1 && field.options.length <= 12);
      const values = new Set();
      for (const option of field.options) {
        assert.ok(typeof option.value === 'string' && option.value.length >= 1 && option.value.length <= 64);
        assert.equal(values.has(option.value), false);
        values.add(option.value);
        assert.ok(option.label.length >= 1 && option.label.length <= 24, `option label ${option.label}`);
      }
    }
  }
}

test('parseUpstreamAddress parses direct URLs and ssh addresses', () => {
  const { parseUpstreamAddress } = _panelInternals;
  assert.deepEqual(parseUpstreamAddress('direct', 'http://203.0.113.10:7333/mcp'), {
    ok: true,
    type: 'direct',
    url: 'http://203.0.113.10:7333/mcp',
  });
  assert.deepEqual(parseUpstreamAddress('direct', '  https://example.com/mcp  '), {
    ok: true,
    type: 'direct',
    url: 'https://example.com/mcp',
  });
  assert.deepEqual(parseUpstreamAddress('ssh', 'root@203.0.113.10:2222 127.0.0.1:7333'), {
    ok: true,
    type: 'ssh',
    ssh: { host: '203.0.113.10', user: 'root', port: 2222 },
    remoteHost: '127.0.0.1',
    remotePort: 7333,
  });
  assert.deepEqual(parseUpstreamAddress('ssh', 'demo-lan 198.51.100.5:8080'), {
    ok: true,
    type: 'ssh',
    ssh: { host: 'demo-lan' },
    remoteHost: '198.51.100.5',
    remotePort: 8080,
  });

  const bad = [
    ['direct', ''],
    ['direct', 'ftp://example.com/x'],
    ['direct', 'not a url'],
    ['ssh', 'root@host:22'],
    ['ssh', 'host:0 127.0.0.1:7333'],
    ['ssh', 'host:abc 127.0.0.1:7333'],
    ['ssh', 'host 127.0.0.1:99999'],
    ['ssh', 'host 127.0.0.1'],
    ['ssh', 'host 127.0.0.1:0'],
    ['ssh', '-oProxyCommand=x 127.0.0.1:7333'],
    ['ssh', '::1 127.0.0.1:7333'],
    ['unknown', 'x'],
  ];
  for (const [type, raw] of bad) {
    const result = parseUpstreamAddress(type, raw);
    assert.equal(result.ok, false, `${type}: ${raw}`);
    assert.equal(typeof result.error, 'string');
  }
});

test('parseHeaderLine parses Name: Value and empty-value unset', () => {
  const { parseHeaderLine } = _panelInternals;
  assert.deepEqual(parseHeaderLine('Authorization: Bearer ${credential:X}'), {
    ok: true,
    name: 'Authorization',
    value: 'Bearer ${credential:X}',
    unset: false,
  });
  assert.deepEqual(parseHeaderLine('X-Mode:   '), {
    ok: true,
    name: 'X-Mode',
    value: '',
    unset: true,
  });
  assert.deepEqual(parseHeaderLine(' X-A : value '), {
    ok: true,
    name: 'X-A',
    value: 'value',
    unset: false,
  });
  for (const bad of ['NoColon', ': value', 'Bad Name: v', 'Bad_Name: v', 'X: a\nb']) {
    const result = parseHeaderLine(bad);
    assert.equal(result.ok, false, bad);
  }
});

test('editor action addServer: prompt, cancel, validation and settings ops', async () => {
  const { editor, state } = createFakeEditor(SAMPLE_SERVERS);
  const { def, logs } = capturePanel(() => new Map(), { editor });

  const prompt = await def.actions.addServer({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'addServer');
  assert.deepEqual(prompt.fields.map((field) => [field.name, field.type]), [
    ['name', 'text'],
    ['type', 'select'],
    ['address', 'text'],
  ]);
  assert.equal(prompt.fields[0].required, true);
  assert.equal(prompt.fields[0].maxLength, 32);
  assert.deepEqual(prompt.fields[1].options, [
    { label: 'direct', value: 'direct' },
    { label: 'ssh', value: 'ssh' },
  ]);
  assert.equal(prompt.fields[1].required, true);
  assert.equal(prompt.fields[2].required, true);
  assert.equal(prompt.fields[2].maxLength, 300);
  assert.equal(state.saves.length, 0);
  assertPromptValid(await def.actions.addServer({}, { locale: 'en-US' }), 'addServer');

  // отмена
  assert.deepEqual(
    await def.actions.addServer({}, { locale: 'ru-RU', value: { submitted: false } }),
    { toast: 'Отменено' },
  );
  assert.equal(state.saves.length, 0);

  // успешный direct
  const saved = await def.actions.addServer({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { name: ' fresh ', type: 'direct', address: 'http://127.0.0.1:9/mcp' } },
  });
  assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{
    op: 'set',
    path: ['servers', 'fresh'],
    value: {
      mcp: { path: '/' },
      upstreams: [{ name: 'direct-127.0.0.1', type: 'direct', url: 'http://127.0.0.1:9/mcp' }],
    },
  }]]);
  state.saves.length = 0;

  // ssh-сервер
  const savedSsh = await def.actions.addServer({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { name: 'nas', type: 'ssh', address: 'root@nas.local:2222 198.51.100.23:7333' } },
  });
  assert.deepEqual(savedSsh, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{
    op: 'set',
    path: ['servers', 'nas'],
    value: {
      mcp: { path: '/' },
      upstreams: [{
        name: 'ssh-nas.local',
        type: 'ssh',
        ssh: { host: 'nas.local', user: 'root', port: 2222 },
        remoteHost: '198.51.100.23',
        remotePort: 7333,
      }],
    },
  }]]);
  state.saves.length = 0;

  // ошибки валидации: mutate не вызывается
  const invalidCases = [
    [{ name: 'bad name', type: 'direct', address: 'http://127.0.0.1:9/' }, 'Некорректное имя сервера'],
    [{ name: '__proto__', type: 'direct', address: 'http://127.0.0.1:9/' }, 'Некорректное имя сервера'],
    [{ name: 'constructor', type: 'direct', address: 'http://127.0.0.1:9/' }, 'Некорректное имя сервера'],
    [{ name: 'demo', type: 'direct', address: 'http://127.0.0.1:9/' }, 'Сервер уже существует'],
    [{ name: 'ok', type: 'ftp', address: 'http://127.0.0.1:9/' }, 'Некорректный тип'],
    [{ name: 'ok', type: 'direct', address: 'ftp://host/x' }, 'Некорректный адрес'],
    [{ name: 'ok', type: 'ssh', address: 'root@host:22' }, 'Некорректный адрес'],
  ];
  for (const [values, toast] of invalidCases) {
    // eslint-disable-next-line no-await-in-loop
    const result = await def.actions.addServer({}, { locale: 'ru-RU', value: { submitted: true, values } });
    assert.deepEqual(result, { toast }, JSON.stringify(values));
  }
  assert.equal(state.saves.length, 0);
  assert.equal(logs.warn.length, 0);
});

test('editor action addUpstream: prompt options, unique name and preserved upstreams', async () => {
  const { editor, state } = createFakeEditor({
    demo: SAMPLE_SERVERS.demo,
    solo: {
      mcp: { path: '/' },
      upstreams: [{ name: 'direct-127.0.0.1', type: 'direct', url: 'http://127.0.0.1:1/' }],
    },
  });
  const { def } = capturePanel(() => new Map(), { editor });
  const prompt = await def.actions.addUpstream({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'addUpstream');
  assert.deepEqual(prompt.fields.map((field) => field.name), ['server', 'type', 'address']);
  assert.deepEqual(prompt.fields[0].options, [
    { label: 'demo', value: 'demo' },
    { label: 'solo', value: 'solo' },
  ]);
  assert.equal(prompt.fields[0].required, true);
  assert.equal(prompt.fields[1].required, true);
  assert.deepEqual(
    await def.actions.addUpstream({}, { locale: 'ru-RU', value: { submitted: false } }),
    { toast: 'Отменено' },
  );

  const saved = await def.actions.addUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'demo', type: 'ssh', address: 'bob@ssh2.example:2200 198.51.100.9:7443' } },
  });
  assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
  assert.equal(state.saves.length, 1);
  const op = state.saves[0][0];
  assert.equal(op.op, 'set');
  // Дозапись по индексу длины: существующие апстримы не перезаписываются.
  assert.deepEqual(op.path, ['servers', 'demo', 'upstreams', '2']);
  assert.deepEqual(op.value, {
    name: 'ssh-ssh2.example',
    type: 'ssh',
    ssh: { host: 'ssh2.example', user: 'bob', port: 2200 },
    remoteHost: '198.51.100.9',
    remotePort: 7443,
  });
  state.saves.length = 0;

  // дубль имени → -2
  const collision = await def.actions.addUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'solo', type: 'direct', address: 'http://127.0.0.1:9/next' } },
  });
  assert.deepEqual(collision, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves[0][0].path, ['servers', 'solo', 'upstreams', '1']);
  assert.equal(state.saves[0][0].value.name, 'direct-127.0.0.1-2');
  state.saves.length = 0;

  // невалидные значения
  assert.deepEqual(
    await def.actions.addUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { server: 'nope', type: 'direct', address: 'http://127.0.0.1:9/' } },
    }),
    { toast: 'Некорректная цель' },
  );
  assert.deepEqual(
    await def.actions.addUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { server: 'demo', type: 'direct', address: 'bad' } },
    }),
    { toast: 'Некорректный адрес' },
  );
  assert.equal(state.saves.length, 0);

  // пустой список серверов → тост
  const empty = createFakeEditor({});
  const emptyDef = capturePanel(() => new Map(), { editor: empty.editor }).def;
  assert.deepEqual(
    await emptyDef.actions.addUpstream({}, { locale: 'ru-RU' }),
    { toast: 'Нет серверов — сначала добавьте' },
  );
});

test('editor action editUpstream: target by name, address-only prompt and full field preservation', async () => {
  const { editor, state } = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  const { def } = capturePanel(() => new Map(), { editor });
  const prompt = await def.actions.editUpstream({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'editUpstream');
  // select типа убран: тип определяется по адресу (http(s):// → direct, иначе ssh)
  assert.deepEqual(prompt.fields.map((field) => field.name), ['target', 'address']);
  assert.equal(prompt.fields[0].required, true);
  assert.deepEqual(prompt.fields[0].options, [
    { label: 'demo / lan-direct', value: 'upstream|demo|lan-direct' },
    { label: 'demo / lan-ssh', value: 'upstream|demo|lan-ssh' },
  ]);
  assertPromptValid(await def.actions.editUpstream({}, { locale: 'en-US' }), 'editUpstream');

  // ssh → ssh: обновляются только ssh.host/user/port и remoteHost/remotePort,
  // сохраняются name, identityFile, options, extraArgs, localPort, headers, path.
  const saved = await def.actions.editUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-ssh', address: 'root@new-host.example:2200 198.51.100.7:7443' } },
  });
  assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
  assert.equal(state.saves.length, 1);
  let op = state.saves[0][0];
  assert.equal(op.op, 'set');
  assert.deepEqual(op.path, ['servers', 'demo', 'upstreams', '1']);
  assert.deepEqual(op.value, {
    name: 'lan-ssh',
    type: 'ssh',
    ssh: {
      host: 'new-host.example',
      user: 'root',
      port: 2200,
      identityFile: '~/.ssh/id_ed25519',
      options: { ServerAliveInterval: 30 },
      extraArgs: ['-4'],
    },
    remoteHost: '198.51.100.7',
    remotePort: 7443,
    localPort: 45999,
    headers: { 'X-B': '2' },
    path: '/mcp',
  });
  state.saves.length = 0;

  // ssh → ssh без user/port в адресе: старые user/port удаляются (ssh возьмёт config/agent),
  // остальные поля (identityFile/options/extraArgs/...) сохраняются.
  await def.actions.editUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-ssh', address: 'other-host.example 198.51.100.8:7444' } },
  });
  op = state.saves[0][0];
  assert.deepEqual(op.value.ssh, {
    host: 'other-host.example',
    identityFile: '~/.ssh/id_ed25519',
    options: { ServerAliveInterval: 30 },
    extraArgs: ['-4'],
  });
  assert.equal(op.value.remoteHost, '198.51.100.8');
  assert.equal(op.value.remotePort, 7444);
  assert.equal(op.value.name, 'lan-ssh');
  assert.equal(op.value.localPort, 45999);
  assert.equal(op.value.path, '/mcp');
  state.saves.length = 0;

  // direct → direct: меняется только url, name/headers сохраняются
  await def.actions.editUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-direct', address: 'http://203.0.113.11:7334/' } },
  });
  op = state.saves[0][0];
  assert.deepEqual(op.path, ['servers', 'demo', 'upstreams', '0']);
  assert.deepEqual(op.value, {
    name: 'lan-direct',
    type: 'direct',
    url: 'http://203.0.113.11:7334/',
    headers: { 'X-A': '1' },
  });
  state.saves.length = 0;

  // ssh → direct: name/headers сохраняются, path/localPort/ssh-поля не переносятся
  await def.actions.editUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-ssh', address: 'http://example.test/mcp' } },
  });
  op = state.saves[0][0];
  assert.deepEqual(op.value, {
    name: 'lan-ssh',
    type: 'direct',
    url: 'http://example.test/mcp',
    headers: { 'X-B': '2' },
  });
  state.saves.length = 0;

  // direct → ssh: name/headers сохраняются; path — только если был у старого (у direct нет)
  await def.actions.editUpstream({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-direct', address: 'root@nas.example:22 198.51.100.1:80' } },
  });
  op = state.saves[0][0];
  assert.deepEqual(op.value, {
    name: 'lan-direct',
    type: 'ssh',
    ssh: { host: 'nas.example', user: 'root', port: 22 },
    remoteHost: '198.51.100.1',
    remotePort: 80,
    headers: { 'X-A': '1' },
  });
  state.saves.length = 0;

  // ошибки
  assert.deepEqual(
    await def.actions.editUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|demo|gone', address: 'http://example.test/' } },
    }),
    { toast: 'Цель изменилась — откройте заново' },
  );
  assert.deepEqual(
    await def.actions.editUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'demo|1', address: 'http://example.test/' } },
    }),
    { toast: 'Цель изменилась — откройте заново' },
  );
  assert.deepEqual(
    await def.actions.editUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|nope|lan-direct', address: 'http://example.test/' } },
    }),
    { toast: 'Цель изменилась — откройте заново' },
  );
  assert.deepEqual(
    await def.actions.editUpstream({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|demo|lan-direct', address: 'bad url' } },
    }),
    { toast: 'Некорректный адрес' },
  );
  assert.equal(state.saves.length, 0);
  assert.deepEqual(
    await def.actions.editUpstream({}, { locale: 'ru-RU', value: { submitted: false } }),
    { toast: 'Отменено' },
  );
});

test('editor action remove: target by name, unset by index and last-upstream guard', async () => {
  const { editor, state } = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  const { def } = capturePanel(() => new Map(), { editor });
  const prompt = await def.actions.remove({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'remove');
  assert.deepEqual(prompt.fields.map((field) => field.name), ['target']);
  assert.equal(prompt.fields[0].required, true);
  assert.deepEqual(prompt.fields[0].options, [
    { label: 'demo (сервер)', value: 'server|demo' },
    { label: 'demo / lan-direct', value: 'upstream|demo|lan-direct' },
    { label: 'demo / lan-ssh', value: 'upstream|demo|lan-ssh' },
  ]);
  assertPromptValid(await def.actions.remove({}, { locale: 'en-US' }), 'remove');

  // удалить сервер
  const removedServer = await def.actions.remove({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'server|demo' } },
  });
  assert.deepEqual(removedServer, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{ op: 'unset', path: ['servers', 'demo'] }]]);
  state.saves.length = 0;

  // удалить апстрим
  const removedUpstream = await def.actions.remove({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { target: 'upstream|demo|lan-direct' } },
  });
  assert.deepEqual(removedUpstream, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{ op: 'unset', path: ['servers', 'demo', 'upstreams', '0'] }]]);
  state.saves.length = 0;

  // имя апстрима с '|' всё равно находится (разбор по первым двум '|')
  const weird = createFakeEditor({
    s: {
      mcp: { path: '/' },
      upstreams: [
        { name: 'weird|name', type: 'direct', url: 'http://127.0.0.1:1/' },
        { name: 'other', type: 'direct', url: 'http://127.0.0.1:2/' },
      ],
    },
  });
  const weirdDef = capturePanel(() => new Map(), { editor: weird.editor }).def;
  const weirdPrompt = await weirdDef.actions.remove({}, { locale: 'ru-RU' });
  assert.equal(weirdPrompt.fields[0].options.some((option) => option.value === 'upstream|s|weird|name'), true);
  assert.deepEqual(
    await weirdDef.actions.remove({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|s|weird|name' } },
    }),
    { toast: 'Сохранено', refresh: true },
  );
  assert.deepEqual(weird.state.saves, [[{ op: 'unset', path: ['servers', 's', 'upstreams', '0'] }]]);

  // перестановка апстримов извне: ищем по имени, а не по старому индексу
  const reordered = createFakeEditor({
    s2: {
      mcp: { path: '/' },
      upstreams: [
        { name: 'second', type: 'direct', url: 'http://127.0.0.1:2/' },
        { name: 'first', type: 'direct', url: 'http://127.0.0.1:1/' },
      ],
    },
  });
  const reorderedDef = capturePanel(() => new Map(), { editor: reordered.editor }).def;
  assert.deepEqual(
    await reorderedDef.actions.remove({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|s2|first' } },
    }),
    { toast: 'Сохранено', refresh: true },
  );
  assert.deepEqual(reordered.state.saves, [[{ op: 'unset', path: ['servers', 's2', 'upstreams', '1'] }]]);

  // последний апстрим удалить можно — сервер остаётся с пустым списком
  const solo = createFakeEditor({
    solo: { mcp: { path: '/' }, upstreams: [SAMPLE_SERVERS.demo.upstreams[0]] },
  });
  const soloDef = capturePanel(() => new Map(), { editor: solo.editor }).def;
  assertPromptValid(await soloDef.actions.remove({}, { locale: 'ru-RU' }), 'remove');
  assert.deepEqual(
    await soloDef.actions.remove({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { target: 'upstream|solo|lan-direct' } },
    }),
    { toast: 'Сохранено', refresh: true },
  );
  assert.equal(solo.state.saves.length, 1);
  assert.deepEqual(solo.state.saves[0], [{ op: 'unset', path: ['servers', 'solo', 'upstreams', '0'] }]);

  // цель изменилась/не найдена → тост, без записи
  for (const target of ['bogus', 'server|nope', 'upstream|demo|gone', 'upstream|nope|lan-direct', 'upstream|demo|']) {
    // eslint-disable-next-line no-await-in-loop
    const result = await def.actions.remove({}, { locale: 'ru-RU', value: { submitted: true, values: { target } } });
    assert.deepEqual(result, { toast: 'Цель изменилась — откройте заново' }, target);
  }
  assert.equal(state.saves.length, 0);
  assert.deepEqual(
    await def.actions.remove({}, { locale: 'ru-RU', value: { submitted: false } }),
    { toast: 'Отменено' },
  );
});

test('editor action header: set/unset paths and no secret logging', async () => {
  const { editor, state } = createFakeEditor({ demo: SAMPLE_SERVERS.demo });
  const { def, logs } = capturePanel(() => new Map(), { editor });
  const prompt = await def.actions.header({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'header');
  assert.deepEqual(prompt.fields.map((field) => field.name), ['server', 'header']);
  assert.deepEqual(prompt.fields[0].options, [{ label: 'demo', value: 'demo' }]);
  assert.equal(prompt.fields[0].required, true);
  assert.equal(prompt.fields[1].required, true);
  assert.equal(prompt.fields[1].maxLength, 500);
  assert.ok(prompt.fields[1].placeholder.includes('${credential:...}'));

  // регистронезависимый поиск: 'authorization' обновляет существующий 'Authorization'
  const saved = await def.actions.header({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'demo', header: 'authorization: Bearer SECRET_VALUE' } },
  });
  assert.deepEqual(saved, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{
    op: 'set',
    path: ['servers', 'demo', 'mcp', 'headers', 'Authorization'],
    value: 'Bearer SECRET_VALUE',
  }]]);
  assert.equal(JSON.stringify(logs.warn).includes('SECRET_VALUE'), false);
  state.saves.length = 0;

  // новый заголовок создаётся с введённым именем
  const added = await def.actions.header({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'demo', header: 'X-Trace: 1' } },
  });
  assert.deepEqual(added, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{
    op: 'set',
    path: ['servers', 'demo', 'mcp', 'headers', 'X-Trace'],
    value: '1',
  }]]);
  state.saves.length = 0;

  // пустое значение → unset по фактическому ключу
  const removed = await def.actions.header({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'demo', header: 'AUTHORIZATION:   ' } },
  });
  assert.deepEqual(removed, { toast: 'Сохранено', refresh: true });
  assert.deepEqual(state.saves, [[{
    op: 'unset',
    path: ['servers', 'demo', 'mcp', 'headers', 'Authorization'],
  }]]);
  state.saves.length = 0;

  // удаление отсутствующего заголовка → тост, без записи (mcp/headers не создаются)
  const missing = await def.actions.header({}, {
    locale: 'ru-RU',
    value: { submitted: true, values: { server: 'demo', header: 'X-Gone:   ' } },
  });
  assert.deepEqual(missing, { toast: 'Заголовок не найден' });
  assert.equal(state.saves.length, 0);

  // ошибки
  for (const [values, toast] of [
    [{ server: 'nope', header: 'X: 1' }, 'Некорректная цель'],
    [{ server: 'demo', header: 'NoColon' }, 'Некорректный заголовок'],
    [{ server: 'demo', header: 'Bad Name: 1' }, 'Некорректный заголовок'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await def.actions.header({}, { locale: 'ru-RU', value: { submitted: true, values } });
    assert.deepEqual(result, { toast }, JSON.stringify(values));
  }
  assert.equal(state.saves.length, 0);
  assert.equal(JSON.stringify(logs.warn).includes('NoColon'), false);
  assert.deepEqual(
    await def.actions.header({}, { locale: 'ru-RU', value: { submitted: false } }),
    { toast: 'Отменено' },
  );
});

test('editor actions without editor or with failing saveOps return refusal toasts', async () => {
  // нет редактора: addServer показывает prompt, но сохранение отказывает
  const noEditor = capturePanel(() => new Map());
  const prompt = await noEditor.def.actions.addServer({}, { locale: 'ru-RU' });
  assertPromptValid(prompt, 'addServer');
  assert.deepEqual(
    await noEditor.def.actions.addServer({}, {
      locale: 'ru-RU',
      value: { submitted: true, values: { name: 'fresh', type: 'direct', address: 'http://127.0.0.1:9/' } },
    }),
    { toast: 'Настройки недоступны' },
  );
  for (const action of ['addUpstream', 'editUpstream', 'remove', 'header']) {
    // eslint-disable-next-line no-await-in-loop
    const result = await noEditor.def.actions[action]({}, { locale: 'ru-RU' });
    assert.deepEqual(result, { toast: 'Настройки недоступны' }, action);
  }

  const values = { name: 'fresh', type: 'direct', address: 'http://127.0.0.1:9/' };
  const unavailable = createFakeEditor({ demo: SAMPLE_SERVERS.demo }, { fail: 'unavailable' });
  const unavailableDef = capturePanel(() => new Map(), { editor: unavailable.editor }).def;
  assert.deepEqual(
    await unavailableDef.actions.addServer({}, { locale: 'ru-RU', value: { submitted: true, values } }),
    { toast: 'Настройки недоступны' },
  );
  const failing = createFakeEditor({ demo: SAMPLE_SERVERS.demo }, { fail: 'error' });
  const failingDef = capturePanel(() => new Map(), { editor: failing.editor }).def;
  assert.deepEqual(
    await failingDef.actions.addServer({}, { locale: 'en-US', value: { submitted: true, values } }),
    { toast: 'Save failed' },
  );
  assert.equal(failing.state.saves.length, 1);
});

test('editor actions refuse more than 12 select options', async () => {
  const many = {};
  for (let i = 0; i < 13; i += 1) {
    many[`srv${i}`] = {
      mcp: { path: '/' },
      upstreams: [{ name: 'u', type: 'direct', url: 'http://127.0.0.1:1/' }],
    };
  }
  const { editor } = createFakeEditor(many);
  const { def } = capturePanel(() => new Map(), { editor });
  assert.deepEqual(await def.actions.addUpstream({}, { locale: 'ru-RU' }), { toast: 'Слишком много серверов' });
  assert.deepEqual(await def.actions.header({}, { locale: 'ru-RU' }), { toast: 'Слишком много серверов' });
  assert.deepEqual(await def.actions.editUpstream({}, { locale: 'ru-RU' }), { toast: 'Слишком много целей' });
  assert.deepEqual(await def.actions.remove({}, { locale: 'ru-RU' }), { toast: 'Слишком много целей' });
});
