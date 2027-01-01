/**
 * Нативная панель DSH Go для dsh-mcp-hub.
 *
 * Регистрируется только при наличии сервиса dshGo (ctx.inject внутри, не в
 * top-level inject), поэтому на обычном Host без DSH Go плагин работает как
 * раньше. Панель показывает серверы/апстримы (активен/резерв/ручной выбор),
 * позволяет вручную переключить апстрим, перепроверить все серверы и вернуть
 * автовыбор («Авто»). Секреты (headers/токены/URL с userinfo) в view/data не
 * попадают: только имена, типы, безопасные URL и [user@]host[:port] → host:port.
 */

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

// Публичные парсеры остаются экспортами panel.js (их использует _panelInternals).
export { parseUpstreamAddress, parseHeaderLine, detectAddressType } from './editor-core.js';

const PANEL_ID = 'mcp-hub';
const DATA_INTERVAL_MS = 1500;
const MAX_LIST_ITEMS = 50;
const MAX_OPTIONS = 8;
const MAX_PROMPT_OPTIONS = 12;
const SNAPSHOT_WARN_INTERVAL_MS = 10000;
const RUNTIMES_WARN_INTERVAL_MS = 10000;
const PROMPT_LABEL_MAX = 24;
const TYPE_OPTIONS = Object.freeze([
  Object.freeze({ label: 'direct', value: 'direct' }),
  Object.freeze({ label: 'ssh', value: 'ssh' }),
]);

