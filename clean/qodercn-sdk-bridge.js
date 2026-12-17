'use strict';
// All models use the official CN SDK and real MCP calls. No model HTTP backend.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setImmediate: nextTick } = require('node:timers/promises');
const { AppError, apiError } = require('./errors');
const { apiKeyGuard } = require('./auth');
const { serve } = require('./api-codec');
const { readClientHints } = require('./client-hints');
const { log } = require('./logger');
const arcCredits = require('./arc-credits');
const { redactString } = require('./redact');
const { resolveModelRoute } = require('./models');
const { getCliBackend, getCliEnvironment } = require('./qodercn-cli');
const { startRefreshableMcp } = require('./refreshable-mcp');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

const daemonExecutables = new Set();
let spawnConfigured = false;
function configureDaemonSpawn(executable) {
  daemonExecutables.add(path.resolve(executable).toLowerCase());
  if (spawnConfigured) return;
  spawnConfigured = true;
  const spawn = childProcess.spawn;
  // SDK 1.0.61 exposes no daemon spawn-options callback. Apply Windows' native
  // flag only to our exact CLI binary/--sdk invocation, inside this proxy process.
  childProcess.spawn = function (command, args, options) {
    if (typeof command === 'string' && Array.isArray(args) && args.includes('--sdk') && daemonExecutables.has(path.resolve(command).toLowerCase())) {
      const isolated = args.includes('--setting-sources') ? args : [...args, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} })];
      return spawn.call(this, command, isolated, { ...options, ...(process.platform === 'win32' ? { windowsHide: true } : {}) });
    }
    return spawn.call(this, command, args, options);
  };
  syncBuiltinESMExports();
}

const invalid = (code, message, status = 400) => new AppError(status, code, message, 'invalid_request_error');
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = value => createHash('sha256').update(stable(value)).digest('hex');

function toolName(name) {
  if (typeof name !== 'string' || !name || name.length > 128) throw invalid('invalid_tool_name', 'Tool names must contain 1 to 128 characters.');
  if (/^[A-Za-z0-9_-]{1,50}$/.test(name)) return name;
  // Qoder's model wire has shorter names than MCP. Escape only when necessary;
  // the readable hash is stable across catalog order, sessions and compaction.
  const readable = name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 36) || 'tool';
  return readable + '_' + hash(name).slice(0, 12);
}

function buildToolCatalog(definitions, validators) {
  const catalog = new Map();
  for (const definition of definitions) {
    const name = toolName(definition.name);
    if (catalog.has(name)) throw invalid('duplicate_tool_name', 'Tool names must be unique.');
    let validate;
    try { validate = validators.getValidator(definition.parameters); }
    catch { throw invalid('invalid_tool_schema', `Invalid JSON Schema for ${definition.name}.`); }
    catalog.set(name, { definition, validate });
  }
  return catalog;
}

function discoveredToolAdditions(state, config, body, results) {
  if (!state.refreshCatalog || !state.running || !results.length ||
      hash({ ...state.config, tools: config.tools }) !== hash(config)) return [];
  const old = new Map(state.config.tools.map(tool => [tool.name, tool]));
  const next = new Map(config.tools.map(tool => [tool.name, tool]));
  if ([...old].some(([name, tool]) => hash(tool) !== hash(next.get(name) ?? null))) return [];
  const ids = new Set(results.filter(result => !result.is_error).map(result => result.tool_use_id));
  const references = new Set(body.input.filter(item => item.type === 'function_call_output' && ids.has(item.call_id))
    .flatMap(item => item.toolReferences || []));
  const deferred = new Set(body.deferredTools);
  const added = config.tools.filter(tool => !old.has(tool.name));
  return added.every(tool => references.has(tool.name) && deferred.has(tool.name)) ? added : [];
}

function contentParts(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) throw invalid('invalid_content', 'Message content must be text or content blocks.');
  return content.map(part => {
    if (['input_text', 'output_text', 'text'].includes(part.type) && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part.type === 'input_image' && typeof part.image_url === 'string') {
      const data = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url);
      return { type: 'image', source: data ? { type: 'base64', media_type: data[1], data: data[2] } : { type: 'url', url: part.image_url } };
    }
    throw invalid('unsupported_content', `Unsupported SDK content: ${part.type}`);
  });
}

