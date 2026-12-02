import http from 'node:http';
import { once } from 'node:events';

export function startPhoenixReceiver(t, options = {}) {
  return new Promise(resolve => {
    const requests = [];
    const exported = new Set();
    const state = { find: options.find ?? true };
    let closed = false;
    const server = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ url: request.url, body });
        if (request.url === '/v1/traces') {
          const payload = JSON.parse(body);
          for (const span of payload.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []) {
            exported.add(span.traceId);
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{}');
          return;
        }
        if (request.url === '/graphql') {
          const query = JSON.parse(body).query;
          const traceID = /trace\(traceId: "([0-9a-f]{32})"\)/.exec(query ?? '')?.[1] ?? null;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ data: { projects: [
            { trace: (state.find && traceID !== null && exported.has(traceID))
              ? { traceId: traceID } : null }] } }));
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    const close = async () => {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    };
    server.listen(0, '127.0.0.1', () => {
      t.after(close);
      resolve({ baseURL: `http://127.0.0.1:${server.address().port}`,
        requests, exported, state, close, port: server.address().port });
    });
  });
}
