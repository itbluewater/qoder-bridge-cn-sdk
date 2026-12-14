'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { buildRequest, frames } = require('../clean/api-codec');
const { SessionBridge, toolName } = require('../clean/qodercn-sdk-bridge');
const { fakeRuntime } = require('../test-support/fake-runtime.cjs');

async function readFrames(response) {
  const result = [];
  for await (const frame of frames(response)) result.push(frame);
  return result;
}

async function replay({ historyLength, tool, issued, returned }, tools) {
  const fake = fakeRuntime(undefined, { name: toolName(tool), arguments: issued });
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  const route = { hint: 'shared-desktop-id' };
  // Keep the recorded number of prior messages without storing their contents.
  const messages = Array.from({ length: historyLength - 2 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', content: String(index),
  }));
  messages.push({ role: 'user', content: 'RECORDED_TOOL' });
  const main = { model: 'minimax-m4', tools, messages };
  try {
    const start = await bridge.request(buildRequest(main, true), route);
    const id = start.headers.get('X-Qoder-Bridge-Session');
    const call = (await readFrames(start)).find(f => f.type === 'response.output_item.done' && f.item.type === 'function_call').item;
    assert.equal(call.name, tool);
    const auxiliary = await bridge.request(buildRequest({
      model: 'deepseek-flash', messages: [{ role: 'user', content: 'aux' }],
    }, true), route);
    await readFrames(auxiliary);
    const mainKept = bridge.sessions.has(id);
    const finish = await bridge.request(buildRequest({ ...main, messages: [...messages,
      { role: 'assistant', content: [{ type: 'tool_use', name: tool, id: call.call_id, input: returned }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.call_id, content: 'receipt from Desktop' }] },
    ] }, true), route);
    await readFrames(finish);
    return {
      mainKept, sameSession: finish.headers.get('X-Qoder-Bridge-Session') === id,
      delivered: fake.queries[0].results.length,
      reimported: fake.queries.slice(1).some(query => Boolean(query.options.sessionStore)),
    };
  } finally {
    await bridge.close();
  }
}

if (require.main === module && process.argv.includes('--replay')) {
  // Input contains local trace data. Only aggregate counters are printed.
  (async () => {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { cases, tools } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const totals = { cases: 0, mainKept: 0, sameSession: 0, delivered: 0, reimported: 0 };
    for (const entry of cases) {
      const metrics = await replay(entry, tools);
      totals.cases++;
      for (const key of Object.keys(metrics)) totals[key] += Number(metrics[key]);
    }
    console.log('REPLAY ' + JSON.stringify(totals));
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('a tool-free request sharing the Desktop ID preserves the suspended main tool call', async () => {
    const tools = [{ name: 'Read', input_schema: { type: 'object' } }];
    const result = await replay({ historyLength: 4, tool: 'Read', issued: {}, returned: {} }, tools);
    assert.deepEqual(result, { mainKept: true, sameSession: true, delivered: 1, reimported: false });
  });

  test('an auxiliary cancellation leaves the concurrently running main turn usable', async () => {
    const fake = fakeRuntime();
    const bridge = new SessionBridge({ load: async () => fake.runtime });
    const route = { hint: 'same-id' };
    const abort = new AbortController();
    const main = { model: 'deepseek-flash', tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'none' }, messages: [{ role: 'user', content: 'main' }] };
    try {
      const [auxiliary, first] = await Promise.all([
        bridge.request(buildRequest({ model: main.model, messages: [{ role: 'user', content: 'WAIT' }] }, true), { ...route, signal: abort.signal }),
        bridge.request(buildRequest(main, true), route),
      ]);
      await readFrames(first);
      abort.abort();
      await assert.rejects(readFrames(auxiliary), /cancelled/);
      const next = await bridge.request(buildRequest({ ...main, messages: [...main.messages,
        { role: 'assistant', content: 'reply:main' }, { role: 'user', content: 'next' },
      ] }, true), route);
      await readFrames(next);
      assert.equal(next.headers.get('X-Qoder-Bridge-Session'), first.headers.get('X-Qoder-Bridge-Session'));
    } finally { await bridge.close(); }
  });

  test('adding tools to a tool-free conversation preserves its workspace and isolates the next auxiliary request', async () => {
    const fake = fakeRuntime();
    const bridge = new SessionBridge({ load: async () => fake.runtime });
    const route = { hint: 'same-id' };
    const first = { model: 'minimax-m4', messages: [{ role: 'user', content: 'start' }] };
    try {
      await readFrames(await bridge.request(buildRequest(first, true), route));
      const continued = { ...first, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [...first.messages,
        { role: 'assistant', content: 'reply:start' }, { role: 'user', content: 'next' }] };
      const main = await bridge.request(buildRequest(continued, true), route);
      await readFrames(main);
      assert.equal(fake.queries[0].options.cwd, fake.queries[1].options.cwd);
      await readFrames(await bridge.request(buildRequest({ ...first, messages: [{ role: 'user', content: 'aux' }] }, true), route));
      assert.ok(bridge.sessions.has(main.headers.get('X-Qoder-Bridge-Session')));
    } finally { await bridge.close(); }
  });
}