function conversation(input) {
  const messages = [];
  const append = (role, blocks) => {
    if (!blocks.length) return;
    let message = messages.at(-1);
    if (message?.role !== role) messages.push(message = { role, content: [] });
    for (const block of blocks) {
      const previous = message.content.at(-1);
      if (previous?.type === 'text' && block.type === 'text') previous.text += block.text;
      else message.content.push(block);
    }
  };
  for (const item of input) {
    if (['system', 'developer'].includes(item.role)) continue;
    if (item.type === 'function_call') {
      let args;
      try { args = JSON.parse(item.arguments); } catch { throw invalid('invalid_tool_arguments', 'Historical tool arguments must be valid JSON.'); }
      if (!item.call_id || !item.name || !args || typeof args !== 'object' || Array.isArray(args)) throw invalid('invalid_tool_call', 'Tool calls require an ID, name and argument object.');
      append('assistant', [{ type: 'tool_use', id: item.call_id, name: item.name, input: args }]);
    } else if (item.type === 'function_call_output') {
      if (!item.call_id) throw invalid('invalid_tool_result', 'Tool results require a call ID.');
      append('user', [{ type: 'tool_result', tool_use_id: item.call_id, content: contentParts(item.output), ...(item.is_error ? { is_error: true } : {}) }]);
    } else {
      if (!['user', 'assistant'].includes(item.role)) throw invalid('invalid_role', 'Unsupported conversation role.');
      append(item.role, contentParts(item.content));
    }
  }
  return messages;
}

function appendAssistant(messages, text, calls) {
  const blocks = [...(text ? [{ type: 'text', text }] : []), ...calls.map(call => ({ type: 'tool_use', id: call.call_id, name: call.name, input: JSON.parse(call.arguments) }))];
  return [...structuredClone(messages), ...(blocks.length ? [{ role: 'assistant', content: blocks }] : [])];
}

function prefixMatches(history, messages) {
  return history.length <= messages.length && history.every((message, index) => stable(message) === stable(messages[index]));
}

const bashReceipts = require('./bash-receipts.cjs');
// Special handling is keyed by the issued tool's exact name. Every other
// tool uses the standard path, including DeepSeek Harness's ops_bash.
const toolAdapters = new Map([['Bash', bashReceipts]]);
function confirmedToolContinuation(state, messages, results, desktopCwd, readBashReceipt) {
  if (!state?.running || results.length !== 1 || state.history.length !== messages.length - 1) return false;
  const [result] = results;
  const pending = state.pending.get(result.tool_use_id);
  if (!pending?.delivered || pending.desktopCwd !== desktopCwd || result.is_error) return false;
  const adapter = toolAdapters.get(pending.call.name);
  if (!adapter) return false;
  const assistant = messages.at(-2);
  if (assistant?.role !== 'assistant') return false;
  const index = assistant.content.findIndex(b => b.type === 'tool_use' && b.name === pending.call.name && b.id === result.tool_use_id);
  if (index < 0) return false;
  const restored = adapter.restoreInput({
    issued: JSON.parse(pending.call.arguments), returned: assistant.content[index].input,
    desktopCwd, result, sessionId: state.id, readReceipt: readBashReceipt,
  });
  if (!restored) return false;

  // Check the full prefix with the single confirmed rewrite restored. Keep
  // the client's actual history when resuming, and never run the tool again.
  const content = assistant.content.slice();
  content[index] = { ...content[index], input: restored.input };
  const matches = prefixMatches(state.history, [...messages.slice(0, -2), { ...assistant, content }]);
  if (matches && restored.executionNote) {
    pending.executionNote = restored.executionNote;
    log('CN SDK Bash execution receipt matched', { session: state.id, call: result.tool_use_id });
  }
  return matches;
}

function mailbox() {
  const items = [];
  const receipts = new Map();
  let wake;
  let previous;
  let ended = false;
  return {
    items,
    push(item) { if (!ended) { items.push(item); wake?.(); wake = undefined; } },
    send(item) {
      return new Promise((resolve, reject) => {
        if (ended) return reject(new Error('The SDK input stream is closed.'));
        receipts.set(item, { resolve, reject });
        this.push(item);
      });
    },
    close() {
      ended = true;
      for (const receipt of receipts.values()) receipt.reject(new Error('The SDK input stream is closed.'));
      receipts.clear();
      wake?.(); wake = undefined;
    },
    async next() {
      // SDK 1.0.61 requests the next input only after transport.write completes.
      // streamInput() itself returns before that write, so it is not a receipt.
      receipts.get(previous)?.resolve();
      receipts.delete(previous);
      while (!items.length && !ended) await new Promise(resolve => { wake = resolve; });
      previous = items.shift();
      return previous === undefined ? { done: true } : { value: previous, done: false };
    },
    async return() { this.close(); return { done: true }; },
    [Symbol.asyncIterator]() { return this; },
  };
}

