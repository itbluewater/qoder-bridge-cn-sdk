'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const credits = require('../clean/arc-credits');
const { SessionBridge } = require('../clean/qodercn-sdk-bridge');
const { frames } = require('../clean/api-codec');
const { fakeRuntime } = require('../test-support/fake-runtime.cjs');

test('credit receipts retain cumulative counters and validate client session IDs', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-credits-'));
  try {
    const native = randomUUID();
    const client = 'desktop-test';
    credits.recordUsage(native, client, { uuid: 'r1', total_credits: 2 }, 'model', directory);
    credits.recordUsage(native, client, { uuid: 'r2', total_credits: 3 }, 'model', directory);
    credits.recordUsage(native, client, { uuid: 'r2', total_credits: 3 }, 'model', directory);
    const file = path.join(directory, client, native + '.json');
    let receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(receipt.totalCredits, 3);
    assert.equal(receipt.receiptCount, 2);
    credits.recordUsage(native, client, { uuid: 'r3', total_credits: 1 }, 'model', directory);
    receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(receipt.totalCredits, 3);
    assert.equal(receipt.partial, true);
    credits.recordUsage(native, '../escape', { uuid: 'r4', total_credits: 4 }, 'model', directory);
    assert.deepEqual(fs.readdirSync(directory), [client]);
    assert.equal(credits.sessionOf({ get: () => client }), client);
    assert.equal(credits.sessionOf({ get: () => '../escape' }), undefined);
    const marker = { id: randomUUID(), mode: 'shared' };
    assert.deepEqual(credits.markerOf([{ content: `ARC_CREDIT_COMPARISON=${marker.id}:${marker.mode}` }]), marker);
    credits.record(native, marker, { uuid: 'r1', total_credits: 2 }, 'model', directory);
    credits.record(native, marker, { uuid: 'r2', total_credits: 3 }, 'model', directory);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, `${marker.id}.shared.${native}.json`), 'utf8')).totalCredits, 3);
  } finally {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('concurrent initialization keeps credit scope stable and records each completed turn once', async () => {
  const fake = fakeRuntime();
  const bridge = new SessionBridge({ load: async () => fake.runtime });
  const comparison = randomUUID();
  const body = { model: 'deepseek-flash', input: [{ role: 'user', content: `ARC_CREDIT_COMPARISON=${comparison}:baseline` }] };
  const route = { scope: 'test', hint: 'shared-id', usageSessionId: 'desktop-test' };
  const originalRecord = credits.record;
  const originalUsage = credits.recordUsage;
  const receipts = [];
  credits.record = () => {};
  credits.recordUsage = (...args) => receipts.push(args);
  const drain = async response => {
    for await (const _event of frames(response)) { /* Complete the suspended turn. */ }
    return response.headers.get('X-Qoder-Bridge-Session');
  };
  try {
    const [first, retry] = await Promise.all([
      bridge.request(body, route).then(drain),
      bridge.request(body, route).then(drain),
    ]);
    assert.equal(first, retry);
    assert.equal(fake.queries.length, 1);
    assert.equal(bridge.sessions.get(first).scope, `test:dsh:desktop-test:arc:${comparison}:baseline`);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0][0], first);
    assert.equal(receipts[0][1], 'desktop-test');
  } finally {
    await bridge.close();
    credits.record = originalRecord;
    credits.recordUsage = originalUsage;
  }
});
