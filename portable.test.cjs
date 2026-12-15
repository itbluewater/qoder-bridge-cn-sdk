const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {loadConfig, machineId} = require('./tool.cjs');

test('fresh/copy configurations get private keys and invalid ports are rejected', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-portable-'));
  const file = path.join(root, 'data', 'config.json');
  try {
    const first = loadConfig(root);
    assert.equal(first.port, 18964);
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

test('interactive operations and invalid entries return to the menu until 0', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-menu-'));
  try {
    const tool = path.join(root, 'tool.cjs');
    fs.copyFileSync(path.join(__dirname, 'tool.cjs'), tool);
    const result = spawnSync(process.execPath, [tool], { input: '2\ninvalid\n5\n0\n', encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal((result.stdout.match(/请选择: /g) || []).length, 4);
    assert.match(result.stdout, /请求地址: http:\/\/127\.0\.0\.1:18964/);
    assert.match(result.stdout, /此文件夹的代理没有运行/);
    assert.match(result.stderr, /请输入 0 到 5/);
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
