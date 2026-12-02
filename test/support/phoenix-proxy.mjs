import http from 'node:http';
import { once } from 'node:events';

const LOOPBACK_HTTP_URL = /^http:\/\/127\.0\.0\.1(?::(\d+))?$/;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const filterForwardHeaders = rawHeaders => {
  const connectionTokens = new Set(
    String(rawHeaders.connection ?? '')
      .split(',')
      .map(token => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const filtered = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    filtered[lower] = value;
  }
  return filtered;
};

export function startPhoenixForwardProxy(t, targetURL, options = {}) {
  const match = LOOPBACK_HTTP_URL.exec(targetURL);
  if (!match) throw new Error('phoenix forward target must be http://127.0.0.1[:port]');
  const targetPort = match[1] !== undefined ? Number(match[1]) : 80;
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error('phoenix forward target port must be between 1 and 65535');
  }
  const state = {
    silent: options.silent ?? false,
    requests: [],
  };
  let closed = false;
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('error', () => {});
    request.on('end', () => {
      const raw = Buffer.concat(chunks);
      const headers = {
        ...filterForwardHeaders(request.headers),
        host: `127.0.0.1:${targetPort}`,
        'content-length': String(raw.byteLength),
      };
      const entry = { url: request.url, method: request.method,
        contentType: request.headers['content-type'] ?? '', raw, status: null };
      state.requests.push(entry);
      const forward = http.request({ host: '127.0.0.1', port: targetPort, path: request.url,
        method: request.method, headers }, upstream => {
        entry.status = upstream.statusCode ?? 0;
        if (state.silent && request.method === 'POST' && request.url === '/v1/traces') {
          upstream.resume();
          response.destroy();
          return;
        }
        const forwardedHeaders = filterForwardHeaders(upstream.headers);
        response.writeHead(upstream.statusCode ?? 502, forwardedHeaders);
        upstream.on('data', chunk => response.write(chunk));
        upstream.on('end', () => response.end());
        upstream.on('error', () => response.destroy());
      });
      forward.on('error', () => {
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'text/plain' });
          response.end('phoenix forward proxy target failed');
        } else response.destroy();
      });
      forward.end(raw);
    });
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(close);
      resolve({
        baseURL: `http://127.0.0.1:${server.address().port}`,
        port: server.address().port,
        targetPort,
        state,
        close,
        deliveries: () => state.requests.filter(request =>
          request.method === 'POST' && request.url === '/v1/traces'),
      });
    });
  });
}
