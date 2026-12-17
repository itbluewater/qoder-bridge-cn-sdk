'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CfWorkerJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/cfworker');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { McpServer: HttpMcpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema, ToolListChangedNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
const { SessionBridge, conversation, toolName, transcriptStore } = require('../clean/qodercn-sdk-bridge');
const { buildRequest, frames } = require('../clean/api-codec');
const { readClientHints } = require('../clean/client-hints');
const { once } = require('node:events');
const { createApp } = require('../clean/app');
const nativeBridge = require('../clean/qodercn-sdk-bridge');
const qoderCli = require('../clean/qodercn-cli');
const { clearDynamicModels } = require('../clean/models');

// This fake never imports the Qoder SDK or launches a process. It exercises the
// HTTP handoff while the same MCP handler is suspended, then resolves that call.
function queue() {
  const values = [];
  let wake;
  let closed = false;
  return {
    push(value) { values.push(value); wake?.(); },
    close() { closed = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      while (!closed || values.length) {
        if (values.length) yield values.shift();
        else await new Promise(resolve => { wake = resolve; });
      }
    },
  };
}

function fakeRuntime(initializationGate = Promise.resolve(), runTurn) {
  const queries = [];
  let starts = 0;
  class McpServer {
    constructor() { this.handlers = new Map(); this.server = { setRequestHandler: (schema, handler) => this.handlers.set(schema, handler) }; }
    async close() {}
  }
  const runtime = {
    McpServer, ListToolsRequestSchema: 'list', CallToolRequestSchema: 'call', CfWorkerJsonSchemaValidator,
    ...(runTurn ? { McpServer: HttpMcpServer, ListToolsRequestSchema, CallToolRequestSchema, StreamableHTTPServerTransport } : {}),
    sdk: {
      qodercliAuth: () => ({ type: 'qodercli' }),
      async startDaemon(options) {
        starts++;
        await initializationGate;
        assert.equal(options.launchMode, 'process');
        assert.match(options.pathToQoderCLIExecutable, /qoderclicn/);
        return { async stop() {} };
      },
      query({ prompt, options }) {
        assert.equal(options.permissionMode, 'default');
        const output = queue();
        let closed = false;
        let driver;
        const turns = [];
        const mcp = options.mcpServers.bridge.type === 'http' ? new Client({ name: 'fake-qoder', version: '1.0.0' }) : undefined;
        let listed = [];
        const discover = async () => { listed = (await mcp.listTools()).tools; };
        mcp?.setNotificationHandler(ToolListChangedNotificationSchema, discover);
        const query = {
          options, results: [], inputs: [], mcp,
          async initializationResult() {
            if (mcp) {
              await mcp.connect(new StreamableHTTPClientTransport(new URL(options.mcpServers.bridge.url)));
              await discover();
            }
            return {};
          },
          async mcpServerStatus() { return [{ name: 'bridge', status: 'connected', tools: listed }]; },
          async close() { closed = true; output.close(); await mcp?.close(); await driver; },
          [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
        };
        queries.push(query);
        driver = (async () => {
          try {
            for await (const input of prompt) {
              if (closed) break;
              query.inputs.push(input);
              if (input.shouldQuery === false) continue;
              // Real SDK input consumption is independent of a pending MCP
              // handler, so non-query context can arrive while it waits.
              turns.push((async () => {
                const text = input.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
                if (text === 'WAIT') return;
                if (runTurn) {
                  const reply = await runTurn(input.message.content, query);
                  output.push({ type: 'assistant', message: { id: 'native_' + queries.length, content: [{ type: 'text', text: reply }] } });
                } else if (text === 'TOOLS') {
                  const server = options.mcpServers.bridge.instance;
                  const catalog = await server.handlers.get('list')();
                  assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ['Edit', 'Read']);
                  const result = await Promise.all(['Read', 'Edit'].map(name => server.handlers.get('call')(
                    { params: { name, arguments: { enabled: false } } }, { signal: new AbortController().signal })));
                  query.results.push(...result);
                  output.push({ type: 'assistant', message: { id: 'native_reply', content: [{ type: 'text', text: 'receipt' }] } });
                } else {
                  output.push({ type: 'assistant', message: { id: 'native_' + queries.length, content: [{ type: 'text', text: 'reply:' + text }] } });
                }
                output.push({ type: 'result', subtype: 'success', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } });
              })().catch(error => { if (!closed) output.push({ type: 'result', subtype: 'error', error_message: error.message }); }));
            }
          } catch (error) { if (!closed) throw error; }
          finally { await Promise.all(turns); output.close(); }
        })();
        return query;
      },
    },
  };
  return { runtime, queries, starts: () => starts };
}

