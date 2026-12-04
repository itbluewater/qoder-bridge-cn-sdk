'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const { getCliBackend, getCliEnvironment, listCliModels } = require('../clean/qodercn-cli');

test('model discovery stays on CN, isolates session metadata, parses output and handles failures', async t => {
  const names = ['CLI_COMMAND', 'CLI_BACKEND', 'QODER_SESSION_ID', 'QODERCN_PERSONAL_ACCESS_TOKEN'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.CLI_COMMAND = 'C:/test runtime/qoderclicn.exe';
  process.env.CLI_BACKEND = 'global'; // An old setting cannot enable the removed backend.
  process.env.QODER_SESSION_ID = 'unrelated-client-session';
  process.env.QODERCN_PERSONAL_ACCESS_TOKEN = 'local-test-token';
  let mode = 'success';
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, process.env.CLI_COMMAND);
    assert.deepEqual(args, ['--list-models']);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.QODER_SESSION_ID, undefined);
    assert.equal(options.env.QODERCN_PERSONAL_ACCESS_TOKEN, 'local-test-token');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.emit('close', 1); return true; };
    queueMicrotask(() => {
      if (mode === 'timeout') return;
      if (mode === 'spawn-error') return child.emit('error', new Error('test executable unavailable'));
      if (mode === 'failure') child.stderr.emit('data', Buffer.from('test: not logged in'));
      else child.stdout.emit('data', Buffer.from('\u001b[32mMODEL\u001b[0m\nAuto\nDeepSeek Flash (deepseek-flash)\n'));
      child.emit('exit', mode === 'failure' ? 1 : 0);
      child.emit('close', mode === 'failure' ? 1 : 0);
    });
    return child;
  });
  try {
    assert.equal(getCliBackend().name, 'cn');
    assert.equal(getCliEnvironment().QODER_SESSION_ID, undefined);
    assert.equal(process.env.QODER_SESSION_ID, 'unrelated-client-session');
    assert.deepEqual((await listCliModels()).map(model => model.id), ['auto', 'deepseek-flash']);
    mode = 'failure';
    await assert.rejects(listCliModels(), error => error.status === 502 && error.code === 'model_list_failed');
    mode = 'spawn-error';
    await assert.rejects(listCliModels(), error => error.code === 'cli_spawn_failed');
    mode = 'timeout';
    await assert.rejects(listCliModels({ timeoutMs: 5 }), error => error.status === 504);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
