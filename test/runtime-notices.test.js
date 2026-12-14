'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRequest, frames } = require('../clean/api-codec');
const { SessionBridge, toolName } = require('../clean/qodercn-sdk-bridge');
const { fakeRuntime } = require('../test-support/fake-runtime.cjs');

const cwd = '# Environment update\n - Primary working directory: C:\\second (was C:\\first)';
const task = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nAutomated background-task event.\n\n' +
  '<task-notification><task-id>t1</task-id><status>completed</status><summary>Finished</summary></task-notification>';
const wrap = text => '\n\n[Client runtime notification — not user input]\n' + text + '\n\n';
const user = content => ({ role: 'user', content });
const system = content => ({ role: 'system', content });

async function drain(response) {
  const list = [];
  for await (const event of frames(response)) list.push(event);
  return list;
}

// The offline replay can supply original notice text, tool arguments and the
// preceding history with private business messages replaced by placeholders.
async function replayNotice({ prefix, tool, args, notice }, tools) {
  const fake = fakeRuntime(undefined, { name: toolName(tool), arguments: args });
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  const route = { hint: 'desktop-session' };
  const request = messages => buildRequest({ model: 'minimax-m4', tools, system: 'Application rules', messages }, true);
  try {
    const messages = [...prefix, user('RECORDED_TOOL')];
    const first = await bridge.request(request(messages), route);
    const id = first.headers.get('X-Qoder-Bridge-Session');
    const call = (await drain(first)).find(f => f.type === 'response.output_item.done' && f.item.type === 'function_call').item;
    const query = fake.queries[0];
    const notices = () => query.inputs.filter(i => i.shouldQuery === false).flatMap(i => i.message.content.map(b => b.text));
    const pending = bridge.byCall.get(call.call_id).pending.get(call.call_id);
    const resolve = pending.resolve;
    let beforeResult = false;
    pending.resolve = value => {
      beforeResult = notices().includes(wrap(notice));
      resolve(value);
    };
    const next = request([...messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: call.call_id, name: tool, input: args }] },
      user([{ type: 'tool_result', tool_use_id: call.call_id, content: 'tool result' }]), system(notice),
    ]);
    const resumed = await bridge.request(next, route);
    await drain(resumed);
    await drain(await bridge.request(next, { ...route, retry: true }));
    return {
      sameSession: resumed.headers.get('X-Qoder-Bridge-Session') === id && fake.queries.length === 1,
      beforeResult, onceAfterRetry: notices().filter(text => text === wrap(notice)).length === 1,
      toolDelivered: query.results.length === 1,
    };
  } finally { await bridge.close(); }
}

if (require.main === module && process.argv.includes('--replay')) {
  (async () => {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { cases, tools } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const totals = {};
    for (const entry of cases) {
      const count = totals[entry.kind] ||= { cases: 0, sameSession: 0, beforeResult: 0, onceAfterRetry: 0, toolDelivered: 0 };
      const metrics = await replayNotice(entry, tools);
      count.cases++;
      for (const [key, value] of Object.entries(metrics)) count[key] += Number(value);
    }
    console.log('REPLAY ' + JSON.stringify(totals));
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('Desktop runtime notices arrive verbatim before the waiting tool resumes, including on retry', async () => {
    for (const notice of [cwd, task + '\n\n<total_tokens>123 tokens left</total_tokens>']) {
      const metrics = await replayNotice({ prefix: [], tool: 'Read', args: {}, notice }, [{ name: 'Read', input_schema: { type: 'object' } }]);
      assert.ok(Object.values(metrics).every(Boolean));
    }
  });

  test('runtime notices keep their turn and stable instructions keep their authority', () => {
    const body = { system: cwd, messages: [user('work'), system(cwd), system(task),
      { role: 'developer', content: cwd }, system(cwd + '\nAdditional rule'), user('continue')] };
    const parsed = buildRequest(body, true);
    assert.equal(parsed.instructions, cwd + '\n\n' + cwd + '\nAdditional rule');
    assert.deepEqual(parsed.input.map(m => m.content), ['work', wrap(cwd), wrap(task), 'continue']);
  });

  test('ordinary follow-ups receive notices in order and resumed sessions import them in history', async () => {
    const fake = fakeRuntime();
    const bridge = new SessionBridge({ load: async () => fake.runtime });
    const request = messages => buildRequest({ model: 'minimax-m4', messages }, true);
    try {
      const route = { hint: 'original' };
      const start = await bridge.request(request([user('start')]), route);
      await drain(start);
      const past = [user('start'), { role: 'assistant', content: 'reply:start' }];
      const history = [...past, system(cwd), system(task), user('continue')];
      const next = await bridge.request(request(history), route);
      await drain(next);
      assert.equal(next.headers.get('X-Qoder-Bridge-Session'), start.headers.get('X-Qoder-Bridge-Session'));
      const text = wrap(cwd) + wrap(task) + 'continue';
      assert.deepEqual(fake.queries[0].inputs[1].message.content, [{ type: 'text', text }]);
      const restored = await bridge.request(request([...history, { role: 'assistant', content: 'reply:' + text }, user('next')]), { hint: 'restored' });
      await drain(restored);
      const { sessionStore, resume } = fake.queries[1].options;
      const transcript = await sessionStore.load({ sessionId: resume });
      assert.deepEqual(transcript[2].message.content, [{ type: 'text', text }]);
      assert.equal(fake.queries[1].inputs.length, 1);
    } finally { await bridge.close(); }
  });
}
