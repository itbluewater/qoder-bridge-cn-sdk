'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionBridge } = require('../clean/qodercn-sdk-bridge');
const { buildRequest, frames } = require('../clean/api-codec');
const { fakeRuntime } = require('../test-support/fake-runtime.cjs');

async function drain(response) {
  return Array.fromAsync(frames(response));
}

async function replay(entry) {
  const { issued, cwdNotice, nextNotice, text = '', error, editPast, tool = 'Bash' } = entry;
  let { returned, output } = entry;
  const fake = fakeRuntime(undefined, { name: tool, arguments: issued }, text);
  const bridge = new SessionBridge({ load: async () => fake.runtime, readBashReceipt: entry.readBashReceipt });
  const route = { hint: 'desktop' };
  const request = messages => buildRequest({ model: 'minimax-m4', tools: [{ name: tool, input_schema: { type: 'object' } }], messages }, true);
  const messages = [{ role: 'user', content: 'begin' }, ...(entry.priorSystem || []).map(content => ({ role: 'system', content }))];
  if (cwdNotice) messages.push({ role: 'system', content: cwdNotice });
  messages.push({ role: 'assistant', content: 'ready' }, { role: 'user', content: 'RECORDED_TOOL' });
  try {
    const first = await bridge.request(request(messages), route);
    const events = await drain(first);
    const call = events.find(f => f.type === 'response.output_item.done' && f.item.type === 'function_call').item;
    assert.equal(call.name, tool);
    assert.deepEqual(JSON.parse(call.arguments), issued);
    if (entry.execute) ({ returned, output } = await entry.execute(first.headers.get('X-Qoder-Bridge-Session'), call));
    const content = [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', name: tool, id: call.call_id, input: returned }];
    if (editPast) messages[0] = { role: 'user', content: 'changed earlier message' };
    messages.push({ role: 'assistant', content }, { role: 'user', content: [
      { type: 'tool_result', tool_use_id: call.call_id, content: output, is_error: error || false },
    ] });
    if (nextNotice) messages.push({ role: 'system', content: nextNotice });
    const next = await bridge.request(request(messages), route);
    const reply = await drain(next);
    const session = next.headers.get('X-Qoder-Bridge-Session');
    const kept = first.headers.get('X-Qoder-Bridge-Session') === session;
    const inputs = fake.queries.length;
    assert.deepEqual(await drain(await bridge.request(request(messages), { ...route, retry: true })), reply);
    assert.equal(fake.queries.length, inputs);
    if (kept) {
      assert.equal(fake.queries.length, 1);
      assert.equal(fake.queries[0].results.length, 1);
      assert.equal(fake.queries[0].results[0].content[0].text, output);
      if (entry.readBashReceipt && !entry.noReceiptNote) {
        assert.match(fake.queries[0].results[0].content[1].text, /returned command omits the leading cd/);
      } else assert.equal(fake.queries[0].results[0].content.length, 1);
      const follow = await bridge.request(request([...messages, { role: 'assistant', content: 'receipt' }, { role: 'user', content: 'next' }]), route);
      await drain(follow);
      assert.equal(follow.headers.get('X-Qoder-Bridge-Session'), session);
    } else {
      assert.equal(fake.queries.length, 2);
      assert.equal(fake.queries[0].results.length, 0);
      const { sessionStore, resume } = fake.queries[1].options;
      const seed = await sessionStore.load({ sessionId: resume });
      assert.deepEqual(seed.at(-1).message.content.at(-1).input, returned);
    }
    return kept;
  } finally { await bridge.close(); }
}

if (require.main === module && process.argv.includes('--replay')) {
  (async () => {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const entries = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const kept = [];
    for (const [index, entry] of entries.entries()) if (await replay(entry)) kept.push(index + 1);
    console.log('REPLAY ' + JSON.stringify({ total: entries.length, kept, imported: entries.length - kept.length }));
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else if (require.main === module) {
  test('reuse requires a receipt for the full read-only pipeline', async () => {
    const dir = '/e/Proj';
    const command = 'cat marker.txt | tail -n 1';
    const run = (issued, returned, recorded, cwd = dir) => replay({
      issued: { command: 'cd ' + dir + ' && ' + issued }, returned: { command: returned }, output: 'last',
      readBashReceipt: (bridgeSession, toolUseId) => ({ bridgeSession, toolUseId, physicalCwd: cwd, command: recorded }),
    });
    assert.ok(await run(command, command, command));
    assert.equal(await run(command, command, command, '/e/Other'), false);
    assert.equal(await run(command, command, 'cat marker.txt'), false);
    assert.equal(await run(command, command.replace('1', '2'), command), false);
    for (const suffix of ['sort marker.txt | head -n 1', 'printf "%s\\n" "$OLDPWD"', command + ' && pwd']) {
      assert.ok(await run(suffix, suffix, suffix));
      assert.equal(await run(suffix, suffix + ' ', suffix), false);
    }
    assert.equal(await replay({ issued: { command: 'cd ' + dir + ' && ' + command, run_in_background: true },
      returned: { command, run_in_background: true }, output: 'job started',
      readBashReceipt: () => assert.fail('background calls do not establish a completed foreground result'),
    }), false);
  });
  test('only a confirmed same-directory Bash rewrite preserves the pending query', async () => {
    const cwdNotice = '# Environment update\n - Primary working directory: E:\\Proj';
    const dir = '/e/Proj';
    const make = command => ({ cwdNotice, issued: { command: 'cd ' + dir + ' && ' + command }, returned: { command }, output: dir + '\nresult' });
    const match = make('pwd && ls src/*.js | head -2');
    assert.ok(await replay(match));
    assert.ok(await replay({ ...match, readBashReceipt: () => undefined, noReceiptNote: true }));
    assert.equal(await replay({ ...match, readBashReceipt: () => ({ physicalCwd: '/e/Other' }) }), false);
    for (const change of [
      { output: '/e/Elsewhere\nresult' }, { output: '/e/proj\nresult' }, { cwdNotice: undefined }, { nextNotice: cwdNotice + '2' },
      { error: true }, { editPast: true }, { returned: { ...match.returned, timeout: 42 } },
      { issued: { command: match.issued.command.replace(dir, dir + '/../Proj') } },
      { returned: { command: 'pwd && ls' } }, make('ls'), make('pwd | head'), make('pwd && echo "$OLDPWD"'),
    ]) assert.equal(await replay({ ...match, ...change }), false);
  });

  test('a different client tool keeps its name and uses standard continuation', async () => {
    const issued = { command: 'cd /e/Proj && pwd && ls src/*.js | head -2' };
    const request = { issued, tool: 'ops_bash', output: '/e/Proj\nresult', noReceiptNote: true,
      cwdNotice: '# Environment update\n - Primary working directory: E:\\Proj',
      readBashReceipt: () => assert.fail('ops_bash must not use the Bash receipt adapter') };
    assert.ok(await replay({ ...request, returned: issued }));
    assert.equal(await replay({ ...request, returned: { command: 'pwd && ls src/*.js | head -2' } }), false);
  });
}
module.exports = { replay };
