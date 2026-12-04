'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { CfWorkerJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/cfworker');
const { SessionBridge, conversation, toolName, transcriptStore } = require('../clean/qodercn-sdk-bridge');
const { buildRequest, frames } = require('../clean/api-codec');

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

function fakeRuntime(initializationGate = Promise.resolve()) {
  const queries = [];
  let starts = 0;
  class McpServer {
    constructor() { this.handlers = new Map(); this.server = { setRequestHandler: (schema, handler) => this.handlers.set(schema, handler) }; }
    async close() {}
  }
  const runtime = {
    McpServer, ListToolsRequestSchema: 'list', CallToolRequestSchema: 'call', CfWorkerJsonSchemaValidator,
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
        const query = {
          options, results: [], inputs: [],
          initializationResult: async () => ({}),
          async close() { closed = true; output.close(); await driver; },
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
                if (text === 'TOOLS') {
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
