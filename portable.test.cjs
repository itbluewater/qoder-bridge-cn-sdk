const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {loadConfig, machineId} = require('./tool.cjs');

test('fresh/copy configurations get private keys and invalid ports are rejected', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-portable-'));
  const file = path.join(root, 'data', 'config.json');
  try {
    const first = loadConfig(root);
    assert.equal(first.port, 18963);
    assert.match(first.apiKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(first.machineId, machineId);
    assert.deepEqual(loadConfig(root), first);
    fs.writeFileSync(file, JSON.stringify({...first, machineId: 'another-computer', port: 19001}));
    const copied = loadConfig(root);
    assert.notEqual(copied.apiKey, first.apiKey);
    assert.equal(copied.port, 19001);
    fs.writeFileSync(file, JSON.stringify({...copied, port: 99999}));
    assert.throws(() => loadConfig(root), /port/);
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, {recursive: true, force: true});
  }
});