const TEXTS = {
  ru: {
    title: 'MCP-хаб',
    noServers: 'Серверы не настроены',
    notRunningSummary: 'Серверы не запущены — проверьте конфиг',
    servers: 'Серверов',
    active: 'активных',
    activeLabel: 'активен',
    manualLabel: 'выбран вручную',
    backupLabel: 'резерв',
    stoppedLabel: 'остановлен',
    recheck: 'Проверить',
    auto: 'Авто',
    recheckToast: 'Проверяю апстримы',
    switchToast: 'Переключаю апстрим',
    switchFailed: 'Не удалось переключиться',
    autoToast: 'Автовыбор включён',
    noServersToast: 'Нет настроенных серверов',
    notRunningToast: 'Серверы не запущены',
    hint: 'Ручной выбор держится до кнопки «Авто» или отказа активного апстрима.',
    addServer: 'Добавить сервер',
    addUpstream: 'Добавить апстрим',
    editUpstream: 'Изменить апстрим',
    remove: 'Удалить',
    header: 'Заголовок',
    addServerTitle: 'Новый сервер',
    addUpstreamTitle: 'Новый апстрим',
    editUpstreamTitle: 'Изменить апстрим',
    removeTitle: 'Удалить',
    headerTitle: 'Заголовок MCP',
    addressHelp: 'direct: URL http(s). ssh: user@host:port remoteHost:remotePort',
    removeHelp: 'Сервер или апстрим',
    headerHelp: 'Формат Name: Value; пустое значение удаляет',
    save: 'Сохранить',
    fieldName: 'Имя сервера',
    fieldType: 'Тип',
    fieldAddress: 'Адрес',
    fieldServer: 'Сервер',
    fieldTarget: 'Что изменить',
    fieldHeader: 'Заголовок',
    placeholderName: 'my-server',
    placeholderAddress: 'URL или user@ssh host:port',
    placeholderHeader: 'Authorization: Bearer ${credential:...}',
    saved: 'Сохранено',
    cancelled: 'Отменено',
    noSettings: 'Настройки недоступны',
    saveFailed: 'Не удалось сохранить',
    invalidName: 'Некорректное имя сервера',
    invalidType: 'Некорректный тип',
    invalidAddress: 'Некорректный адрес',
    invalidTarget: 'Некорректная цель',
    invalidHeader: 'Некорректный заголовок',
    serverExists: 'Сервер уже существует',
    noServersAction: 'Нет серверов — сначала добавьте',
    noUpstreams: 'Нет апстримов',
    tooManyServers: 'Слишком много серверов',
    tooManyTargets: 'Слишком много целей',
    serverTag: 'сервер',
    targetStale: 'Цель изменилась — откройте заново',
    headerNotFound: 'Заголовок не найден',
  },
  en: {
    title: 'MCP hub',
    noServers: 'No servers configured',
    notRunningSummary: 'Servers did not start — check config',
    servers: 'Servers',
    active: 'active',
    activeLabel: 'active',
    manualLabel: 'manual',
    backupLabel: 'backup',
    stoppedLabel: 'stopped',
    recheck: 'Recheck',
    auto: 'Auto',
    recheckToast: 'Rechecking upstreams',
    switchToast: 'Switching upstream',
    switchFailed: 'Switch failed',
    autoToast: 'Auto mode enabled',
    noServersToast: 'No servers configured',
    notRunningToast: 'Servers are not running',
    hint: 'A manual choice stays until "Auto" or until the active upstream fails.',
    addServer: 'Add server',
    addUpstream: 'Add upstream',
    editUpstream: 'Edit upstream',
    remove: 'Remove',
    header: 'Header',
    addServerTitle: 'New server',
    addUpstreamTitle: 'New upstream',
    editUpstreamTitle: 'Edit upstream',
    removeTitle: 'Remove',
    headerTitle: 'MCP header',
    addressHelp: 'direct: http(s) URL. ssh: user@host:port remoteHost:remotePort',
    removeHelp: 'Server or upstream',
    headerHelp: 'Format Name: Value; empty value removes',
    save: 'Save',
    fieldName: 'Server name',
    fieldType: 'Type',
    fieldAddress: 'Address',
    fieldServer: 'Server',
    fieldTarget: 'Target',
    fieldHeader: 'Header',
    placeholderName: 'my-server',
    placeholderAddress: 'URL or user@ssh host:port',
    placeholderHeader: 'Authorization: Bearer ${credential:...}',
    saved: 'Saved',
    cancelled: 'Cancelled',
    noSettings: 'Settings unavailable',
    saveFailed: 'Save failed',
    invalidName: 'Invalid server name',
    invalidType: 'Invalid type',
    invalidAddress: 'Invalid address',
    invalidTarget: 'Invalid target',
    invalidHeader: 'Invalid header',
    serverExists: 'Server already exists',
    noServersAction: 'Add a server first',
    noUpstreams: 'No upstreams',
    tooManyServers: 'Too many servers',
    tooManyTargets: 'Too many targets',
    serverTag: 'server',
    targetStale: 'Target changed — reopen',
    headerNotFound: 'Header not found',
  },
  zh: {
    title: 'MCP 中心',
    noServers: '未配置服务器',
    notRunningSummary: '服务器未启动 — 请检查配置',
    servers: '服务器',
    active: '活动',
    activeLabel: '活动',
    manualLabel: '手动选择',
    backupLabel: '备用',
    stoppedLabel: '已停止',
    recheck: '检查',
    auto: '自动',
    recheckToast: '正在检查上游',
    switchToast: '正在切换上游',
    switchFailed: '切换失败',
    autoToast: '已启用自动选择',
    noServersToast: '未配置服务器',
    notRunningToast: '服务器未启动',
    hint: '手动选择会保持到点击“自动”或活动上游失效为止。',
    addServer: '添加服务器',
    addUpstream: '添加上游',
    editUpstream: '修改上游',
    remove: '删除',
    header: '请求头',
    addServerTitle: '新服务器',
    addUpstreamTitle: '新上游',
    editUpstreamTitle: '修改上游',
    removeTitle: '删除',
    headerTitle: 'MCP 请求头',
    addressHelp: 'direct: http(s) URL。ssh: user@host:port remoteHost:remotePort',
    removeHelp: '服务器或上游',
    headerHelp: '格式 Name: Value；空值删除',
    save: '保存',
    fieldName: '服务器名称',
    fieldType: '类型',
    fieldAddress: '地址',
    fieldServer: '服务器',
    fieldTarget: '修改对象',
    fieldHeader: '请求头',
    placeholderName: 'my-server',
    placeholderAddress: 'URL 或 user@ssh host:port',
    placeholderHeader: 'Authorization: Bearer ${credential:...}',
    saved: '已保存',
    cancelled: '已取消',
    noSettings: '设置不可用',
    saveFailed: '保存失败',
    invalidName: '服务器名称无效',
    invalidType: '类型无效',
    invalidAddress: '地址无效',
    invalidTarget: '目标无效',
    invalidHeader: '请求头无效',
    serverExists: '服务器已存在',
    noServersAction: '没有服务器 — 请先添加',
    noUpstreams: '没有上游',
    tooManyServers: '服务器过多',
    tooManyTargets: '目标过多',
    serverTag: '服务器',
    targetStale: '目标已变更 — 请重新打开',
    headerNotFound: '未找到请求头',
  },
};