async function waitForInitialization(promise, signal) {
  const cancelled = () => new AppError(499, 'request_cancelled', 'Request was cancelled while waiting for initialization.');
  if (signal?.aborted) throw cancelled();
  let onAbort;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      onAbort = () => reject(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally { if (onAbort) signal?.removeEventListener('abort', onAbort); }
}

let dependencies;
function loadDependencies() {
  return dependencies ||= Promise.all([
    import('@qodercn-ai/qodercn-agent-sdk'),
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
    import('@modelcontextprotocol/sdk/validation/cfworker'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
  ]).then(([sdk, mcp, types, validation, http]) => ({ sdk, ...mcp, ...types, ...validation, ...http }));
}

// SessionStore is the SDK's external transcript interface. At a history reset,
// import role-tagged native entries, rather than asking the model to read JSON.
function transcriptStore(sessionId, messages, model) {
  let parentUuid = null;
  const seed = messages.map(message => {
    const uuid = randomUUID();
    const entry = { type: message.role, uuid, parentUuid, sessionId, timestamp: new Date().toISOString(), isSidechain: false,
      message: { ...structuredClone(message), ...(message.role === 'assistant' ? { id: 'msg_' + uuid, model, stop_reason: message.content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn' } : {}) } };
    parentUuid = uuid;
    for (const block of entry.message.content) if (block.type === 'tool_use') block.name = 'mcp__bridge__' + toolName(block.name);
    return entry;
  });
  const entries = new Map();
  return {
    async load(key) { return structuredClone(entries.get(stable(key)) ?? (key.sessionId === sessionId && !key.subpath ? seed : null)); },
    async append(key, values) { const id = stable(key); entries.set(id, [...(entries.get(id) || []), ...structuredClone(values)]); },
  };
}

function sessionHint(req, client) {
  const bridgeSession = req.get('X-Qoder-Bridge-Session');
  let hint = bridgeSession || req.get('X-Session-Affinity') || req.get('Session-ID') || req.body.session_id;
  if (!hint) hint = client.sessionId ?? (client.metadataSessionId === undefined ? hint : client.metadataSessionId);
  if (hint !== undefined && (typeof hint !== 'string' || !hint || hint.length > 512 || /[\x00-\x1f]/.test(hint))) throw invalid('invalid_session_id', 'Invalid conversation identifier.');
  // Keep auxiliary requests and subagents out of the main session even when
  // their tools match. An explicit bridge-issued session remains authoritative.
  return hint && client.lane && !bridgeSession ? hash([client.kind, hint, client.lane]) : hint;
}

function sdkError(error) {
  if (error instanceof AppError) return error;
  const message = redactString(String(error?.message || error)).replace(/[\r\n]/g, ' ').slice(0, 600);
  const status = /auth|login|credential|token.*expired/i.test(message) ? 401 : /quota|rate.?limit/i.test(message) ? 429 : 502;
  return new AppError(status, 'qodercn_sdk_error', message, status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'api_error');
}

class SessionBridge {
  constructor({ load = loadDependencies, ttl = Number(process.env.QODER_BRIDGE_SESSION_TTL_MS || 1800000), readBashReceipt } = {}) {
    this.load = load;
    this.readBashReceipt = readBashReceipt;
    this.ttl = ttl;
    if (!Number.isSafeInteger(ttl) || ttl < 1) throw new Error('QODER_BRIDGE_SESSION_TTL_MS must be a positive integer.');
    this.sessions = new Map();
    this.opening = new Map();
    this.byCall = new Map();
    this.hints = new Map();
    this.daemon = undefined;
    this.stopped = false;
  }

  async runtime() {
    if (this.stopped) throw new AppError(503, 'bridge_stopping', 'The bridge is stopping.');
    const deps = await this.load();
    if (!this.daemon) {
      const env = getCliEnvironment();
      const executable = getCliBackend().command;
      configureDaemonSpawn(executable);
      this.daemon = deps.sdk.startDaemon({ auth: deps.sdk.qodercliAuth(), pathToQoderCLIExecutable: executable, launchMode: 'process', env })
        .catch(error => { this.daemon = undefined; throw sdkError(error); });
    }
    return { ...deps, daemon: await this.daemon };
  }

  touch(state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => this.dispose(state, new AppError(408, 'session_expired', 'The idle bridge session expired.')).catch(() => {}), this.ttl);
    state.timer.unref?.();
  }

  async dispose(state, error = new AppError(499, 'request_cancelled', 'The bridge session was cancelled.'), preserveDirectory = false) {
    if (state.closed) return state.closing;
    state.closed = true;
    state.releaseIdle?.();
    clearTimeout(state.timer);
    this.sessions.delete(state.id);
    if (this.hints.get(state.hint) === state) this.hints.delete(state.hint);
    for (const [id, call] of state.pending) { call.clearReceipt?.(); this.byCall.delete(id); call.reject(error); }
    state.pending.clear();
    state.events.push({ type: 'error', error });
    state.input.close();
    state.abort.abort();
    state.closing = (async () => {
      try { await state.query?.close(); } catch { /* Abort already terminated the session. */ }
      await state.pump;
      try { await state.server?.close(); }
      finally { await state.refreshableMcp?.close(); }
      if (!preserveDirectory && path.dirname(state.directory) === path.resolve(os.tmpdir()) && path.basename(state.directory).startsWith('qoder-api-')) {
        await fs.promises.rm(state.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    })();
    return state.closing;
  }

  async create(body, messages, config, scope, hint, directory, usageSessionId) {
    const runtime = await this.runtime();
    const state = { id: randomUUID(), scope, hint, config, configId: hash(config), history: [], pending: new Map(), replies: new Map(), usageByMessage: new Map(), reportedUsage: {}, input: mailbox(), events: mailbox(),
      abort: new AbortController(), busy: true, initializing: true, running: false, closed: false, directory: directory || fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-api-')) };
    state.arcCreditMarker = arcCredits.markerOf(messages);
    state.arcUsageSessionId = usageSessionId; // ARC automatic credit attribution
    state.idle = new Promise(resolve => { state.releaseIdle = resolve; });
    this.sessions.set(state.id, state);
    if (hint) this.hints.set(hint, state);
    try {
      const validators = new runtime.CfWorkerJsonSchemaValidator();
      let catalog = buildToolCatalog(config.tools, validators);
      const refreshable = Boolean(body.deferredTools?.length && config.tools.length);
      const server = state.server = new runtime.McpServer({ name: 'bridge', version: '2.0.0' },
        { capabilities: { tools: refreshable ? { listChanged: true } : {} } });
      server.server.setRequestHandler(runtime.ListToolsRequestSchema, async () => ({ tools: [...catalog].map(([name, { definition }]) => ({ name, description: definition.description || definition.name, inputSchema: definition.parameters })) }));
      server.server.setRequestHandler(runtime.CallToolRequestSchema, async (request, extra) => {
        const tool = catalog.get(request.params.name);
        const args = request.params.arguments ?? {};
        if (!tool) return { isError: true, content: [{ type: 'text', text: 'Unknown client tool. Rediscover the available tools.' }] };
        const validation = tool.validate(args);
        if (!validation.valid) return { isError: true, content: [{ type: 'text', text: `Invalid arguments for ${tool.definition.name}: ${validation.errorMessage}` }] };
        const policy = state.policy;
        if (policy === 'none' || (typeof policy === 'object' && policy.name !== tool.definition.name)) return { isError: true, content: [{ type: 'text', text: 'This tool is excluded by the current client tool_choice.' }] };
        if (state.closed || !state.running) throw new Error('The client turn is no longer active.');
        const call = { type: 'function_call', call_id: 'call_' + randomUUID(), name: tool.definition.name, arguments: JSON.stringify(args) };
        return new Promise((resolve, reject) => {
          const cancelled = () => {
            if (state.pending.has(call.call_id)) {
              state.pending.get(call.call_id).clearReceipt?.();
              state.pending.delete(call.call_id); this.byCall.delete(call.call_id);
              reject(new Error('The MCP tool call was cancelled.'));
              this.dispose(state, new AppError(502, 'mcp_call_cancelled', 'The pending MCP call was cancelled by Qoder.')).catch(() => {});
            }
          };
          const settle = callback => value => { extra.signal.removeEventListener('abort', cancelled); callback(value); };
          state.pending.set(call.call_id, { call, delivered: false, resolve: settle(resolve), reject: settle(reject) });
          this.byCall.set(call.call_id, state);
          extra.signal.addEventListener('abort', cancelled, { once: true });
          if (extra.signal.aborted) cancelled();
          else state.events.push({ type: 'tool', call });
        });
      });
      const seed = messages.slice(0, -1);
      const store = seed.length ? transcriptStore(state.id, seed, config.model) : undefined;
      state.policy = body.tool_choice;
      if (refreshable) {
        let acknowledgeCatalog;
        state.refreshableMcp = await startRefreshableMcp(server, runtime.StreamableHTTPServerTransport,
          tools => acknowledgeCatalog?.(tools));
        state.refreshCatalog = async (nextConfig, added, signal) => {
          const updated = buildToolCatalog(nextConfig.tools, validators);
          const names = added.map(tool => toolName(tool.name));
          const deadline = AbortSignal.any([state.abort.signal, AbortSignal.timeout(4000), ...(signal ? [signal] : [])]);
          // In-process SDK MCP only relays RPC replies. Send the notification
          // on the standalone HTTP stream and wait for the updated tools/list.
          catalog = updated;
          const listed = new Promise(resolve => {
            acknowledgeCatalog = tools => {
              const visible = new Set(tools.map(tool => tool.name));
              if (names.every(name => visible.has(name))) resolve(true);
            };
          });
          try {
            await waitForInitialization(server.server.sendToolListChanged(), deadline);
            return await waitForInitialization(listed, deadline);
          } finally {
            acknowledgeCatalog = undefined;
          }
        };
      }
      state.query = runtime.sdk.query({ prompt: state.input, options: {
        daemon: runtime.daemon, cwd: state.directory, sessionId: seed.length ? undefined : state.id,
        ...(store ? { resume: state.id, sessionStore: store } : { persistSession: false }),
        abortController: state.abort, model: config.model, tools: [], allowedTools: ['mcp__bridge__*'], permissionMode: 'default',
        strictMcpConfig: true, settingSources: [], settings: { mcp: { lazyLoad: false } },
        mcpServers: { bridge: state.refreshableMcp?.config || { type: 'sdk', name: 'bridge', instance: server } },
        includePartialMessages: true,
        extraArgs: { 'max-output-tokens': String(body.max_output_tokens), ...(config.effort ? { 'reasoning-effort': config.effort } : {}) },
        systemPrompt: config.instructions,
      } });
      state.pump = this.pump(state).catch(error => {
        state.events.push({ type: 'error', error: sdkError(error) });
        queueMicrotask(() => this.dispose(state, sdkError(error)).catch(() => {}));
      });
      await state.query.initializationResult();
      log('CN SDK session created', { session: state.id, imported_messages: seed.length, reused_directory: Boolean(directory),
        imported_tool_results: messages.at(-1).content.filter(block => block.type === 'tool_result').length });
      this.touch(state);
      return state;
    } catch (error) { await this.dispose(state, sdkError(error)); throw sdkError(error); }
  }

  async pump(state) {
    let partial = '';
    let messageId;
    let emitted = '';
    for await (const record of state.query) {
      if (state.closed) return;
      if (record.parent_tool_use_id) continue;
      if (record.type === 'stream_event') {
        const event = record.event;
        if (event.type === 'message_start') { partial = ''; messageId = event.message?.id; emitted = ''; }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          partial += event.delta.text;
          emitted += event.delta.text;
          state.events.push({ type: 'text', text: event.delta.text });
        }
      } else if (record.type === 'assistant' && !record.isVisibleInTranscriptOnly) {
        if (record.error || record.isApiErrorMessage) throw new Error((record.message?.content || []).map(block => block.text || '').join('') || record.error || 'Qoder API request failed.');
        const text = (record.message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('');
        if (record.message.id && record.message.id !== messageId) { emitted = ''; messageId = record.message.id; }
        if (text.startsWith(emitted) && text.length > emitted.length) state.events.push({ type: 'text', text: text.slice(emitted.length) });
        emitted = text;
        if (record.message?.usage) state.usageByMessage.set(record.message.id || record.uuid, record.message.usage);
      } else if (record.type === 'result') {
        try {
          arcCredits.record(state.id, state.arcCreditMarker, record, state.config.model);
          arcCredits.recordUsage(state.id, state.arcUsageSessionId, record, state.config.model);
        } catch (error) { log('ARC credits receipt failed', { message: redactString(error.message) }); }
        if (record.is_error || String(record.subtype).startsWith('error')) throw new Error(record.error_message || record.errors?.join('; ') || 'Qoder could not complete this turn.');
        if (state.pending.size) throw new Error('Qoder finished while client tool results were still pending.');
        state.running = false;
        state.events.push({ type: 'done', usage: record.usage, stop: record.stop_reason });
        partial = '';
        emitted = '';
      }
    }
    if (!state.closed) throw new Error('Qoder SDK closed the conversation unexpectedly.');
  }

  async request(body, { scope = 'default', hint, signal, retry = false, usageSessionId } = {}) {
    const requestScope = scope;
    if (usageSessionId) scope += ':dsh:' + usageSessionId;
    if (signal?.aborted) throw new AppError(499, 'request_cancelled', 'Request was cancelled.');
    const messages = conversation(body.input);
    const creditMarker = arcCredits.markerOf(messages);
    if (creditMarker) scope += ':arc:' + creditMarker.id + ':' + creditMarker.mode;
    if (messages.at(-1)?.role !== 'user') throw invalid('invalid_messages', 'The conversation must end with user input or tool results.');
    const route = resolveModelRoute(body.model);
    const model = route.cliModel === 'auto' && route.baseModelId && !['auto', 'qoder-cn'].includes(route.baseModelId) ? route.baseModelId : route.cliModel;
    const instructions = [
      'You are serving the external client conversation. Only client-supplied paths describe its workspace; the process directory is private transport storage.',
      body.instructions || '',
      ...body.input.filter(item => ['system', 'developer'].includes(item.role)).map(item => contentParts(item.content).map(part => part.text || '').join('\n')),
    ].filter(Boolean);
    const visible = (body.tools || []).filter(tool => body.tool_choice !== 'none' && (typeof body.tool_choice !== 'object' || body.tool_choice.name === tool.name));
    const policyInstruction = body.tool_choice === 'required' ? '\nUse at least one available client tool for this turn.' : typeof body.tool_choice === 'object' ? `\nUse the client tool ${body.tool_choice.name} for this turn.` : '';
    const config = { model, effort: route.reasoningEffort || process.env.QODERCN_REASONING_EFFORT, instructions: [...new Set(instructions)].join('\n\n') + policyInstruction,
      tools: [...visible].sort((a, b) => a.name.localeCompare(b.name)), max: body.max_output_tokens };
    const configId = hash(config);
    const fingerprint = hash({ messages, config, choice: body.tool_choice, parallel: body.parallel_tool_calls });
    const results = messages.at(-1).content.filter(block => block.type === 'tool_result');
    const owners = new Set(results.map(block => this.byCall.get(block.tool_use_id)).filter(Boolean));
    if (owners.size > 1) throw invalid('mixed_tool_results', 'Tool results belong to different conversations.');
    let state = owners.values().next().value || this.sessions.get(hint);
    if (state && state.scope !== scope) throw invalid('invalid_session_id', 'The session belongs to another client.');

    // Desktop shares its conversation ID with independent, tool-free requests.
    // Use declared tools: tool_choice=none can also occur inside a tool-enabled chat.
    const hasTools = Boolean(body.tools?.length);
    let hintKey = state?.hint || (hint ? JSON.stringify([scope, hint, hasTools]) : undefined);
    if (!state && hintKey) {
      state = this.hints.get(hintKey);
      if (messages.length > 1) {
        const otherKey = JSON.stringify([scope, hint, !hasTools]);
        const other = this.hints.get(otherKey);
        // A real continuation may add or remove tools. Preserve its workspace
        // and let the usual configuration/history checks decide whether to rebase.
        if (other?.history.length && prefixMatches(other.history, messages) &&
            !(state?.history.length && prefixMatches(state.history, messages))) {
          // Move to the requested slot on rebase if it is free. An occupied
          // slot may still be serving an unrelated request.
          if (state) hintKey = otherKey;
          state = other;
        }
      }
    }
    const openingKey = hintKey || scope + ':' + fingerprint;
    if (this.opening.has(openingKey)) {
      await waitForInitialization(this.opening.get(openingKey), signal);
      return this.request(body, { scope: requestScope, hint, signal, retry, usageSessionId });
    }
    if (!state && !hint) {
      // A new "hello" without a conversation ID is not evidence of a retry of
      // another client's chat. Stable tool IDs and multi-turn history are.
      const identifiable = messages.length > 1 || retry;
      const candidates = [...this.sessions.values()].filter(item => identifiable && item.scope === scope && !item.closed && (item.activeFingerprint === fingerprint || item.replies.has(fingerprint) || (item.history.length && item.configId === configId && prefixMatches(item.history, messages))));
      if (candidates.length === 1) state = candidates[0];
      else if (candidates.length > 1) throw invalid('ambiguous_session', 'More than one conversation matches. Supply X-Qoder-Bridge-Session.', 409);
    }
    if (state?.busy) {
      if (state.initializing || state.activeFingerprint === fingerprint) {
        await waitForInitialization(state.idle, signal);
        return this.request(body, { scope: requestScope, hint, signal, retry, usageSessionId });
      }
      throw invalid('session_busy', 'A different request is already active for this conversation.', 409);
    }
    if (state?.replies.has(fingerprint)) { this.touch(state); return this.replay(state, state.replies.get(fingerprint)); }
    const continues = state && (prefixMatches(state.history, messages) ||
      (state.configId === configId && confirmedToolContinuation(state, messages, results, body.desktopCwd, this.readBashReceipt)));
    if (results.length) {
      const ids = new Set(results.map(block => block.tool_use_id));
      const preceding = messages.at(-2)?.content || [];
      // After restart/expiry there is no suspended MCP handler. Complete API
      // call/result pairs are still valid history: import them via SessionStore
      // and continue without executing the completed client tools again.
      const delivered = state?.running ? [...state.pending.values()].filter(item => item.delivered)
        : preceding.filter(block => block.type === 'tool_use').map(block => ({ call: {
          call_id: block.id, name: block.name, arguments: JSON.stringify(block.input),
        } }));
      // Tool results correlate by call ID, not argument serialization. Clients
      // may fill schema defaults or apply hooks before executing a tool. A
      // changed argument history is imported below, preserving what executed.
      const preserved = item => preceding.some(block => block.type === 'tool_use' && block.id === item.call.call_id && block.name === item.call.name);
      if (ids.size !== results.length || delivered.length !== results.length || delivered.some(item => !ids.has(item.call.call_id) || !preserved(item))) {
        log('client tool results rejected', { session: state?.id, expected_calls: delivered.length, received_results: results.length,
          duplicate_results: ids.size !== results.length, unmatched_calls: delivered.filter(item => !ids.has(item.call.call_id) || !preserved(item)).length });
        throw invalid('invalid_tool_results', 'Return each outstanding tool result exactly once with its matching assistant tool-call ID and name.');
      }
    }
    if (!state || !continues || state.configId !== configId) {
      const previous = state;
      const added = previous && continues ? discoveredToolAdditions(previous, config, body, results) : [];
      if (added.length) {
        previous.busy = true;
        previous.activeFingerprint = fingerprint;
        previous.idle = new Promise(resolve => { previous.releaseIdle = resolve; });
      }
      const opening = (async () => {
        if (added.length) {
          try {
            if (await previous.refreshCatalog(config, added, signal) && !previous.closed &&
                results.every(result => previous.pending.has(result.tool_use_id))) {
              previous.config = config;
              previous.configId = configId;
              log('CN SDK tool catalog refreshed', { session: previous.id, tools_added: added.length });
              return previous;
            }
          } catch (error) {
            if (signal?.aborted) {
              await this.dispose(previous);
              throw error;
            }
            if (error instanceof AppError && error.status === 400) {
              previous.busy = false;
              previous.activeFingerprint = undefined;
              previous.releaseIdle();
              throw error;
            }
            log('CN SDK tool catalog refresh failed', { session: previous.id, code: error.code || error.name });
          }
          log('CN SDK tool catalog refresh unavailable', { session: previous.id });
        }
        if (previous) {
          // A genuine history/config change imports native history, but keeps
          // the same private workspace. Completed client tools are not rerun.
          log('CN SDK session rebased', { session: previous.id, history_changed: !continues,
            configuration_changed: previous.configId !== configId, tools_changed: hash(previous.config.tools) !== hash(config.tools) });
          await this.dispose(previous, undefined, true);
        }
        const directory = previous && fs.existsSync(previous.directory) ? previous.directory : undefined;
        return this.create(body, messages, config, scope, hintKey, directory, usageSessionId);
      })();
      this.opening.set(openingKey, opening);
      try { state = await opening; }
      finally { this.opening.delete(openingKey); }
    }
    if (signal?.aborted) { await this.dispose(state); throw new AppError(499, 'request_cancelled', 'Request was cancelled.'); }
    if (!state.busy) state.idle = new Promise(resolve => { state.releaseIdle = resolve; });
    state.busy = true;
    state.activeFingerprint = fingerprint;
    state.policy = body.tool_choice;
    this.touch(state);
    if (results.length && state.running) {
      const context = messages.at(-1).content.filter(block => block.type !== 'tool_result');
      if (context.length) {
        try {
          // Official SDK non-query input: preserve reminders/user text without
          // interrupting or rebuilding the MCP call waiting for its result.
          await waitForInitialization(state.input.send({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: context },
            parent_tool_use_id: null, client_composed: true, priority: 'next', shouldQuery: false }), signal);
        } catch (error) { await this.dispose(state, error); throw error; }
      }
      for (const result of results) {
        const pending = state.pending.get(result.tool_use_id);
        pending.clearReceipt?.();
        state.pending.delete(result.tool_use_id); this.byCall.delete(result.tool_use_id);
        const content = result.content.map(part => part.type !== 'image' ? part : part.source.type === 'base64'
          ? { type: 'image', data: part.source.data, mimeType: part.source.media_type }
          : { type: 'resource_link', uri: part.source.url, name: 'tool-result-image' });
        if (pending.executionNote) content.push({ type: 'text', text: pending.executionNote });
        pending.resolve({ content, ...(result.is_error ? { isError: true } : {}) });
      }
    } else {
      if (state.running) { state.busy = false; state.releaseIdle?.(); throw invalid('turn_pending', 'The current turn is waiting for client tool results.', 409); }
      const delta = continues && state.history.length ? messages.slice(state.history.length) : [messages.at(-1)];
      if (!delta.length || delta.some(message => message.role !== 'user')) { state.busy = false; state.releaseIdle?.(); throw invalid('invalid_continuation', 'A continuation must append user input.'); }
      state.running = true;
      state.usageByMessage = new Map();
      state.reportedUsage = {};
      state.input.push({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: delta.flatMap(message => message.content) }, parent_tool_use_id: null, client_composed: true });
    }
    return this.segment(state, body, messages, fingerprint, signal);
  }

  replay(state, frames) {
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream', 'X-Qoder-Bridge-Session': state.id } });
  }

  segment(state, body, messages, fingerprint, signal) {
    let finished = false;
    const abort = () => this.dispose(state).catch(() => {});
    signal?.addEventListener('abort', abort, { once: true });
    const detach = () => { finished = true; state.busy = false; state.initializing = false; state.releaseIdle?.(); signal?.removeEventListener('abort', abort); };
    const stream = new ReadableStream({
      start: controller => {
        const frames = [];
        let text = '';
        const calls = [];
        const emit = frame => { frames.push(frame); controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n')); };
        const handle = event => {
          if (event.type === 'error') throw event.error;
          if (event.type === 'text') { text += event.text; emit({ type: 'response.output_text.delta', output_index: 0, delta: event.text }); }
          if (event.type === 'tool') {
            const pending = state.pending.get(event.call.call_id);
            if (pending && !pending.delivered) {
              pending.delivered = true;
              pending.desktopCwd = body.desktopCwd;
              if (this.readBashReceipt === bashReceipts.readReceipt) {
                pending.clearReceipt = toolAdapters.get(event.call.name)?.prepare(state.id, event.call);
              }
              calls.push(event.call);
            }
          }
        };
        (async () => {
          let done;
          for (;;) {
            const event = await state.events.next();
            if (event.done) throw new Error('SDK event stream ended unexpectedly.');
            handle(event.value);
            if (event.value.type === 'done') { done = event.value; break; }
            if (calls.length) {
              await nextTick();
              while (state.events.items.length) {
                if (body.parallel_tool_calls === false && state.events.items[0].type === 'tool') break;
                handle(state.events.items.shift());
              }
              break;
            }
          }
          if (done && (body.tool_choice === 'required' || typeof body.tool_choice === 'object')) throw new AppError(502, 'required_tool_missing', 'Qoder completed without the required client tool call.');
          if (text) emit({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text }] } });
          calls.forEach((call, index) => {
            emit({ type: 'response.output_item.added', output_index: index + 1, item: { ...call, arguments: '' } });
            emit({ type: 'response.function_call_arguments.delta', output_index: index + 1, delta: call.arguments });
            emit({ type: 'response.output_item.done', output_index: index + 1, item: call });
          });
          const total = done?.usage || [...state.usageByMessage.values()].reduce((sum, item) => {
            for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) sum[key] = (sum[key] || 0) + (item[key] || 0);
            return sum;
          }, {});
          const usage = {};
          for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) usage[key] = Math.max(0, (total[key] || 0) - (state.reportedUsage[key] || 0));
          state.reportedUsage = total;
          usage.total_tokens = (usage.input_tokens || 0) + (usage.output_tokens || 0);
          const truncated = done?.stop === 'max_tokens';
          emit({ type: truncated ? 'response.incomplete' : 'response.completed', response: { status: truncated ? 'incomplete' : 'completed', usage } });
          state.history = appendAssistant(messages, text, calls);
          state.replies.set(fingerprint, frames);
          detach();
          this.touch(state);
          controller.close();
        })().catch(error => {
          detach();
          try { controller.error(sdkError(error)); } catch { /* HTTP client disconnected. */ }
          this.dispose(state, sdkError(error)).catch(() => {});
        });
      },
      cancel: async () => { if (!finished) { detach(); await this.dispose(state); } },
    });
    if (signal?.aborted) abort();
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'X-Qoder-Bridge-Session': state.id } });
  }

  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.sessions.values()].map(state => this.dispose(state)));
    if (this.daemon) { const daemon = await this.daemon.catch(() => undefined); await daemon?.stop(); }
  }
}