const schema = { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false };
const tools = ['Read', 'Edit'].map(name => ({ type: 'function', name, description: name, parameters: schema }));
const body = text => ({ model: 'deepseek-flash', input: [{ role: 'user', content: text }], tools, tool_choice: 'auto', max_output_tokens: 4096, parallel_tool_calls: true });
async function collect(response) { const result = []; for await (const frame of frames(response)) result.push(frame); return result; }

test('only documented client markers select client-specific session hints', () => {
  const hints = (body, headers = {}) => readClientHints({ body, get: name => headers[name] });
  const billing = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.345; cc_entrypoint=claude-desktop-3p;' };
  const desktop = { system: [billing] };
  const harnessHeaders = { 'user-agent': 'deepseek-harness/0.3.0 (+https://example.invalid) dsh-profile/desktop' };
  assert.equal(hints(desktop).kind, 'claude-desktop');
  assert.equal(hints({ system: [{ type: 'text', text: 'System rules' }, billing] }).kind, 'generic');
  assert.equal(hints({ messages: [{ role: 'user', content: billing.text }] }).kind, 'generic');
  assert.equal(hints({ metadata: { user_id: '{broken' } }).kind, 'generic');
  assert.equal(hints({ metadata: { user_id: '{"cc_entrypoint":"cli"}' }, ...desktop }).kind, 'generic');
  assert.equal(hints(desktop, harnessHeaders).kind, 'generic');
  assert.equal(hints({}, { 'x-claude-code-session-id': 'session', 'x-claude-code-request-class': 'auxiliary' }).kind, 'generic');
  assert.equal(hints({}, harnessHeaders).kind, 'deepseek-harness');
  assert.equal(hints({}, { 'user-agent': 'other/1 dsh-profile/desktop' }).kind, 'deepseek-harness');
  assert.equal(hints({}, { 'user-agent': 'not-deepseek-harness/1' }).kind, 'generic');
  assert.equal(hints({}, { ...harnessHeaders, 'x-deepseek-harness-session-id': 'first, second' }).sessionId, undefined);
});