function textsFor(locale) {
  const value = typeof locale === 'string' ? locale.toLowerCase() : '';
  if (value.startsWith('en')) return TEXTS.en;
  if (value.startsWith('zh')) return TEXTS.zh;
  return TEXTS.ru;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Разбор значения target из prompt-select:
 * `server|<server>` или `upstream|<server>|<name>` (имя апстрима может содержать '|',
 * поэтому делим только по первым двум разделителям).
 */
function parseTargetValue(raw) {
  const text = typeof raw === 'string' ? raw : '';
  if (text.startsWith('server|')) {
    const server = text.slice('server|'.length);
    return server.length > 0 ? { kind: 'server', server } : null;
  }
  if (text.startsWith('upstream|')) {
    const rest = text.slice('upstream|'.length);
    const separator = rest.indexOf('|');
    if (separator <= 0) return null;
    const server = rest.slice(0, separator);
    const name = rest.slice(separator + 1);
    if (name.length === 0) return null;
    return { kind: 'upstream', server, name };
  }
  return null;
}

function serverSelectOptions(servers) {
  return Object.keys(servers)
    .slice(0, MAX_PROMPT_OPTIONS)
    .map((name) => ({ label: clipPromptLabel(name), value: name }));
}

/** Плоский список апстримов всех серверов для select-полей редактора. */
function upstreamEntries(servers) {
  const list = [];
  for (const [server, raw] of Object.entries(servers)) {
    if (!isPlainObject(raw)) continue;
    const upstreams = Array.isArray(raw.upstreams) ? raw.upstreams : [];
    for (let index = 0; index < upstreams.length; index += 1) {
      const upstream = upstreams[index];
      const name = isPlainObject(upstream) && typeof upstream.name === 'string' && upstream.name.length > 0
        ? upstream.name
        : `#${index}`;
      list.push({ server, index, name, upstream });
    }
  }
  return list;
}

function isPromptSubmission(value) {
  return isPlainObject(value) && typeof value.submitted === 'boolean';
}

function submittedValues(event) {
  const value = event?.value;
  if (!isPlainObject(value) || value.submitted !== true) return {};
  return isPlainObject(value.values) ? value.values : {};
}

/** Подпись опции prompt-select ограничена 24 символами (лимит dsh-go bridge). */
function clipPromptLabel(text) {
  const value = String(text ?? '');
  if (value.length <= PROMPT_LABEL_MAX) return value;
  return `${value.slice(0, PROMPT_LABEL_MAX - 1)}…`;
}

function throttleWarn(warn, warnState, key, intervalMs, message) {
  const now = Date.now();
  if (warnState) {
    if (now - (warnState[key] ?? 0) < intervalMs) return;
    warnState[key] = now;
  }
  try {
    if (typeof warn === 'function') warn(message);
  } catch {
    // ignore
  }
}

function runtimeMapOf(getRuntimes, warn, warnState) {
  try {
    const map = typeof getRuntimes === 'function' ? getRuntimes() : null;
    if (map && typeof map.get === 'function' && typeof map.values === 'function') return map;
  } catch (error) {
    throttleWarn(
      warn,
      warnState,
      'lastRuntimeWarnAt',
      RUNTIMES_WARN_INTERVAL_MS,
      `dsh-mcp-hub: panel getRuntimes failed: ${errorMessage(error)}`,
    );
  }
  return null;
}

function runtimeList(getRuntimes, warn, warnState) {
  const map = runtimeMapOf(getRuntimes, warn, warnState);
  if (!map) return [];
  try {
    return [...map.values()];
  } catch (error) {
    throttleWarn(
      warn,
      warnState,
      'lastRuntimeWarnAt',
      RUNTIMES_WARN_INTERVAL_MS,
      `dsh-mcp-hub: panel getRuntimes failed: ${errorMessage(error)}`,
    );
    return [];
  }
}

/**
 * Собрать data-модель панели из снимков runtime'ов.
 * @param caps caps от хоста (locale)
 * @param getRuntimes () => Map<name, runtime>
 * @param warn логгер предупреждений
 * @param getInfo () => ({ configured, invalid }) — сколько серверов задано/пропущено
 * @param warnState общее состояние троттлинга warn (опционально)
 */
function buildPanelData(caps, getRuntimes, warn, getInfo, warnState) {
  const safeWarn = typeof warn === 'function' ? warn : () => {};
  const t = textsFor(caps?.locale);
  const snapshots = [];
  for (const runtime of runtimeList(getRuntimes, safeWarn, warnState)) {
    if (!runtime || typeof runtime.snapshot !== 'function') continue;
    try {
      const snap = runtime.snapshot();
      if (snap && typeof snap === 'object') snapshots.push(snap);
    } catch (error) {
      // Сбой snapshot логируем не чаще раза в ~10 с, чтобы не спамить каждые 1.5 с.
      throttleWarn(
        safeWarn,
        warnState,
        'lastSnapshotWarnAt',
        SNAPSHOT_WARN_INTERVAL_MS,
        `dsh-mcp-hub: panel snapshot failed: ${errorMessage(error)}`,
      );
    }
  }
  if (snapshots.length === 0) {
    // Различаем пустой конфиг и «серверы заданы, но не запустились» (ошибки конфига/старта).
    let configured = 0;
    let invalid = 0;
    try {
      const info = typeof getInfo === 'function' ? getInfo() : null;
      if (info && typeof info === 'object') {
        configured = Number(info.configured) || 0;
        invalid = Number(info.invalid) || 0;
      }
    } catch {
      // ignore
    }
    const summary = configured > 0 || invalid > 0 ? t.notRunningSummary : t.noServers;
    return { summary, upstreams: [], switchOptions: [], switchSelected: [], hint: t.hint };
  }

  let activeCount = 0;
  const upstreams = [];
  const switchOptions = [];
  // Активные апстримы по серверам (для подсветки selected), потом фильтруются по обрезанному списку.
  const activeValues = [];
  for (const snap of snapshots) {
    const server = String(snap.name ?? '');
    const running = snap.running !== false && snap.stopped !== true && snap.disposed !== true;
    if (running && typeof snap.activeIndex === 'number' && snap.activeIndex >= 0) activeCount += 1;
    const manual = snap.manual === true && running;
    const list = Array.isArray(snap.upstreams) ? snap.upstreams : [];
    if (list.length === 0) {
      upstreams.push({
        title: server,
        subtitle: t.noUpstreams,
        trailing: running ? '' : t.stoppedLabel,
        tone: !running ? 'bad' : 'muted',
        icon: !running ? 'warning' : 'server',
      });
    }
    for (const upstream of list) {
      if (!upstream || typeof upstream !== 'object') continue;
      const type = upstream.type === 'ssh' ? 'ssh' : 'direct';
      const active = running && upstream.active === true;
      const name = String(upstream.name ?? '');
      upstreams.push({
        title: `${server} · ${name}`,
        subtitle: `${type}: ${String(upstream.detail ?? '')}`,
        trailing: !running ? t.stoppedLabel : active ? (manual ? t.manualLabel : t.activeLabel) : t.backupLabel,
        tone: !running ? 'bad' : active ? (manual ? 'warn' : 'good') : 'muted',
        icon: !running ? 'warning' : type === 'ssh' ? 'terminal' : 'globe',
      });
      const activeValue = `${server}|${String(upstream.index ?? '')}`;
      if (active) activeValues.push(activeValue);
      switchOptions.push({
        label: `${server} → ${name}`,
        value: activeValue,
      });
    }
  }

  const limited = switchOptions.slice(0, MAX_OPTIONS);
  const shown = new Set(limited.map((option) => option.value));
  const switchSelected = activeValues.filter((value) => shown.has(value));
  return {
    summary: `${t.servers}: ${snapshots.length} · ${t.active}: ${activeCount}`,
    upstreams: upstreams.slice(0, MAX_LIST_ITEMS),
    switchOptions: limited,
    switchSelected,
    hint: t.hint,
  };
}

/**
 * Зарегистрировать нативную панель 'mcp-hub' в DSH Go.
 * Никогда не бросает: без dshGo (или при ошибке регистрации) просто возвращает
 * управление (ошибка — в log.warn).
 *
 * @param ctx контекст плагина (Cordis)
 * @param options.getRuntimes () => Map<name, runtime> (runtime: snapshot/requestCheck/requestSwitch/clearManual)
 * @param options.getInfo () => ({ configured, invalid }) — сводка конфига для «не запущены»
 * @param options.editor { getServers, saveOps } — чтение/запись servers через settings.mutate
 * @param options.log логгер плагина (нужен только warn)
 */
export function registerMcpHubPanel(ctx, { getRuntimes, getInfo, editor, log } = {}) {
  const warn = (message) => {
    try {
      if (log && typeof log.warn === 'function') log.warn(message);
    } catch {
      // ignore
    }
  };
  /** Общее состояние троттлинга warn (snapshot/getRuntimes) на одну регистрацию панели. */
  const warnState = { lastSnapshotWarnAt: 0, lastRuntimeWarnAt: 0 };

  const view = (scope, caps) => {
    const t = textsFor(caps?.locale);
    return {
      type: 'stack',
      title: t.title,
      children: [
        { type: 'text', text: { $: 'data.summary' }, tone: 'muted' },
        { type: 'list', items: { $: 'data.upstreams' } },
        {
          type: 'options',
          id: 'switch',
          selected: { $: 'data.switchSelected' },
          options: { $: 'data.switchOptions' },
        },
        {
          type: 'actions',
          items: [
            { label: t.recheck, action: 'recheck', icon: 'refresh', style: 'primary' },
            { label: t.auto, action: 'auto', icon: 'repeat' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: t.addServer, action: 'addServer', icon: 'add' },
            { label: t.addUpstream, action: 'addUpstream', icon: 'link' },
            { label: t.editUpstream, action: 'editUpstream', icon: 'edit' },
            { label: t.remove, action: 'remove', icon: 'remove' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: t.header, action: 'header', icon: 'document' },
          ],
        },
        { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
      ],
    };
  };

  const data = (scope, emit, caps) => {
    const tick = () => {
      try {
        if (typeof emit === 'function') {
          emit(buildPanelData(caps, getRuntimes, warn, getInfo, warnState));
        }
      } catch (error) {
        warn(`dsh-mcp-hub: panel data error: ${errorMessage(error)}`);
      }
    };
    tick();
    const timer = setInterval(tick, DATA_INTERVAL_MS);
    if (typeof timer?.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  };

  const localeOf = (event) => (event && typeof event.locale === 'string' ? event.locale : undefined);

  const editorOf = () => (
    editor && typeof editor.getServers === 'function' && typeof editor.saveOps === 'function'
      ? editor
      : null
  );
  /** Текущие servers из редактора (глубокая копия); null — редактор/настройки недоступны. */
  const serversOf = () => {
    const ed = editorOf();
    if (!ed) return null;
    try {
      const value = ed.getServers();
      return isPlainObject(value) ? value : {};
    } catch (error) {
      warn(`dsh-mcp-hub: panel getServers failed: ${errorMessage(error)}`);
      return {};
    }
  };
  const saveOps = async (ops, t) => {
    const ed = editorOf();
    if (!ed) return { toast: t.noSettings };
    let result;
    try {
      result = await ed.saveOps(ops);
    } catch {
      result = { ok: false };
    }
    if (!result || result.ok !== true) {
      if (result && result.error === 'unavailable') return { toast: t.noSettings };
      return { toast: t.saveFailed };
    }
    return { toast: t.saved, refresh: true };
  };

  const addressFields = (t) => [
    { name: 'type', type: 'select', label: t.fieldType, required: true, options: TYPE_OPTIONS },
    { name: 'address', type: 'text', label: t.fieldAddress, required: true, placeholder: t.placeholderAddress, maxLength: 300 },
  ];

  const actions = {
    recheck: async (scope, event) => {
      const t = textsFor(localeOf(event));
      const runtimes = runtimeList(getRuntimes, warn, warnState);
      let accepted = 0;
      for (const runtime of runtimes) {
        try {
          if (runtime && typeof runtime.requestCheck === 'function' && runtime.requestCheck() !== false) {
            accepted += 1;
          }
        } catch {
          // ignore
        }
      }
      if (accepted === 0) {
        return { toast: runtimes.length === 0 ? t.noServersToast : t.notRunningToast };
      }
      return { toast: t.recheckToast, refresh: true };
    },
    switch: async (scope, event) => {
      const t = textsFor(localeOf(event));
      const raw = event?.value?.value ?? event?.value;
      if (typeof raw !== 'string' || raw.length === 0) return { toast: t.switchFailed };
      const separator = raw.lastIndexOf('|');
      if (separator <= 0) return { toast: t.switchFailed };
      const server = raw.slice(0, separator);
      const indexText = raw.slice(separator + 1);
      if (!/^\d+$/.test(indexText)) return { toast: t.switchFailed };
      const index = Number(indexText);
      const map = runtimeMapOf(getRuntimes, warn, warnState);
      const runtime = map ? map.get(server) : undefined;
      if (!runtime || typeof runtime.requestSwitch !== 'function') return { toast: t.switchFailed };
      let ok;
      try {
        ok = runtime.requestSwitch(index);
      } catch {
        ok = false;
      }
      if (ok === false) return { toast: t.switchFailed };
      return { toast: t.switchToast, refresh: true };
    },
    auto: async (scope, event) => {
      const t = textsFor(localeOf(event));
      const runtimes = runtimeList(getRuntimes, warn, warnState);
      let accepted = 0;
      for (const runtime of runtimes) {
        try {
          if (runtime && typeof runtime.clearManual === 'function' && runtime.clearManual() !== false) {
            accepted += 1;
          }
        } catch {
          // ignore
        }
      }
      if (accepted === 0) {
        return { toast: runtimes.length === 0 ? t.noServersToast : t.notRunningToast };
      }
      return { toast: t.autoToast, refresh: true };
    },
    addServer: async (scope, event) => {
      const t = textsFor(localeOf(event));
      if (isPromptSubmission(event?.value)) {
        if (event.value.submitted !== true) return { toast: t.cancelled };
        const values = submittedValues(event);
        const name = typeof values.name === 'string' ? values.name.trim() : '';
        if (!SERVER_NAME_PATTERN.test(name) || FORBIDDEN_SERVER_NAMES.has(name)) {
          return { toast: t.invalidName };
        }
        const type = values.type === 'ssh' || values.type === 'direct' ? values.type : null;
        if (!type) return { toast: t.invalidType };
        const parsed = parseUpstreamAddress(type, values.address);
        if (!parsed.ok) return { toast: t.invalidAddress };
        const servers = serversOf();
        if (!servers) return { toast: t.noSettings };
        if (Object.hasOwn(servers, name)) return { toast: t.serverExists };
        const upstream = upstreamFromParsed(parsed, uniqueUpstreamName([], upstreamBaseName(parsed)));
        return await saveOps(
          [{
            op: 'set',
            path: ['servers', name],
            value: { mcp: { path: '/' }, upstreams: [upstream] },
          }],
          t,
        );
      }
      return {
        type: 'prompt',
        action: 'addServer',
        title: t.addServerTitle,
        description: t.addressHelp,
        submitLabel: t.save,
        fields: [
          {
            name: 'name',
            type: 'text',
            label: t.fieldName,
            required: true,
            placeholder: t.placeholderName,
            maxLength: 32,
          },
          ...addressFields(t),
        ],
      };
    },
    addUpstream: async (scope, event) => {
      const t = textsFor(localeOf(event));
      if (isPromptSubmission(event?.value)) {
        if (event.value.submitted !== true) return { toast: t.cancelled };
        const values = submittedValues(event);
        const servers = serversOf();
        if (!servers) return { toast: t.noSettings };
        const serverName = typeof values.server === 'string' ? values.server : '';
        const server = Object.hasOwn(servers, serverName) ? servers[serverName] : undefined;
        if (!isPlainObject(server)) return { toast: t.invalidTarget };
        const type = values.type === 'ssh' || values.type === 'direct' ? values.type : null;
        if (!type) return { toast: t.invalidType };
        const parsed = parseUpstreamAddress(type, values.address);
        if (!parsed.ok) return { toast: t.invalidAddress };
        const existing = Array.isArray(server.upstreams) ? server.upstreams : [];
        const names = existing.map((item) => (
          isPlainObject(item) && typeof item.name === 'string' ? item.name : ''
        ));
        const upstream = upstreamFromParsed(parsed, uniqueUpstreamName(names, upstreamBaseName(parsed)));
        return await saveOps(
          [{
            op: 'set',
            // Дозапись в конец массива по индексу длины (applyPathOp это поддерживает):
            // не перезаписываем весь сервер и не теряем параллельные правки.
            path: ['servers', serverName, 'upstreams', String(existing.length)],
            value: upstream,
          }],
          t,
        );
      }
      const servers = serversOf();
      if (!servers) return { toast: t.noSettings };
      const names = Object.keys(servers);
      if (names.length === 0) return { toast: t.noServersAction };
      if (names.length > MAX_PROMPT_OPTIONS) return { toast: t.tooManyServers };
      return {
        type: 'prompt',
        action: 'addUpstream',
        title: t.addUpstreamTitle,
        description: t.addressHelp,
        submitLabel: t.save,
        fields: [
          {
            name: 'server',
            type: 'select',
            label: t.fieldServer,
            required: true,
            options: serverSelectOptions(servers),
          },
          ...addressFields(t),
        ],
      };
    },
    editUpstream: async (scope, event) => {
      const t = textsFor(localeOf(event));
      if (isPromptSubmission(event?.value)) {
        if (event.value.submitted !== true) return { toast: t.cancelled };
        const values = submittedValues(event);
        const servers = serversOf();
        if (!servers) return { toast: t.noSettings };
        const target = parseTargetValue(values.target);
        if (!target || target.kind !== 'upstream') return { toast: t.targetStale };
        const server = Object.hasOwn(servers, target.server) ? servers[target.server] : undefined;
        if (!isPlainObject(server)) return { toast: t.targetStale };
        const upstreams = Array.isArray(server.upstreams) ? server.upstreams : [];
        // Ищем апстрим по имени (первый match): индекс мог сдвинуться после внешней правки.
        const index = upstreams.findIndex((item) => isPlainObject(item) && item.name === target.name);
        if (index < 0) return { toast: t.targetStale };
        const type = detectAddressType(values.address);
        const parsed = parseUpstreamAddress(type, values.address);
        if (!parsed.ok) return { toast: t.invalidAddress };
        const otherNames = upstreams
          .filter((_, i) => i !== index)
          .map((item) => (isPlainObject(item) && typeof item.name === 'string' ? item.name : ''));
        const replacement = replaceUpstream(
          upstreams[index],
          parsed,
          uniqueUpstreamName(otherNames, upstreamBaseName(parsed)),
        );
        return await saveOps(
          [{
            op: 'set',
            path: ['servers', target.server, 'upstreams', String(index)],
            value: replacement,
          }],
          t,
        );
      }
      const servers = serversOf();
      if (!servers) return { toast: t.noSettings };
      const entries = upstreamEntries(servers);
      if (entries.length === 0) return { toast: t.noUpstreams };
      if (entries.length > MAX_PROMPT_OPTIONS) return { toast: t.tooManyTargets };
      return {
        type: 'prompt',
        action: 'editUpstream',
        title: t.editUpstreamTitle,
        description: t.addressHelp,
        submitLabel: t.save,
        fields: [
          {
            name: 'target',
            type: 'select',
            label: t.fieldTarget,
            required: true,
            options: entries.map((entry) => ({
              label: clipPromptLabel(`${entry.server} / ${entry.name}`),
              value: `upstream|${entry.server}|${entry.name}`,
            })),
          },
          {
            name: 'address',
            type: 'text',
            label: t.fieldAddress,
            required: true,
            placeholder: t.placeholderAddress,
            maxLength: 300,
          },
        ],
      };
    },
    remove: async (scope, event) => {
      const t = textsFor(localeOf(event));
      if (isPromptSubmission(event?.value)) {
        if (event.value.submitted !== true) return { toast: t.cancelled };
        const values = submittedValues(event);
        const servers = serversOf();
        if (!servers) return { toast: t.noSettings };
        const target = parseTargetValue(values.target);
        if (!target) return { toast: t.targetStale };
        if (target.kind === 'server') {
          if (!Object.hasOwn(servers, target.server)) return { toast: t.targetStale };
          return await saveOps([{ op: 'unset', path: ['servers', target.server] }], t);
        }
        // upstream: ищем по имени (первый match), индекс мог сдвинуться после внешней правки.
        const server = Object.hasOwn(servers, target.server) ? servers[target.server] : undefined;
        if (!isPlainObject(server)) return { toast: t.targetStale };
        const upstreams = Array.isArray(server.upstreams) ? server.upstreams : [];
        const index = upstreams.findIndex((item) => isPlainObject(item) && item.name === target.name);
        if (index < 0) return { toast: t.targetStale };
        return await saveOps(
          [{ op: 'unset', path: ['servers', target.server, 'upstreams', String(index)] }],
          t,
        );
      }
      const servers = serversOf();
      if (!servers) return { toast: t.noSettings };
      const names = Object.keys(servers);
      if (names.length === 0) return { toast: t.noServersAction };
      const options = [];
      for (const name of names) {
        options.push({
          label: clipPromptLabel(`${name} (${t.serverTag})`),
          value: `server|${name}`,
        });
      }
      for (const entry of upstreamEntries(servers)) {
        options.push({
          label: clipPromptLabel(`${entry.server} / ${entry.name}`),
          value: `upstream|${entry.server}|${entry.name}`,
        });
      }
      if (options.length > MAX_PROMPT_OPTIONS) return { toast: t.tooManyTargets };
      return {
        type: 'prompt',
        action: 'remove',
        title: t.removeTitle,
        description: t.removeHelp,
        submitLabel: t.remove,
        fields: [
          {
            name: 'target',
            type: 'select',
            label: t.fieldTarget,
            required: true,
            options,
          },
        ],
      };
    },
    header: async (scope, event) => {
      const t = textsFor(localeOf(event));
      if (isPromptSubmission(event?.value)) {
        if (event.value.submitted !== true) return { toast: t.cancelled };
        const values = submittedValues(event);
        const servers = serversOf();
        if (!servers) return { toast: t.noSettings };
        const serverName = typeof values.server === 'string' ? values.server : '';
        if (!Object.hasOwn(servers, serverName)) return { toast: t.invalidTarget };
        const server = servers[serverName];
        if (!isPlainObject(server)) return { toast: t.invalidTarget };
        const parsed = parseHeaderLine(values.header);
        if (!parsed.ok) return { toast: t.invalidHeader };
        // Имена заголовков регистронезависимы: ищем существующий ключ и пишем/удаляем
        // по фактическому ключу (не создаём пустые mcp/headers при удалении).
        const headers = isPlainObject(server.mcp) && isPlainObject(server.mcp.headers)
          ? server.mcp.headers
          : {};
        const lower = parsed.name.toLowerCase();
        const existingKey = Object.keys(headers).find((key) => key.toLowerCase() === lower);
        if (parsed.unset) {
          if (existingKey === undefined) return { toast: t.headerNotFound };
          return await saveOps(
            [{ op: 'unset', path: ['servers', serverName, 'mcp', 'headers', existingKey] }],
            t,
          );
        }
        return await saveOps(
          [{
            op: 'set',
            path: ['servers', serverName, 'mcp', 'headers', existingKey ?? parsed.name],
            value: parsed.value,
          }],
          t,
        );
      }
      const servers = serversOf();
      if (!servers) return { toast: t.noSettings };
      const names = Object.keys(servers);
      if (names.length === 0) return { toast: t.noServersAction };
      if (names.length > MAX_PROMPT_OPTIONS) return { toast: t.tooManyServers };
      return {
        type: 'prompt',
        action: 'header',
        title: t.headerTitle,
        description: t.headerHelp,
        submitLabel: t.save,
        fields: [
          {
            name: 'server',
            type: 'select',
            label: t.fieldServer,
            required: true,
            options: serverSelectOptions(servers),
          },
          {
            name: 'header',
            type: 'text',
            label: t.fieldHeader,
            required: true,
            placeholder: t.placeholderHeader,
            maxLength: 500,
          },
        ],
      };
    },
  };

  try {
    if (!ctx || typeof ctx.inject !== 'function') return;
    ctx.inject(['dshGo'], (child) => {
      try {
        const dshGo = child?.dshGo;
        if (!dshGo || typeof dshGo.panel !== 'function') return;
        dshGo.panel(PANEL_ID, { view, data, actions });
      } catch (error) {
        warn(`dsh-mcp-hub: cannot register the DSH Go panel: ${errorMessage(error)}`);
      }
    });
  } catch (error) {
    warn(`dsh-mcp-hub: cannot register the DSH Go panel: ${errorMessage(error)}`);
  }
}

export const _panelInternals = {
  PANEL_ID,
  TEXTS,
  textsFor,
  buildPanelData,
  parseUpstreamAddress,
  parseHeaderLine,
  clipPromptLabel,
  detectAddressType,
  parseTargetValue,
};
