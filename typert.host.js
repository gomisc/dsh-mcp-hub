/* Generated-style Typert host artifact for @sh4de/dsh-mcp-hub (mcpManager face).
 * Ported from @deepseek-ai/dsh-mcp-manager/lib/typert.host.js: same Remote
 * endpoints and strict codecs, package renamed to @sh4de/dsh-mcp-hub. */
import { z } from 'zod'

import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

let _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0$schema$value ??= z.string())
let _deepseek_ai_dsh_mcp_manager_mcpManager_probe_result$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_probe_result$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_probe_result$schema$value ??= z.union([z.object({
  'ok': z.literal(true),
  'serverInfo': z.object({
  'name': z.string(),
  'version': z.string(),
}).optional().describe('Server-reported identity from `initialize`, when the SDK captured one.'),
  'toolNames': z.array(z.string()).describe('Advertised raw tool names, capped at the resolved `maxToolNames`.'),
  'truncated': z.boolean().describe('Whether the advertised list was longer than the returned `toolNames`.'),
  'durationMs': z.number().describe('Wall-clock duration of negotiation and listing, excluding cleanup, in milliseconds.'),
  'closeConfirmed': z.boolean().describe('Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed.'),
  'cleanupError': z.string().optional().describe('Cleanup failed or exceeded its budget, including after confirmed transport closure.'),
}), z.object({
  'ok': z.literal(false),
  'stage': z.union([z.literal("connect"), z.literal("list")]),
  'message': z.string().describe('Diagnostic text of the failure.'),
  'durationMs': z.number().describe('Wall-clock duration until the failure in milliseconds.'),
  'closeConfirmed': z.boolean().describe('Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed.'),
  'cleanupError': z.string().optional().describe('Cleanup failed or exceeded its budget, including after confirmed transport closure.'),
})]))
let _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0$schema$value ??= z.string())
let _deepseek_ai_dsh_mcp_manager_mcpManager_restart_result$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_restart_result$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_restart_result$schema$value ??= z.void())
let _deepseek_ai_dsh_mcp_manager_mcpManager_watch_result$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_watch_result$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_watch_result$schema$value ??= z.array(z.object({
  'authorization': z.object({
  'id': z.string().describe('Identity that cancels this attempt.'),
  'phase': z.union([z.literal("failed"), z.literal("starting"), z.literal("cancelled"), z.literal("waiting-browser"), z.literal("exchanging"), z.literal("committing"), z.literal("authorized")]).describe('`starting` discovers the authorization server and reuses or registers its client; `waiting-browser` waits for the browser callback; `exchanging` trades the code for tokens; `committing` saves the grant. `authorized`, `cancelled`, and `failed` are final.'),
  'authorizationUrl': z.string().optional().describe('The authorization page to open in a browser on the Host; present only while `waiting-browser`.'),
  'lastError': z.string().optional().describe('Redacted failure description; present only when `failed`.'),
}).optional().describe('The latest explicit authorization attempt for an OAuth entry, until its owner is retired.'),
  'name': z.string().describe('The configured `servers` key or registered name; also the instance\'s `serverName` tool namespace.'),
  'configured': z.boolean().describe('Whether a configured or registered entry still exists; false for retained cleanup failures after removal.'),
  'status': z.union([z.object({
  'state': z.literal("closed"),
  'result': z.object({
  'closeConfirmed': z.boolean().describe('Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed.'),
  'cleanupError': z.string().optional().describe('Cleanup failed or exceeded its budget, including after confirmed transport closure.'),
}),
}), z.object({
  'state': z.literal("waiting-credentials").describe('A credential template names a missing value; the connection retries when a credential record changes.'),
  'lastError': z.string().describe('The resolution failure, as diagnostic text.'),
}), z.object({
  'state': z.literal("waiting-authorization").describe('An OAuth connection has no usable grant and waits for explicit authorization.'),
  'reason': z.union([z.literal("expired"), z.literal("missing"), z.literal("rejected"), z.literal("binding"), z.literal("scope")]).describe('Why the saved grant cannot be used.'),
  'lastError': z.string().describe('The authorization failure, as diagnostic text.'),
}), z.object({
  'state': z.literal("connecting").describe('A connection attempt is in flight.'),
  'attempt': z.number().describe('Consecutive failed attempts in the current outage before this one; `0` on the first-ever attempt.'),
}), z.object({
  'state': z.literal("connected").describe('Connected with the current tool generation registered.'),
  'toolCount': z.number().describe('Registered tools in the live generation.'),
  'connectedAt': z.number().describe('Epoch milliseconds when connect plus initial tool sync completed.'),
}), z.object({
  'state': z.literal("reconnecting").describe('Waiting out the backoff delay before the next reconnect attempt.'),
  'attempt': z.number().describe('Consecutive failed attempts in the current outage.'),
  'maxAttempts': z.number().describe('Attempt budget per outage from the resolved reconnect policy.'),
  'nextRetryAtMs': z.number().describe('Epoch milliseconds when the next attempt fires.'),
  'lastError': z.string().describe('Most recent connection failure, as diagnostic text.'),
}), z.object({
  'state': z.literal("failed").describe('The supervisor stopped automatic attempts. `gave-up` exhausted the per-outage attempt budget and unregistered the tools; `reconnect-disabled` lost (or never made) the connection with reconnect off; `unclosed-generation` blocks replacement because transport closure or local cleanup is incomplete.'),
  'reason': z.union([z.literal("gave-up"), z.literal("reconnect-disabled"), z.literal("unclosed-generation")]).describe('Which supervisor stop produced this terminal state.'),
  'lastError': z.string().optional().describe('Most recent connection failure, when one was observed.'),
}), z.object({
  'state': z.literal("disabled"),
}), z.object({
  'state': z.literal("failed"),
  'reason': z.literal("load"),
  'lastError': z.string(),
}), z.object({
  'state': z.literal("failed"),
  'reason': z.literal("cleanup"),
  'result': z.object({
  'closeConfirmed': z.boolean().describe('Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed.'),
  'cleanupError': z.string().optional().describe('Cleanup failed or exceeded its budget, including after confirmed transport closure.'),
}),
})]).describe('Current runtime status.'),
})))
let _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0_strict$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0_strict$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0_strict$schema$value ??= z.string())
let _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0_strict$schema$value
const _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0_strict$schema = () => (_deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0_strict$schema$value ??= z.string())