test('Anthropic tool search results allow calling the discovered tool and continuing the conversation', async t => {
  const name = 'mcp__docs__lookup';
  const searchInput = { query: 'select:' + name };
  const discoveredTool = { name, input_schema: schema, defer_loading: true };
  const searchTool = { name: 'ToolSearch', input_schema: { type: 'object',
    properties: { query: { type: 'string' } }, required: ['query'] } };
  let searches = 0;
  let lookups = 0;

  const fake = fakeRuntime(Promise.resolve(), async (content, query) => {
    if (content.some(block => block.type === 'text' && block.text === 'Continue')) return 'same conversation';
    const call = (name, args) => query.mcp.callTool({ name, arguments: args });
    let result = content.find(block => block.type === 'tool_result');
    if (!result) {
      searches++;
      result = await call(searchTool.name, searchInput);
    }
    assert.deepEqual(result.content, [
      { type: 'text', text: 'Search matched one tool.' },
      { type: 'text', text: 'Discovered client tool: "' + name + '".' },
    ]);
    const [catalog] = await query.mcpServerStatus();
    assert.deepEqual(catalog.tools.find(tool => tool.name === name).inputSchema, schema);
    lookups++;
    const lookup = await call(name, { enabled: false });
    assert.deepEqual(lookup.content, [{ type: 'text', text: 'lookup result' }]);
    return 'used the discovered tool';
  });
  t.mock.method(SessionBridge.prototype, 'runtime', async () => ({ ...fake.runtime, daemon: { async stop() {} } }));
  const previousKey = process.env.PROXY_API_KEY;
  process.env.PROXY_API_KEY = 'local-tool-search-test-key';
  const server = createApp().listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    for (const lateDefinition of [false, true]) {
      const catalog = lateDefinition
        ? [searchTool, { name: 'DeferredToolPlaceholder', input_schema: { type: 'object' }, defer_loading: true }]
        : [searchTool, discoveredTool];
      const request = { model: 'deepseek-flash', tools: catalog, messages: [{ role: 'user', content: 'Find and use the lookup tool.' }] };
      const post = messages => fetch('http://127.0.0.1:' + server.address().port + '/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': process.env.PROXY_API_KEY, 'Content-Type': 'application/json',
          'anthropic-beta': 'tool-search-tool-2025-10-19', 'X-Qoder-Bridge-Session': 'tool-search-' + lateDefinition },
        body: JSON.stringify({ ...request, messages }),
        signal: AbortSignal.timeout(5000),
      });
      const before = fake.queries.length;
      const first = await post(request.messages);
      const search = await first.json();
      assert.equal(first.status, 200, JSON.stringify(search));
      assert.equal(search.content[0].name, searchTool.name);
      assert.deepEqual(search.content[0].input, searchInput);
      const originalQuery = fake.queries.at(-1);
      const searchResult = reference => [...request.messages, { role: 'assistant', content: search.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: search.content[0].id, content: [
          { type: 'text', text: 'Search matched one tool.' },
          { type: 'tool_reference', tool_name: reference },
        ] }] }];

      if (lateDefinition) request.tools = [...catalog, discoveredTool];
      if (!lateDefinition) {
        const invalid = await post(searchResult('undeclared_tool'));
        assert.equal(invalid.status, 400);
        assert.match((await invalid.json()).error.message, /Tool reference .* not found/);
      }
      const searched = [...searchResult(name), { role: 'system', content: [
        { type: 'text', text: '<system-reminder>\n<total_tokens>14999998 tokens left</total_tokens>\n</system-reminder>' },
      ] }];
      const second = await post(searched);
      const discovery = await second.json();
      assert.equal(second.status, 200, JSON.stringify(discovery));
      assert.equal(discovery.content[0].name, name);
      assert.deepEqual(discovery.content[0].input, { enabled: false });
      assert.equal(fake.queries.length, before + 1);
      const continuedQuery = fake.queries.at(-1);
      assert.equal(continuedQuery, originalQuery);
      assert.equal(second.headers.get('X-Qoder-Bridge-Session'), first.headers.get('X-Qoder-Bridge-Session'));

      const lookedUp = [...searched, { role: 'assistant', content: discovery.content }, { role: 'user', content: [
        { type: 'tool_result', tool_use_id: discovery.content[0].id, content: 'lookup result' },
      ] }];
      const third = await post(lookedUp);
      const answer = await third.json();
      assert.equal(third.status, 200, JSON.stringify(answer));
      assert.equal(answer.content[0].text, 'used the discovered tool');
      const fourth = await post([...lookedUp, { role: 'assistant', content: answer.content }, { role: 'user', content: 'Continue' }]);
      const continuation = await fourth.json();
      assert.equal(fourth.status, 200, JSON.stringify(continuation));
      assert.equal(continuation.content[0].text, 'same conversation');
      assert.equal(fake.queries.at(-1), continuedQuery);
      assert.equal(fourth.headers.get('X-Qoder-Bridge-Session'), second.headers.get('X-Qoder-Bridge-Session'));
    }
    assert.equal(searches, 2);
    assert.equal(lookups, 2);
  } finally {
    await nativeBridge.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (previousKey === undefined) delete process.env.PROXY_API_KEY;
    else process.env.PROXY_API_KEY = previousKey;
  }
});

