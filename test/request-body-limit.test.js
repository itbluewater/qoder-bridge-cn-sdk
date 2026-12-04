'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../clean/app');

// Unknown routes exercise only the HTTP parser. No CLI, model or client tool
// is called; the small custom ceiling also avoids allocating oversized images.
async function withServer(options, run) {
  const server = createApp(options).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await run('http://127.0.0.1:' + server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('HTTP parser accepts image-sized histories and returns useful bounded 413 errors', async () => {
  const post = (url, size) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ padding: 'x'.repeat(size) }), signal: AbortSignal.timeout(5000) });
  await withServer({}, async base => {
    const response = await post(base + '/__parser_test__', 2 * 1024 * 1024);
    assert.equal(response.status, 404); // Parsed successfully; intentionally no endpoint.
    await response.body.cancel();
  });
  await withServer({ maxRequestBytes: 1024 }, async base => {
    for (const path of ['/v1/messages', '/v1/chat/completions']) {
      const response = await post(base + path, 2048);
      assert.equal(response.status, 413);
      const body = await response.json();
      assert.equal(body.error.type, 'request_too_large');
      assert.match(body.error.message, /1024 bytes/);
      if (path === '/v1/messages') assert.equal(body.type, 'error');
      else assert.equal(body.error.code, 'request_too_large');
    }
  });
  for (const maxRequestBytes of [0, -1, NaN]) assert.throws(() => createApp({ maxRequestBytes }), /positive integer/);
});