// MCP hub web section (mcpHub/snapshot, mcpHub/config, mcpHub/action): JSON payloads
// are validated structurally by HubCore, the strict codecs pass any JSON value.
const anySchema = () => z.any()

const $remote = createTypertRemoteInfo({
  package: '@sh4de/dsh-mcp-hub',
  methods: {
    'mcpManager/probe': {
      service: 'mcpManager',
      description: 'Probe one server for a management surface; see {@link McpManager.probe}.',
      implementation: 'probeFromClient',
      invocation: { kind: 'direct' },
      parameters: [
        {
          name: 'name',
          description: 'the configured or registered server key.',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/probe:name',
            create: _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0$schema,
            jsonSchema: {"type":"string"},
          },
          strictCodec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/probe:name',
            create: _deepseek_ai_dsh_mcp_manager_mcpManager_probe_parameter_0_strict$schema,
            jsonSchema: {"type":"string"},
          },
        },
      ],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: '@deepseek-ai/dsh-mcp-client/types#McpProbeResult',
        create: _deepseek_ai_dsh_mcp_manager_mcpManager_probe_result$schema,
        description: 'the stage-classified probe outcome and independent cleanup result.',
        jsonSchema: {"oneOf":[{"type":"object","properties":{"ok":{"type":"boolean","const":true},"serverInfo":{"type":"object","properties":{"name":{"type":"string"},"version":{"type":"string"}},"required":["name","version"],"additionalProperties":true,"description":"Server-reported identity from `initialize`, when the SDK captured one."},"toolNames":{"type":"array","items":{"type":"string"},"description":"Advertised raw tool names, capped at the resolved `maxToolNames`."},"truncated":{"type":"boolean","description":"Whether the advertised list was longer than the returned `toolNames`."},"durationMs":{"type":"number","description":"Wall-clock duration of negotiation and listing, excluding cleanup, in milliseconds."},"closeConfirmed":{"type":"boolean","description":"Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed."},"cleanupError":{"type":"string","description":"Cleanup failed or exceeded its budget, including after confirmed transport closure."}},"required":["ok","toolNames","truncated","durationMs","closeConfirmed"],"additionalProperties":true},{"type":"object","properties":{"ok":{"type":"boolean","const":false},"stage":{"type":"string","enum":["connect","list"]},"message":{"type":"string","description":"Diagnostic text of the failure."},"durationMs":{"type":"number","description":"Wall-clock duration until the failure in milliseconds."},"closeConfirmed":{"type":"boolean","description":"Transport closure is confirmed, or no transport was created; unfinished negotiation remains unconfirmed."},"cleanupError":{"type":"string","description":"Cleanup failed or exceeded its budget, including after confirmed transport closure."}},"required":["ok","stage","message","durationMs","closeConfirmed"],"additionalProperties":true}]},
      },
      sourceLocation: {"file":"manager.js","line":735,"column":3},
    },
    'mcpManager/restart': {
      service: 'mcpManager',
      description: 'Rebuild one server from its current entry: dispose the live instance (if any) and mount a fresh one with a fresh reconnect budget. Incomplete cleanup blocks replacement until the Host restarts.',
      invocation: { kind: 'direct' },
      parameters: [
        {
          name: 'name',
          description: 'the configured or registered server key.',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/restart:name',
            create: _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0$schema,
            jsonSchema: {"type":"string"},
          },
          strictCodec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/restart:name',
            create: _deepseek_ai_dsh_mcp_manager_mcpManager_restart_parameter_0_strict$schema,
            jsonSchema: {"type":"string"},
          },
        },
      ],
      result: {
        mode: 'strict',
        typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/restart:result',
        create: _deepseek_ai_dsh_mcp_manager_mcpManager_restart_result$schema,
        jsonSchemaError: 'typert tool schema: unsupported void value',
      },
      sourceLocation: {"file":"manager.js","line":731,"column":9},
    },
    'mcpManager/watch': {
      service: 'mcpManager',
      description: 'Stream server views for a management surface: the current list on subscription, then the complete list again after each status or entry change.',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [
      ],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: '@sh4de/dsh-mcp-hub#mcpManager/watch:result',
        create: _deepseek_ai_dsh_mcp_manager_mcpManager_watch_result$schema,
        description: 'coalesced server lists until the subscriber or the manager stops.',
        jsonSchema: {"type":"array"},
      },
      sourceLocation: {"file":"manager.js","line":723,"column":10},
    },
    'mcpHub/snapshot': {
      service: 'mcpHub',
      description: 'Sanitized runtime snapshot of the MCP hub servers (status, active upstream, safe upstream details) and config summary.',
      invocation: { kind: 'direct' },
      parameters: [
      ],
      result: {
        mode: 'strict',
        typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/snapshot:result',
        create: anySchema,
      },
      sourceLocation: {"file":"hub-remote.js","line":148,"column":3},
    },
    'mcpHub/config': {
      service: 'mcpHub',
      description: 'Sanitized MCP hub configuration for editing forms: header names only, origin-only direct addresses and ssh host details.',
      invocation: { kind: 'direct' },
      parameters: [
      ],
      result: {
        mode: 'strict',
        typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/config:result',
        create: anySchema,
      },
      sourceLocation: {"file":"hub-remote.js","line":205,"column":3},
    },
    'mcpHub/action': {
      service: 'mcpHub',
      description: 'MCP hub web action: recheck, auto, switch, addServer, addUpstream, editUpstream, remove or setHeader. Returns ok or a short error code.',
      invocation: { kind: 'direct' },
      parameters: [
        {
          name: 'request',
          description: 'action request { action, ... }',
          source: 'json',
          wire: 'request',
          acceptsUndefined: false,
          codec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:request',
            create: anySchema,
          },
          strictCodec: {
            mode: 'strict',
            typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:request',
            create: anySchema,
          },
        },
      ],
      result: {
        mode: 'strict',
        typeSymbol: '@sh4de/dsh-mcp-hub#mcpHub/action:result',
        create: anySchema,
      },
      sourceLocation: {"file":"hub-remote.js","line":269,"column":3},
    },
  },
}, z)

