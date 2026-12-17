'use strict';
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');

async function startRefreshableMcp(server, StreamableHTTPServerTransport, onToolsListed) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    await send(message, options);
    if (Array.isArray(message.result?.tools)) onToolsListed(message.result.tools);
  };
  const route = '/mcp/' + randomUUID();
  const listener = createServer((req, res) => {
    if (req.url !== route || req.headers.host !== '127.0.0.1:' + listener.address()?.port || req.headers.origin) {
      res.writeHead(404).end();
      return;
    }
    transport.handleRequest(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  try {
    await server.connect(transport);
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    return {
      config: { type: 'http', url: 'http://127.0.0.1:' + listener.address().port + route },
      close: async () => {
        const closed = new Promise(resolve => listener.close(resolve));
        listener.closeAllConnections();
        await closed;
      },
    };
  } catch (error) {
    if (listener.listening) listener.close();
    throw error;
  }
}

module.exports = { startRefreshableMcp };