test('CN SDK keeps pending MCP calls alive, returns real results, deduplicates retries and cleans cancellation', async () => {
  const fake = fakeRuntime();
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  const folders = [];
  try {
    const request = body('TOOLS');
    const first = await collect(await bridge.request(request, { hint: 'chat-a' }));
    folders.push(fake.queries[0].options.cwd);
    const calls = first.filter(frame => frame.type === 'response.output_item.done' && frame.item.type === 'function_call').map(frame => frame.item);
    assert.deepEqual(calls.map(call => call.name).sort(), ['Edit', 'Read']);
    assert.equal(fake.queries.length, 1);
    assert.equal(fake.queries[0].results.length, 0);
    assert.equal(bridge.byCall.size, 2);
    assert.deepEqual(await collect(await bridge.request(request, { hint: 'chat-a' })), first);
    assert.equal(fake.queries.length, 1);
    const continuation = { ...request, tools: [...tools].reverse(), input: [
      ...request.input, ...calls,
      ...calls.map((call, i) => ({ type: 'function_call_output', call_id: call.call_id, output: i ? 'not found' : 'file content', ...(i ? { is_error: true } : {}) })),
      { role: 'user', content: 'Keep using the client workspace.' },
    ] };
    await assert.rejects(bridge.request({ ...continuation, input: continuation.input.filter(item => item.call_id !== calls[1].call_id) }), /each outstanding/);
    const final = await collect(await bridge.request(continuation));
    assert.equal(final.find(frame => frame.type === 'response.output_text.delta').delta, 'receipt');
    assert.equal(fake.queries.length, 1);
    assert.equal(fake.queries[0].inputs.length, 2);
    assert.equal(fake.queries[0].inputs[1].shouldQuery, false);
    assert.equal(fake.queries[0].inputs[1].priority, 'next');
    assert.equal(fake.queries[0].inputs[1].message.content[0].text, 'Keep using the client workspace.');
    assert.equal(fake.queries[0].results[1].isError, true);
    assert.deepEqual(await collect(await bridge.request(continuation)), final);
    const signal = new AbortController();
    const waiting = await bridge.request(body('WAIT'), { hint: 'cancel', signal: signal.signal });
    folders.push(fake.queries[1].options.cwd);
    signal.abort();
    await assert.rejects(collect(waiting), /cancelled/);
    assert.equal(fake.starts(), 1);
    const firstId = [...bridge.sessions.keys()][0];
    const changed = await bridge.request({ ...body('new question'), input: [{ role: 'user', content: 'replaced history' }] }, { hint: firstId });
    await collect(changed);
    folders.push(fake.queries.at(-1).options.cwd);
    assert.equal(fake.queries.at(-1).inputs[0].message.content[0].text, 'replaced history');
    assert.equal(fake.queries.at(-1).options.cwd, folders[0]);
  } finally { await bridge.close(); }
  assert.ok(folders.every(folder => !fs.existsSync(folder)));
});

test('repeated Desktop system/developer reminders keep the same effective configuration in both codecs', () => {
  for (const anthropic of [false, true]) {
    const request = { model: 'deepseek-flash', messages: [
      { role: 'system', content: 'Workspace rules' },
      { role: 'developer', content: 'Session reminder' },
      { role: 'user', content: 'hello' },
    ] };
    const repeated = { ...request, messages: [...request.messages,
      { role: 'system', content: 'Workspace rules' },
      { role: 'developer', content: 'Session reminder' },
      ...Array.from({ length: 40 }, () => ({ role: 'system', content: 'Workspace rules' })),
    ] };
    assert.deepEqual(buildRequest(repeated, anthropic), buildRequest(request, anthropic));
    assert.notEqual(buildRequest({ ...request, messages: [...request.messages, { role: 'system', content: 'Changed rules' }] }, anthropic).instructions,
      buildRequest(request, anthropic).instructions);
  }
});

test('restart imports completed tool results plus Continue without rerunning the old call', async () => {
  const fake = fakeRuntime();
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  const request = { ...body('unused'), input: [
    { role: 'user', content: 'Read the file' },
    { type: 'function_call', call_id: 'previous_process_call', name: 'Read', arguments: '{"enabled":false}' },
    { type: 'function_call_output', call_id: 'previous_process_call', output: 'already executed', is_error: true },
    { role: 'user', content: 'Continue' },
  ] };
  try {
    await assert.rejects(bridge.request({ ...request, input: request.input.filter(item => item.type !== 'function_call') }), /each outstanding/);
    await assert.rejects(bridge.request({ ...request, input: [...request.input, request.input[2]] }), /each outstanding/);
    const result = await collect(await bridge.request(request, { hint: 'restarted-client' }));
    assert.equal(fake.queries.length, 1);
    assert.equal(fake.queries[0].results.length, 0);
    assert.deepEqual(fake.queries[0].inputs[0].message.content.map(block => block.type), ['tool_result', 'text']);
    assert.equal(fake.queries[0].inputs[0].message.content[0].is_error, true);
    const { resume, sessionStore } = fake.queries[0].options;
    const seed = await sessionStore.load({ sessionId: resume });
    assert.equal(seed.at(-1).message.content[0].name, 'mcp__bridge__Read');
    assert.deepEqual(await collect(await bridge.request(request, { hint: 'restarted-client' })), result);
    assert.equal(fake.queries.length, 1);
  } finally { await bridge.close(); }
});

