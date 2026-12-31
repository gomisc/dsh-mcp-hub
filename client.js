/**
 * @sh4de/dsh-mcp-hub — веб-клиент (DSH Web UI): секция настроек «MCP-хаб»
 * (settings.section, id 'mcp-hub') с просмотром статусов и полным
 * редактированием серверов/апстримов/заголовков через Remote-сервис mcpHub.
 *
 * Формат — динамический client-плагин ModuleLoader: window.__ModuleLoader__.load
 * ({id:'@sh4de/dsh-mcp-hub', factory(require){...}}). Remote-дескриптор mcpHub собирается
 * встроенным RemoteInfo (копия @deepseek-ai/dsh-typert-protocol/src/remote-info.ts)
 * и монтируется через ctx.remote.$mount; секция регистрируется в слот
 * settings.section. Секреты (значения заголовков, userinfo/query/pathname URL,
 * identityFile/options/extraArgs) не запрашиваются и не показываются: только
 * headerNames и безопасные подписи (origin для direct, host→host для ssh).
 */
window.__ModuleLoader__.load({
  id: '@sh4de/dsh-mcp-hub',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const zod = require('zod');
    let primitives = null;
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    } catch {
      primitives = null;
    }
    const PrimitiveButton = primitives && typeof primitives.Button === 'function' ? primitives.Button : null;
    const PrimitiveInput = primitives && typeof primitives.Input === 'function' ? primitives.Input : null;

    // ------------------------------------------------------------------
    // RemoteInfo (портировано из @deepseek-ai/dsh-typert-protocol/src/remote-info.ts)
    // ------------------------------------------------------------------

    function createTypertRemoteInfo(spec, zodRuntime) {
      return new RemoteInfo(spec, zodRuntime);
    }

    class RemoteInfo {
      constructor(spec, zodRuntime) {
        this.spec = spec;
        this.zod = zodRuntime;
        this.index = undefined;
      }

      get package() {
        return this.spec.package;
      }

      get descriptors() {
        return this.resolve().descriptors;
      }

      get methods() {
        return this.resolve().methods;
      }

      resolve() {
        if (this.index !== undefined) return this.index;
        const zodRuntime = this.zod;
        const descriptors = [];
        const methods = Object.create(null);
        for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
          const separator = endpoint.indexOf('/');
          const namespace = endpoint.slice(0, separator);
          const method = endpoint.slice(separator + 1);
          const parameters = definition.parameters.map((parameter) => ({ ...parameter, wire: parameter.wire ?? parameter.name }));
          const descriptor = {
            ...definition,
            id: `${this.spec.package}#${endpoint}`,
            namespace,
            method,
            parameters,
            result: definition.result.description === undefined ? definition.result : new ResultValue(definition.result),
          };
          if (definition.invocation.kind === 'direct') {
            const inputs = [];
            const direct = Object.assign(descriptor, {
              input(options) {
                const strict = options && options.strict === true;
                return (inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zodRuntime));
              },
              invoke(remote, input, signal) {
                const named = input;
                const values = parameters.map((parameter) => named[parameter.wire]);
                if (definition.cancellation !== undefined) values.push(signal);
                const receiver = Reflect.get(remote, namespace);
                const call = Reflect.get(receiver, method);
                return call.apply(receiver, values);
              },
            });
            methods[endpoint] = direct;
          }
          descriptors.push(descriptor);
        }
        this.index = { descriptors, methods };
        return this.index;
      }
    }

    function optional(parameter) {
      return parameter.source === 'json' && parameter.acceptsUndefined === true;
    }

    class NamedInput {
      constructor(parameters, strict, zodRuntime) {
        this.parameters = parameters;
        this.strict = strict;
        this.zod = zodRuntime;
        this.schema = undefined;
        this.projection = undefined;
      }

      codec(parameter) {
        return this.strict ? parameter.strictCodec : parameter.codec;
      }

      create() {
        this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((parameter) => {
          const value = this.codec(parameter).create();
          return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()];
        })));
        return this.schema;
      }

      get jsonSchema() {
        return this.project().jsonSchema;
      }

      get jsonSchemaError() {
        return this.project().jsonSchemaError;
      }

      project() {
        if (this.projection !== undefined) return this.projection;
        const unavailable = this.parameters.find((parameter) => this.codec(parameter).jsonSchema === undefined);
        if (unavailable !== undefined) {
          this.projection = {
            jsonSchemaError: this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}`,
          };
          return this.projection;
        }
        this.projection = {
          jsonSchema: {
            type: 'object',
            properties: Object.fromEntries(this.parameters.map((parameter) => [parameter.wire, {
              ...this.codec(parameter).jsonSchema,
              ...(parameter.description === undefined ? {} : { description: parameter.description }),
            }])),
            required: this.parameters.filter((parameter) => !optional(parameter)).map((parameter) => parameter.wire),
            additionalProperties: false,
          },
        };
        return this.projection;
      }
    }

    class ResultValue {
      constructor(spec) {
        this.spec = spec;
        this.projection = undefined;
      }

      get mode() {
        return this.spec.mode;
      }

      get typeSymbol() {
        return this.spec.typeSymbol;
      }

      get create() {
        return this.spec.create;
      }

      get decode() {
        return this.spec.decode;
      }

      get encode() {
        return this.spec.encode;
      }

      get description() {
        return this.spec.description;
      }

      get jsonSchemaError() {
        return this.spec.jsonSchemaError;
      }

      get jsonSchema() {
        if (this.projection === undefined) {
          const schema = this.spec.jsonSchema;
          this.projection = {
            value: schema === undefined ? undefined : { ...schema, description: this.spec.description },
          };
        }
        return this.projection.value;
      }
    }

    // ------------------------------------------------------------------
    // Remote-дескриптор mcpHub (snapshot/config/action)
    // ------------------------------------------------------------------

    const anySchema = () => zod.any();

    const remoteInfo = createTypertRemoteInfo({
      package: '@sh4de/dsh-mcp-hub',
      methods: {
        'mcpHub/snapshot': {
          service: 'mcpHub',
          description: 'Sanitized runtime snapshot of MCP hub servers.',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'strict', typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/snapshot:result', create: anySchema },
        },
        'mcpHub/config': {
          service: 'mcpHub',
          description: 'Sanitized MCP hub configuration for editing forms.',
          invocation: { kind: 'direct' },
          parameters: [],
          result: { mode: 'strict', typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/config:result', create: anySchema },
        },
        'mcpHub/action': {
          service: 'mcpHub',
          description: 'MCP hub web action (recheck/auto/switch/editor operations).',
          invocation: { kind: 'direct' },
          parameters: [
            {
              name: 'request',
              description: 'action request { action, ... }',
              source: 'json',
              wire: 'request',
              acceptsUndefined: false,
              codec: { mode: 'strict', typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:request', create: anySchema },
              strictCodec: { mode: 'strict', typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:request', create: anySchema },
            },
          ],
          result: { mode: 'strict', typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:result', create: anySchema },
        },
      },
    }, zod);

    // ------------------------------------------------------------------
    // Копия интерфейса (ru/en)
    // ------------------------------------------------------------------

    const DICTIONARIES = {
      ru: {
        nav: 'MCP-хаб',
        heading: 'MCP-хаб',
        description: 'Серверы MCP, их апстримы (direct/ssh) и заголовки. Значения заголовков и секреты не показываются — вводите их заново; для токенов используйте ${credential:ИМЯ}.',
        loading: 'Загрузка…',
        noApi: 'Сервис mcpHub недоступен — обновите страницу или перезапустите движок.',
        servers: 'Серверов',
        active: 'активных',
        activeLabel: 'активен',
        invalid: 'с ошибками',
        manual: 'выбран вручную',
        stopped: 'остановлен',
        reserve: 'резерв',
        running: 'работает',
        recheck: 'Проверить',
        auto: 'Авто',
        switch: 'Переключить',
        accepted: 'Принято серверов',
        done: 'Сохранено',
        empty: 'Серверы не настроены',
        reload: 'Обновить',
        headersLabel: 'Заголовки',
        none: 'нет',
        addServer: 'Добавить сервер',
        addUpstream: 'Добавить апстрим',
        editUpstream: 'Изменить апстрим',
        remove: 'Удалить',
        header: 'Заголовок',
        name: 'Имя сервера',
        type: 'Тип',
        direct: 'direct (http URL)',
        ssh: 'ssh (туннель)',
        address: 'Адрес',
        addressHint: 'direct: http:// или https:// URL целиком. ssh: [user@]sshHost[:port] remoteHost:remotePort (через пробел).',
        server: 'Сервер',
        target: 'Цель',
        headerInput: 'Name: Value',
        headerHint: 'Пустое значение (Name:) удаляет заголовок. Для токена: Authorization: Bearer ${credential:ИМЯ}.',
        submitAdd: 'Добавить',
        submitSave: 'Сохранить',
        submitRemove: 'Удалить',
        submitHeader: 'Применить',
        errInvalidName: 'Некорректное имя сервера или заголовка',
        errInvalidAddress: 'Некорректный адрес',
        errExists: 'Сервер уже существует',
        errNotFound: 'Цель не найдена — обновите страницу',
        errLastUpstream: 'Нельзя удалить последний апстрим',
        errHeaderNotFound: 'Заголовок не найден',
        errUnavailable: 'Настройки недоступны',
        errFailed: 'Не удалось выполнить действие',
        noServers: 'Сначала добавьте сервер',
        noUpstreams: 'Нет апстримов',
      },
      en: {
        nav: 'MCP hub',
        heading: 'MCP hub',
        description: 'MCP servers, their upstreams (direct/ssh) and headers. Header values and secrets are not shown — enter them again; use ${credential:NAME} for tokens.',
        loading: 'Loading…',
        noApi: 'The mcpHub service is unavailable — reload the page or restart the engine.',
        servers: 'Servers',
        active: 'active',
        activeLabel: 'active',
        invalid: 'invalid',
        manual: 'manual',
        stopped: 'stopped',
        reserve: 'standby',
        running: 'running',
        recheck: 'Recheck',
        auto: 'Auto',
        switch: 'Switch',
        accepted: 'Accepted servers',
        done: 'Saved',
        empty: 'No servers configured',
        reload: 'Reload',
        headersLabel: 'Headers',
        none: 'none',
        addServer: 'Add server',
        addUpstream: 'Add upstream',
        editUpstream: 'Edit upstream',
        remove: 'Remove',
        header: 'Header',
        name: 'Server name',
        type: 'Type',
        direct: 'direct (http URL)',
        ssh: 'ssh (tunnel)',
        address: 'Address',
        addressHint: 'direct: full http:// or https:// URL. ssh: [user@]sshHost[:port] remoteHost:remotePort (space-separated).',
        server: 'Server',
        target: 'Target',
        headerInput: 'Name: Value',
        headerHint: 'Empty value (Name:) removes the header. For tokens: Authorization: Bearer ${credential:NAME}.',
        submitAdd: 'Add',
        submitSave: 'Save',
        submitRemove: 'Remove',
        submitHeader: 'Apply',
        errInvalidName: 'Invalid server name or header',
        errInvalidAddress: 'Invalid address',
        errExists: 'Server already exists',
        errNotFound: 'Target not found — reload the page',
        errLastUpstream: 'The last upstream cannot be removed',
        errHeaderNotFound: 'Header not found',
        errUnavailable: 'Settings are unavailable',
        errFailed: 'The action failed',
        noServers: 'Add a server first',
        noUpstreams: 'No upstreams',
      },
    };

    const ERROR_KEYS = {
      'invalid-name': 'errInvalidName',
      'invalid-address': 'errInvalidAddress',
      exists: 'errExists',
      'not-found': 'errNotFound',
      'last-upstream': 'errLastUpstream',
      'header-not-found': 'errHeaderNotFound',
      unavailable: 'errUnavailable',
      failed: 'errFailed',
    };

    const DEFAULT_TRANSLATE = (key) => key;

    function errorText(t, error) {
      const code = error && typeof error.code === 'string' ? error.code : 'failed';
      const key = ERROR_KEYS[code];
      if (key !== undefined) return t(key);
      if (code.indexOf('unavailable') >= 0) return t('errUnavailable');
      return t('errFailed');
    }

    /** RemoteResult → { ok, value } | { ok:false, error } (ошибки транспорта и Host). */
    function unwrap(result) {
      if (result && result.ok === true) return { ok: true, value: result.value };
      const error = result && result.error && typeof result.error === 'object'
        ? result.error
        : { code: 'failed', message: '' };
      return { ok: false, error };
    }

    // ------------------------------------------------------------------
    // Стили (минимальные inline, theme-переменные DSH)
    // ------------------------------------------------------------------

    const STYLES = {
      root: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '4px 0', fontSize: '13px', lineHeight: 1.45 },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '12px',
        border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.25))',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-card, transparent)',
      },
      title: { fontSize: '15px', fontWeight: 600 },
      muted: { color: 'var(--dsw-alias-text-secondary, #8a8f98)' },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
      grow: { flex: '1 1 180px', minWidth: 0 },
      badge: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.3))',
        fontSize: '12px',
      },
      activeBadge: {
        display: 'inline-block',
        padding: '1px 8px',
        borderRadius: '999px',
        fontSize: '12px',
        color: 'var(--dsw-alias-text-good, #2f9e44)',
        border: '1px solid currentColor',
      },
      error: { color: 'var(--dsw-alias-text-error, #d6336c)' },
      formRow: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'flex-end' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '160px', flex: '1 1 200px' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #8a8f98)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.35))',
        background: 'var(--dsw-alias-bg-input, transparent)',
        color: 'inherit',
        font: 'inherit',
      },
      button: {
        padding: '6px 12px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.35))',
        background: 'var(--dsw-alias-bg-button, transparent)',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #8a8f98)' },
    };

    function UiButton({ children, onClick, disabled, variant }) {
      if (PrimitiveButton) {
        return h(PrimitiveButton, {
          size: 'sm',
          variant: variant || 'outline',
          onClick,
          disabled: disabled === true,
        }, children);
      }
      return h('button', {
        type: 'button',
        onClick,
        disabled: disabled === true,
        style: STYLES.button,
      }, children);
    }

    function UiInput({ value, onChange, placeholder, disabled, type }) {
      const props = {
        value,
        onChange,
        placeholder,
        disabled: disabled === true,
        type: type || 'text',
        autoComplete: 'off',
        spellCheck: false,
      };
      if (PrimitiveInput) return h(PrimitiveInput, props);
      return h('input', { ...props, style: STYLES.input });
    }

    function Field({ label, children }) {
      return h('label', { style: STYLES.field },
        h('span', { style: STYLES.label }, label),
        children,
      );
    }

    function Select({ value, onChange, options, disabled }) {
      return h('select', {
        value,
        onChange,
        disabled: disabled === true,
        style: STYLES.input,
      }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label)));
    }

    function errorBanner(text) {
      if (!text) return null;
      return h('div', { style: STYLES.error, role: 'alert' }, text);
    }

    // ------------------------------------------------------------------
    // Формы редактора
    // ------------------------------------------------------------------

    function AddServerForm({ t, busy, onAction }) {
      const [name, setName] = React.useState('');
      const [type, setType] = React.useState('direct');
      const [address, setAddress] = React.useState('');
      const submit = async () => {
        const ok = await onAction({ action: 'addServer', name, type, address });
        if (ok) {
          setName('');
          setAddress('');
        }
      };
      return h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('addServer')),
        h('div', { style: STYLES.formRow },
          h(Field, { label: t('name') }, h(UiInput, { value: name, onChange: (event) => setName(event.target.value), disabled: busy, placeholder: 'my-server' })),
          h(Field, { label: t('type') }, h(Select, {
            value: type,
            onChange: (event) => setType(event.target.value),
            disabled: busy,
            options: [{ value: 'direct', label: t('direct') }, { value: 'ssh', label: t('ssh') }],
          })),
          h(Field, { label: t('address') }, h(UiInput, { value: address, onChange: (event) => setAddress(event.target.value), disabled: busy, placeholder: 'http://mcp.internal.example:7333/' })),
        ),
        h('div', { style: STYLES.hint }, t('addressHint')),
        h('div', { style: STYLES.row },
          h(UiButton, { onClick: () => void submit(), disabled: busy, variant: 'primary' }, t('submitAdd')),
        ),
      );
    }

    function AddUpstreamForm({ t, servers, busy, onAction }) {
      const [server, setServer] = React.useState('');
      const [type, setType] = React.useState('direct');
      const [address, setAddress] = React.useState('');
      const options = servers.map((item) => ({ value: item.name, label: item.name }));
      const current = options.some((option) => option.value === server) ? server : (options[0] ? options[0].value : '');
      const submit = async () => {
        const ok = await onAction({ action: 'addUpstream', server: current, type, address });
        if (ok) setAddress('');
      };
      return h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('addUpstream')),
        options.length === 0
          ? h('div', { style: STYLES.muted }, t('noServers'))
          : h('div', { style: STYLES.formRow },
            h(Field, { label: t('server') }, h(Select, { value: current, onChange: (event) => setServer(event.target.value), options, disabled: busy })),
            h(Field, { label: t('type') }, h(Select, {
              value: type,
              onChange: (event) => setType(event.target.value),
              disabled: busy,
              options: [{ value: 'direct', label: t('direct') }, { value: 'ssh', label: t('ssh') }],
            })),
            h(Field, { label: t('address') }, h(UiInput, { value: address, onChange: (event) => setAddress(event.target.value), disabled: busy, placeholder: 'user@ssh.example:22 127.0.0.1:7333' })),
          ),
        h('div', { style: STYLES.hint }, t('addressHint')),
        options.length === 0
          ? null
          : h('div', { style: STYLES.row },
            h(UiButton, { onClick: () => void submit(), disabled: busy, variant: 'primary' }, t('submitAdd')),
          ),
      );
    }

    function EditUpstreamForm({ t, servers, busy, onAction }) {
      const targets = [];
      for (const server of servers) {
        for (const upstream of server.upstreams) {
          targets.push({ value: `${server.name}|${upstream.name}`, label: `${server.name} / ${upstream.name}` });
        }
      }
      const [target, setTarget] = React.useState('');
      const [address, setAddress] = React.useState('');
      const current = targets.some((option) => option.value === target) ? target : (targets[0] ? targets[0].value : '');
      const submit = async () => {
        const separator = current.indexOf('|');
        if (separator <= 0) return;
        const server = current.slice(0, separator);
        const upstreamName = current.slice(separator + 1);
        const ok = await onAction({ action: 'editUpstream', server, upstreamName, address });
        if (ok) setAddress('');
      };
      return h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('editUpstream')),
        targets.length === 0
          ? h('div', { style: STYLES.muted }, t('noUpstreams'))
          : h('div', { style: STYLES.formRow },
            h(Field, { label: t('target') }, h(Select, { value: current, onChange: (event) => setTarget(event.target.value), options: targets, disabled: busy })),
            h(Field, { label: t('address') }, h(UiInput, { value: address, onChange: (event) => setAddress(event.target.value), disabled: busy, placeholder: 'http://mcp.internal.example:7333/' })),
          ),
        h('div', { style: STYLES.hint }, t('addressHint')),
        targets.length === 0
          ? null
          : h('div', { style: STYLES.row },
            h(UiButton, { onClick: () => void submit(), disabled: busy, variant: 'primary' }, t('submitSave')),
          ),
      );
    }

    function RemoveForm({ t, servers, busy, onAction }) {
      const targets = [];
      for (const server of servers) {
        targets.push({ value: `s|${server.name}`, label: `${server.name} (${t('server')})` });
        for (const upstream of server.upstreams) {
          targets.push({ value: `u|${server.name}|${upstream.name}`, label: `${server.name} / ${upstream.name}` });
        }
      }
      const [target, setTarget] = React.useState('');
      const current = targets.some((option) => option.value === target) ? target : (targets[0] ? targets[0].value : '');
      const submit = async () => {
        if (current.startsWith('s|')) {
          await onAction({ action: 'remove', kind: 'server', server: current.slice(2) });
          return;
        }
        if (current.startsWith('u|')) {
          const rest = current.slice(2);
          const separator = rest.indexOf('|');
          if (separator <= 0) return;
          await onAction({
            action: 'remove',
            kind: 'upstream',
            server: rest.slice(0, separator),
            upstreamName: rest.slice(separator + 1),
          });
        }
      };
      return h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('remove')),
        targets.length === 0
          ? h('div', { style: STYLES.muted }, t('noServers'))
          : h('div', { style: STYLES.formRow },
            h(Field, { label: t('target') }, h(Select, { value: current, onChange: (event) => setTarget(event.target.value), options: targets, disabled: busy })),
          ),
        targets.length === 0
          ? null
          : h('div', { style: STYLES.row },
            h(UiButton, { onClick: () => void submit(), disabled: busy }, t('submitRemove')),
          ),
      );
    }

    function HeaderForm({ t, servers, busy, onAction }) {
      const options = servers.map((item) => ({ value: item.name, label: item.name }));
      const [server, setServer] = React.useState('');
      const [header, setHeader] = React.useState('');
      const current = options.some((option) => option.value === server) ? server : (options[0] ? options[0].value : '');
      const submit = async () => {
        const ok = await onAction({ action: 'setHeader', server: current, header });
        if (ok) setHeader('');
      };
      return h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('header')),
        options.length === 0
          ? h('div', { style: STYLES.muted }, t('noServers'))
          : h('div', { style: STYLES.formRow },
            h(Field, { label: t('server') }, h(Select, { value: current, onChange: (event) => setServer(event.target.value), options, disabled: busy })),
            h(Field, { label: t('headerInput') }, h(UiInput, { value: header, onChange: (event) => setHeader(event.target.value), disabled: busy, placeholder: 'Authorization: Bearer ${credential:MY_MCP_TOKEN}' })),
          ),
        h('div', { style: STYLES.hint }, t('headerHint')),
        options.length === 0
          ? null
          : h('div', { style: STYLES.row },
            h(UiButton, { onClick: () => void submit(), disabled: busy }, t('submitHeader')),
          ),
      );
    }

    // ------------------------------------------------------------------
    // Секция настроек
    // ------------------------------------------------------------------

    function statusLabel(t, server) {
      if (server.stopped === true) return t('stopped');
      if (server.manual === true) return t('manual');
      if (server.running === true) return t('running');
      return t('reserve');
    }

    function mcpSummary(t, serverConfig) {
      if (!serverConfig) return null;
      const parts = [];
      if (serverConfig.mcp && serverConfig.mcp.toolLoading) parts.push(`toolLoading: ${serverConfig.mcp.toolLoading}`);
      if (serverConfig.mcp && serverConfig.mcp.startupTimeoutMs !== null) parts.push(`startupTimeoutMs: ${serverConfig.mcp.startupTimeoutMs}`);
      const names = serverConfig.mcp && Array.isArray(serverConfig.mcp.headerNames) ? serverConfig.mcp.headerNames : [];
      parts.push(`${t('headersLabel')}: ${names.length > 0 ? names.join(', ') : t('none')}`);
      return parts.join(' · ');
    }

    function HubSection(props) {
      const api = props.api;
      const t = typeof props.t === 'function' ? props.t : DEFAULT_TRANSLATE;
      // t может пересоздаваться рендерером при смене локали; колбэки читают
      // актуальный t через ref, чтобы не перезапускать загрузку/опрос.
      const tRef = React.useRef(t);
      tRef.current = t;
      const [snapshot, setSnapshot] = React.useState(null);
      const [config, setConfig] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState('');
      const [actionError, setActionError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const mountedRef = React.useRef(true);

      const loadAll = React.useCallback(async () => {
        if (!api) {
          setLoadError(tRef.current('noApi'));
          setLoading(false);
          return;
        }
        try {
          const [snapResult, configResult] = await Promise.all([api.snapshot(), api.config()]);
          if (!mountedRef.current) return;
          const snap = unwrap(snapResult);
          const cfg = unwrap(configResult);
          if (!snap.ok) {
            setLoadError(errorText(tRef.current, snap.error));
            setLoading(false);
            return;
          }
          if (!cfg.ok) {
            setLoadError(errorText(tRef.current, cfg.error));
            setLoading(false);
            return;
          }
          setSnapshot(snap.value);
          setConfig(cfg.value);
          setLoadError('');
          setLoading(false);
        } catch (error) {
          if (!mountedRef.current) return;
          setLoadError(errorText(tRef.current, { code: 'failed', message: error && error.message ? error.message : String(error) }));
          setLoading(false);
        }
      }, [api]);

      const refreshSnapshot = React.useCallback(async () => {
        if (!api) return;
        try {
          const snapResult = await api.snapshot();
          if (!mountedRef.current) return;
          const snap = unwrap(snapResult);
          if (snap.ok) setSnapshot(snap.value);
        } catch {
          // keep the last snapshot
        }
      }, [api]);

      const runAction = React.useCallback(async (request) => {
        if (!api) {
          setActionError(tRef.current('noApi'));
          return false;
        }
        setBusy(true);
        setActionError('');
        setNotice('');
        try {
          const transport = unwrap(await api.action(request));
          if (!mountedRef.current) return false;
          if (!transport.ok) {
            setActionError(errorText(tRef.current, transport.error));
            return false;
          }
          const value = transport.value;
          if (!value || value.ok !== true) {
            setActionError(errorText(tRef.current, value && value.error ? value.error : { code: 'failed' }));
            return false;
          }
          if (typeof value.accepted === 'number') {
            setNotice(`${tRef.current('accepted')}: ${value.accepted}`);
          } else {
            setNotice(tRef.current('done'));
          }
          await loadAll();
          return true;
        } catch (error) {
          if (mountedRef.current) {
            setActionError(errorText(tRef.current, { code: 'failed', message: error && error.message ? error.message : String(error) }));
          }
          return false;
        } finally {
          if (mountedRef.current) setBusy(false);
        }
      }, [api, loadAll]);

      React.useEffect(() => {
        mountedRef.current = true;
        void loadAll();
        const timer = setInterval(() => {
          void refreshSnapshot();
        }, 2000);
        return () => {
          mountedRef.current = false;
          clearInterval(timer);
        };
      }, [loadAll, refreshSnapshot]);

      const serversSnapshot = snapshot && Array.isArray(snapshot.servers) ? snapshot.servers : [];
      const info = snapshot && snapshot.info ? snapshot.info : { configured: 0, invalid: 0 };
      const serversConfig = config && Array.isArray(config.servers) ? config.servers : [];
      const configByName = new Map();
      for (const item of serversConfig) {
        if (item && typeof item.name === 'string') configByName.set(item.name, item);
      }
      const activeCount = serversSnapshot.filter((server) => server && server.running === true && server.stopped !== true).length;

      const header = h('div', { style: STYLES.card },
        h('div', { style: STYLES.title }, t('heading')),
        h('div', { style: STYLES.muted }, t('description')),
        h('div', { style: STYLES.row },
          h('span', null, `${t('servers')}: ${serversSnapshot.length} · ${t('active')}: ${activeCount}${info.invalid > 0 ? ` · ${t('invalid')}: ${info.invalid}` : ''}`),
          h('span', { style: STYLES.grow }),
          h(UiButton, { onClick: () => void loadAll(), disabled: busy || loading }, t('reload')),
          h(UiButton, { onClick: () => void runAction({ action: 'recheck' }), disabled: busy || loading || serversSnapshot.length === 0 }, t('recheck')),
          h(UiButton, { onClick: () => void runAction({ action: 'auto' }), disabled: busy || loading || serversSnapshot.length === 0 }, t('auto')),
        ),
        notice ? h('div', { style: STYLES.muted }, notice) : null,
        errorBanner(loadError),
        errorBanner(actionError),
      );

      if (loading) {
        return h('div', { style: STYLES.root }, header, h('div', { style: STYLES.muted }, t('loading')));
      }

      const serverCards = serversSnapshot.length === 0
        ? [h('div', { key: 'empty', style: STYLES.card }, h('div', { style: STYLES.muted }, t('empty')))]
        : serversSnapshot.map((server) => {
          const cfg = configByName.get(server.name);
          const upstreams = Array.isArray(server.upstreams) ? server.upstreams : [];
          return h('div', { key: server.name, style: STYLES.card },
            h('div', { style: STYLES.row },
              h('strong', null, server.name),
              h('span', { style: STYLES.badge }, statusLabel(t, server)),
            ),
            cfg ? h('div', { style: STYLES.hint }, mcpSummary(t, cfg)) : null,
            server.lastError ? h('div', { style: STYLES.error }, server.lastError) : null,
            upstreams.length === 0 ? h('div', { style: STYLES.muted }, t('noUpstreams')) : null,
            upstreams.map((upstream) => h('div', { key: `${upstream.index}-${upstream.name}`, style: STYLES.row },
              h('span', { style: STYLES.grow }, `${upstream.name} · ${upstream.type}`),
              h('span', { style: STYLES.hint }, upstream.detail),
              upstream.active === true
                ? h('span', { style: STYLES.activeBadge }, t('activeLabel'))
                : h(UiButton, {
                  onClick: () => void runAction({ action: 'switch', server: server.name, upstreamName: upstream.name }),
                  disabled: busy || server.stopped === true,
                }, t('switch')),
            )),
          );
        });

      return h('div', { style: STYLES.root },
        header,
        ...serverCards,
        h(AddServerForm, { t, busy, onAction: runAction }),
        h(AddUpstreamForm, { t, servers: serversConfig, busy, onAction: runAction }),
        h(EditUpstreamForm, { t, servers: serversConfig, busy, onAction: runAction }),
        h(RemoveForm, { t, servers: serversConfig, busy, onAction: runAction }),
        h(HeaderForm, { t, servers: serversConfig, busy, onAction: runAction }),
      );
    }

    // ------------------------------------------------------------------
    // Плагин
    // ------------------------------------------------------------------

    function resolveApi(ctx) {
      try {
        const value = typeof ctx.get === 'function' ? ctx.get('remote.mcpHub') : undefined;
        if (value !== undefined && value !== null) return value;
      } catch {
        // ignore
      }
      try {
        const value = ctx.remote && ctx.remote.mcpHub;
        if (value !== undefined && value !== null) return value;
      } catch {
        // ignore
      }
      return null;
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      async apply(ctx) {
        await ctx.remote.$mount(remoteInfo);
        ctx.effect(() => ctx.locale.register('mcpHub', DICTIONARIES), 'mcp-hub: dictionaries');
        const t = ctx.locale.bind('mcpHub');
        const api = resolveApi(ctx);
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'mcp-hub',
          order: 30,
          label: () => t('nav'),
          locale: 'mcpHub',
          inject: () => ({ api, t }),
        }, HubSection));
      },
    };
  },
});