export const TYPERT = {
  package: '@sh4de/dsh-mcp-hub',
  face: 'host',
  schemas: [
  ],
  get invocations() { return $remote.descriptors },
  model: {
    services: [
      {
        description: 'MCP hub manager service: registers and manages MCP servers (replacement for @deepseek-ai/dsh-mcp-manager) with OAuth, probes, restart and watch over ctx.mcpClientHost.',
        summary: 'The MCP manager service.',
        tags: [],
        key: 'mcpManager',
        exportName: 'McpManager',
        members: [
          {
            kind: 'method',
            name: 'register',
            signature: 'register(name: string, entry: McpServerRegistration): () => void',
            summary: 'Contribute one server for the calling plugin lifetime.',
          },
          {
            kind: 'method',
            name: 'list',
            signature: 'list(): McpManagedServerView[]',
            summary: 'Read registered servers and retained runtime records without mounting or probing.',
          },
          {
            kind: 'method',
            name: 'watch',
            signature: 'async *watch(signal: AbortSignal): AsyncIterable<McpManagedServerView[]>',
            summary: 'Stream server views: the current list on subscription, then after each status or entry change.',
          },
          {
            kind: 'method',
            name: 'whenSettled',
            signature: 'async whenSettled(signal: AbortSignal): Promise<string[]>',
            summary: 'Wait until no listed server is in the first attempt of a connection.',
          },
          {
            kind: 'method',
            name: 'restart',
            signature: 'async restart(name: string): Promise<void>',
            summary: 'Rebuild one server: dispose the live instance and mount a fresh one with a fresh reconnect budget.',
          },
          {
            kind: 'method',
            name: 'probeFromClient',
            signature: 'probeFromClient(name: string, signal: AbortSignal): Promise<McpProbeResult>',
            summary: 'Probe one server for a management surface.',
          },
          {
            kind: 'method',
            name: 'probe',
            signature: 'async probe(name: string, options?: McpProbeOptions): Promise<McpProbeResult>',
            summary: 'Probe one registered server without touching its live instance.',
          },
          {
            kind: 'method',
            name: 'startAuthorization',
            signature: 'async startAuthorization(name: string): Promise<McpOAuthAttemptView>',
            summary: 'Start explicit OAuth authorization, retaining the active grant until a successful commit.',
          },
          {
            kind: 'method',
            name: 'cancelAuthorization',
            signature: 'async cancelAuthorization(name: string, id: McpOAuthAttemptId): Promise<void>',
            summary: 'Cancel the selected attempt and drain its work.',
          },
          {
            kind: 'method',
            name: 'signOut',
            signature: 'async signOut(name: string): Promise<void>',
            summary: 'Drain authorization, probes, and connections before deleting the local grant, then remount.',
          },
          {
            kind: 'method',
            name: 'dispose',
            signature: 'async dispose(): Promise<void>',
            summary: 'Stop the manager: refuse new operations, end watch streams, unmount every instance.',
          },
        ],
        types: []
      },
      {
        description: 'MCP hub web service: sanitized runtime snapshot, sanitized configuration for editing forms, and actions (recheck/auto/switch/editor operations) for the Web settings section.',
        summary: 'MCP hub web service.',
        tags: [],
        key: 'mcpHub',
        exportName: 'McpHub',
        members: [
          {
            kind: 'method',
            name: 'snapshot',
            signature: 'snapshot(): { servers: HubServerSnapshot[], info: { configured: number; invalid: number } }',
            summary: 'Read the sanitized runtime snapshot of the MCP hub servers.',
          },
          {
            kind: 'method',
            name: 'config',
            signature: 'config(): { servers: HubServerConfig[] }',
            summary: 'Read the sanitized configuration (no header values, origin-only URLs, header names only).',
          },
          {
            kind: 'method',
            name: 'action',
            signature: 'async action(request: HubActionRequest): Promise<HubActionResult>',
            summary: 'Run one web action: recheck, auto, switch, addServer, addUpstream, editUpstream, remove or setHeader.',
          },
        ],
        types: []
      }
    ],
    events: [
      {
        description: 'A managed server connection status or authorization view changed; read list() for the current authorization view.',
        summary: 'A managed server connection status or authorization view changed.',
        tags: [],
        name: 'mcp-manager/status',
        mode: 'parallel',
        signature: "'mcp-manager/status'(name: string, status: McpManagedServerStatus): void | Promise<void>"
      }
    ],
    objects: []
  }
}