test('client-filled default arguments preserve valid call/result pairs and import the executed history', async () => {
  const fake = fakeRuntime();
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  try {
    const request = { ...body('TOOLS'), tools: tools.map(tool => tool.name !== 'Edit' ? tool : { ...tool,
      parameters: { ...schema, properties: { ...schema.properties, replace_all: { type: 'boolean', default: false } } },
    }) };
    const first = await collect(await bridge.request(request, { hint: 'defaults-client' }));
    const calls = first.filter(frame => frame.type === 'response.output_item.done' && frame.item.type === 'function_call').map(frame => frame.item);
    const echoed = calls.map(call => call.name !== 'Edit' ? call : { ...call,
      arguments: JSON.stringify({ ...JSON.parse(call.arguments), replace_all: false }),
    });
    const continuation = { ...request, input: [...request.input, ...echoed,
      ...calls.map(call => ({ type: 'function_call_output', call_id: call.call_id, output: 'executed successfully' })),
    ] };
    const wrongName = { ...continuation, input: continuation.input.map(item => item.type === 'function_call' && item.name === 'Edit' ? { ...item, name: 'Read' } : item) };
    await assert.rejects(bridge.request(wrongName, { hint: 'defaults-client' }), /matching assistant tool-call ID and name/);
    const result = await collect(await bridge.request(continuation, { hint: 'defaults-client' }));
    assert.equal(fake.queries.length, 2);
    assert.equal(fake.queries[1].options.cwd, fake.queries[0].options.cwd);
    assert.equal(fake.queries[0].results.length, 0); // The old handler was cancelled, never executed again.
    const { resume, sessionStore } = fake.queries[1].options;
    const seed = await sessionStore.load({ sessionId: resume });
    const edit = seed.at(-1).message.content.find(block => block.type === 'tool_use' && block.name === 'mcp__bridge__Edit');
    assert.equal(edit.input.replace_all, false);
    assert.equal(fake.queries[1].inputs[0].message.content.filter(block => block.type === 'tool_result').length, 2);
    assert.deepEqual(await collect(await bridge.request(continuation, { hint: 'defaults-client' })), result);
    assert.equal(fake.queries.length, 2);
  } finally { await bridge.close(); }
});

test('structured import preserves roles, stable names, false arguments, images and error results', async () => {
  const request = buildRequest({ model: 'deepseek-flash', max_tokens: 4096, tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: schema })), messages: [
    { role: 'user', content: 'question' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'old_call', name: 'Read', input: { enabled: false } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old_call', content: 'failed', is_error: true }] },
  ] }, true);
  const messages = conversation(request.input);
  assert.equal(messages.at(-1).content[0].is_error, true);
  const store = transcriptStore('seed', messages.slice(0, -1), 'dfmodel');
  const entries = await store.load({ sessionId: 'seed', projectKey: 'anything' });
  assert.deepEqual(entries.map(entry => entry.message.role), ['user', 'assistant']);
  assert.equal(entries[1].parentUuid, entries[0].uuid);
  assert.equal(entries[1].message.content[0].name, 'mcp__bridge__Read');
  assert.equal(entries[1].message.content[0].input.enabled, false);
  assert.equal(toolName('Edit'), 'Edit');
  assert.equal(toolName('long.name.' + 'x'.repeat(80)), toolName('long.name.' + 'x'.repeat(80)));
  assert.notEqual(toolName('a.b'), toolName('a_b'));
  const selected = buildRequest({ model: 'x', messages: [{ role: 'user', content: 'hello' }], tools: tools.map(tool => ({ type: 'function', function: tool })), tool_choice: { type: 'function', function: { name: 'Edit' } } }, false);
  assert.equal(selected.tools.length, 2);
  assert.deepEqual(selected.tool_choice, { type: 'function', name: 'Edit' });
  assert.deepEqual(conversation([{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }] }])[0].content[0].source, { type: 'base64', media_type: 'image/png', data: 'YQ==' });
});

