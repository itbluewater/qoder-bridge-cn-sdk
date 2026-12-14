'use strict';
const assert = require('node:assert/strict');
const { CfWorkerJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/cfworker');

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

function fakeRuntime(initializationGate = Promise.resolve(), recordedCall, recordedText = '') {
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
                if (text === 'TOOLS' || (recordedCall && text === 'RECORDED_TOOL')) {
                  if (recordedText) output.push({ type: 'stream_event', event: {
                    type: 'content_block_delta', delta: { type: 'text_delta', text: recordedText },
                  } });
                  const server = options.mcpServers.bridge.instance;
                  const catalog = await server.handlers.get('list')();
                  if (!recordedCall) assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ['Edit', 'Read']);
                  const result = await Promise.all((recordedCall ? [recordedCall] : ['Read', 'Edit'].map(name => ({ name, arguments: { enabled: false } }))).map(params => server.handlers.get('call')(
                    { params }, { signal: new AbortController().signal })));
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

module.exports = { fakeRuntime };