const bridge = new SessionBridge({ readBashReceipt: bashReceipts.enabled ? bashReceipts.readReceipt : undefined });
async function nativeFetch(_url, options) {
  return bridge.request(JSON.parse(options.body), { scope: options.scope, hint: options.hint, signal: options.signal, retry: options.retry, usageSessionId: options.usageSessionId });
}

async function middleware(req, res, next) {
  // Match Express' existing case-insensitive, optional-trailing-slash routes.
  const anthropic = /^\/(?:v1\/){0,2}messages\/?$/i.test(req.path);
  const chat = /^\/(?:v1\/){0,2}chat\/completions\/?$/i.test(req.path);
  if (req.method !== 'POST' || (!anthropic && !chat)) return next();
  apiKeyGuard(req, res, async () => {
    try {
      const hint = sessionHint(req, readClientHints(req));
      const usageSessionId = arcCredits.sessionOf(req);
      const scope = (anthropic ? 'anthropic:' : 'openai:') + hash(req.get?.('user-agent') || 'unknown');
      const retry = Number(req.get?.('x-stainless-retry-count') || 0) > 0;
      await serve(req, res, anthropic, (url, options) => nativeFetch(url, { ...options, scope, hint, retry, usageSessionId }));
    } catch (error) {
      error = sdkError(error);
      log('CN SDK request failed', { code: error.code, status: error.status, message: redactString(error.message) });
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) return apiError(req, res, error);
      const data = anthropic ? { type: 'error', error: { type: error.type, message: error.message } } : { error: { message: error.message, type: error.type, code: error.code } };
      res.write(`${anthropic ? 'event: error\n' : ''}data: ${JSON.stringify(data)}\n\n`); res.end();
    }
  });
}

module.exports = { nativeFetch, middleware, close: () => bridge.close(), SessionBridge, conversation, toolName, transcriptStore };