test('a duplicate startup request waits for the same initialization instead of returning 409', async () => {
  let ready;
  const fake = fakeRuntime(new Promise(resolve => { ready = resolve; }));
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  try {
    const request = body('hello');
    const first = bridge.request(request, { hint: 'startup-probe' });
    const duplicate = bridge.request(request, { hint: 'startup-probe' });
    ready();
    const responses = await Promise.all([first, duplicate]);
    const results = await Promise.all(responses.map(collect));
    assert.deepEqual(results[0], results[1]);
    assert.equal(fake.queries.length, 1);
    assert.equal(fake.starts(), 1);
  } finally { await bridge.close(); }
});

test('HTTP aliases, both API formats and streaming keep using the same SDK/MCP flow', async t => {
  const fake = fakeRuntime();
  t.mock.method(SessionBridge.prototype, 'runtime', async () => ({ ...fake.runtime, daemon: { async stop() {} } }));
  let modelLists = 0;
  t.mock.method(qoderCli, 'listCliModels', async () => {
    modelLists++;
    return [{ id: 'step-5', name: 'Step 5', cliModel: 'step-5', reasoning: true }];
  });
  const previousKey = process.env.PROXY_API_KEY;
  process.env.PROXY_API_KEY = 'local-http-test-key';
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  let serial = 0;
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'x-api-key': process.env.PROXY_API_KEY };
    const post = (path, body, extra = {}) => fetch(base + path, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json',
        'X-Qoder-Bridge-Session': 'http-' + serial++, ...extra },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true });
    assert.equal((await (await fetch(base + '/')).json()).cli_backend, 'cn');
    const redirect = await fetch(base + '/ui', { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), '/ui/');
    assert.match(await (await fetch(base + '/ui/')).text(), /<html/i);
    assert.equal((await fetch(base + '/ui/app.js')).status, 200);
    await Promise.all([app.refreshDynamicModels(), app.refreshDynamicModels()]);
    assert.equal(modelLists, 1);
    // Preserve the original public metadata alias; versioned APIs need a key.
    assert.equal((await fetch(base + '/models')).status, 200);
    assert.equal((await fetch(base + '/v1/models')).status, 401);
    for (const prefix of ['', '/v1', '/v1/v1']) {
      const models = await (await fetch(base + prefix + '/models', { headers })).json();
      assert.ok(models.data.some(model => model.id === 'step-5'));
      const estimate = await post(prefix + '/messages/count_tokens', { system: 'ABCD', messages: [{ role: 'user', content: 'abcdefgh' }] });
      assert.deepEqual(await estimate.json(), { input_tokens: 4 });
      const denied = await post(prefix + '/messages', { messages: [{ role: 'user', content: 'hello' }] }, { 'x-api-key': 'wrong' });
      assert.equal(denied.status, 401);
      assert.equal((await denied.json()).type, 'error');
      for (const anthropic of [false, true]) {
        for (const suffix of ['', '/']) {
          const request = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hello' }] };
          const path = prefix + (anthropic ? '/messages' : '/chat/completions') + suffix;
          const response = await post(path, request);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('x-qoder-transport'), 'mcp-native');
          assert.ok(response.headers.get('x-qoder-bridge-session'));
          const result = await response.json();
          assert.equal(anthropic ? result.content[0].text : result.choices[0].message.content, 'reply:hello');
        }
      }
    }
    for (const path of ['/V1/MESSAGES/', '/V1/CHAT/COMPLETIONS/']) {
      const response = await post(path, { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-qoder-transport'), 'mcp-native');
      await response.json();
    }

    const originalBody = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'Hello from a marked session' }] };
    const sessionOf = async (path, body, extra) => {
      const response = await post(path, body, { 'X-Qoder-Bridge-Session': '', ...extra });
      assert.equal(response.status, 200);
      const session = response.headers.get('x-qoder-bridge-session');
      await response.json();
      assert.ok(session);
      return session;
    };
    const desktopBody = { ...originalBody, metadata: { user_id: '{"cc_entrypoint":"claude-desktop-3p"}' } };
    const desktop = { 'x-claude-code-session-id': 'test-desktop', 'x-claude-code-request-class': 'main' };
    const mainSession = await sessionOf('/v1/messages', desktopBody, desktop);
    assert.notEqual(await sessionOf('/v1/messages', desktopBody, { ...desktop, 'x-claude-code-request-class': 'auxiliary' }), mainSession);
    assert.notEqual(await sessionOf('/v1/messages', desktopBody, { ...desktop, 'x-claude-code-agent-id': 'agent-one' }), mainSession);
    assert.equal(await sessionOf('/v1/messages', desktopBody, desktop), mainSession);
    assert.equal(await sessionOf('/v1/messages', originalBody, { 'X-Session-Affinity': 'test-desktop' }), mainSession);

    const harness = { 'user-agent': 'deepseek-harness/0.3.0 dsh-profile/desktop', 'x-deepseek-harness-session-id': 'test-harness' };
    const harnessSession = await sessionOf('/v1/chat/completions', originalBody, harness);
    assert.notEqual(await sessionOf('/v1/chat/completions', originalBody, { ...harness, 'x-deepseek-harness-compact': '1' }), harnessSession);
    assert.equal(await sessionOf('/v1/chat/completions', originalBody, harness), harnessSession);
    assert.equal(await sessionOf('/v1/chat/completions', originalBody, { 'user-agent': harness['user-agent'], 'X-Session-Affinity': 'test-harness' }), harnessSession);

    const beforeDenied = fake.queries.length;
    const foreign = await post('/v1/messages', { messages: [{ role: 'user', content: 'hello' }] }, { Origin: 'https://example.invalid' });
    assert.equal(foreign.status, 403);
    assert.equal(fake.queries.length, beforeDenied);
    const invalid = await post('/v1/messages', { messages: [] });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).type, 'error');

    for (const anthropic of [false, true]) {
      const path = anthropic ? '/v1/messages' : '/v1/chat/completions';
      const streamed = await post(path, { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hello' }] });
      const events = await streamed.text();
      assert.equal(streamed.status, 200);
      assert.match(events, /reply:hello/);
      assert.match(events, anthropic ? /event: message_stop/ : /data: \[DONE\]/);
      const request = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'TOOLS' }],
        tools: tools.map(tool => anthropic ? { name: tool.name, input_schema: schema }
          : { type: 'function', function: { name: tool.name, parameters: schema } }) };
      const firstResponse = await post(path, request);
      assert.equal(firstResponse.status, 200);
      const first = await firstResponse.json();
      const assistant = anthropic ? { role: 'assistant', content: first.content } : first.choices[0].message;
      const ids = anthropic ? first.content.map(block => block.id) : assistant.tool_calls.map(call => call.id);
      assert.equal(ids.length, 2);
      const query = fake.queries.at(-1);
      assert.equal(query.results.length, 0);
      const continuation = { ...request, messages: [...request.messages, assistant,
        ...(anthropic ? [{ role: 'user', content: [
          ...ids.map((id, i) => ({ type: 'tool_result', tool_use_id: id, content: i ? 'failed' : 'read content', ...(i ? { is_error: true } : {}) })),
          { type: 'text', text: 'Continue' },
        ] }] : [
          ...ids.map((id, i) => ({ role: 'tool', tool_call_id: id, content: i ? 'failed' : 'read content', ...(i ? { is_error: true } : {}) })),
          { role: 'user', content: 'Continue' },
        ]),
      ] };
      const count = fake.queries.length;
      const completed = await post(path, continuation);
      assert.equal(completed.status, 200);
      const result = await completed.json();
      assert.equal(anthropic ? result.content[0].text : result.choices[0].message.content, 'receipt');
      assert.equal(fake.queries.length, count);
      assert.equal(query.results[1].isError, true);
      assert.equal(query.inputs[1].shouldQuery, false);
    }
    const usage = await (await fetch(base + '/usage/local', { headers })).json();
    assert.ok(usage.totalRequests >= 10);
    assert.ok(usage.estimatedTotalTokens > 0);
    assert.equal((await post('/usage/reset-local', {})).status, 200);
    assert.equal((await (await fetch(base + '/usage/local', { headers })).json()).totalRequests, 0);
  } finally {
    await nativeBridge.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    clearDynamicModels();
    if (previousKey === undefined) delete process.env.PROXY_API_KEY;
    else process.env.PROXY_API_KEY = previousKey;
  }
});
