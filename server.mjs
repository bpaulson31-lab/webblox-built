import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server';

const ROOT = process.cwd();
const HOST_ROOT = resolve(ROOT, 'webblox');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ENGINE_VERSION = process.env.ROBLOX_CLIENT_VERSION || 'version-1731910c86384bae';
const ENGINE_BASE = `https://setup.rbxcdn.com/webclient/${ENGINE_VERSION}`;
const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};
const HOST_FILES = new Set(['index.html', 'host.js', 'host.css', 'sw.js']);
const ENGINE_PATH = /^[A-Za-z0-9_@ .()+-]+(?:\/[A-Za-z0-9_@ .()+-]+)*$/;

function isolatedHeaders(extra = {}) {
  return new Headers({
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: isolatedHeaders({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }),
  });
}

function notFound() {
  return new Response('Not found', {
    status: 404,
    headers: isolatedHeaders({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }),
  });
}

function safeChildPath(root, relative) {
  const candidate = resolve(root, relative);
  return candidate.startsWith(`${root}${sep}`) ? candidate : null;
}

async function serveLocalFile(request, path) {
  try {
    const bytes = await readFile(path);
    return new Response(request.method === 'HEAD' ? null : bytes, {
      headers: isolatedHeaders({
        'content-type': MIME[extname(path).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
      }),
    });
  } catch {
    return null;
  }
}

async function serveEngineFile(request, relative) {
  if (!ENGINE_PATH.test(relative) || relative.split('/').some((part) => part === '.' || part === '..')) {
    return notFound();
  }

  // Keep the client version metadata aligned with the engine files being streamed.
  if (relative === 'version.json') {
    return new Response(JSON.stringify({
      clientVersionUpload: ENGINE_VERSION,
      version: '0.750.11.7502045',
      source: ENGINE_BASE,
      // Assets are fetched from the CDN on demand; they are not pre-downloaded locally.
      complete: false,
    }), {
      headers: isolatedHeaders({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }),
    });
  }

  const encodedPath = relative.split('/').map(encodeURIComponent).join('/');
  let upstream;
  try {
    upstream = await fetch(`${ENGINE_BASE}/${encodedPath}`, {
      method: request.method,
      signal: request.signal,
      headers: { 'user-agent': 'Webblox-Wasmer/1.0' },
    });
  } catch (error) {
    console.error('[webblox] CDN fetch failed:', error?.message || error);
    return new Response('Could not retrieve the Roblox client asset from the CDN.', {
      status: 502,
      headers: isolatedHeaders({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }),
    });
  }

  if (!upstream.ok) {
    return new Response(`Roblox CDN returned HTTP ${upstream.status}.`, {
      status: upstream.status,
      headers: isolatedHeaders({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }),
    });
  }

  const headers = isolatedHeaders({
    'content-type': MIME[extname(relative).toLowerCase()] || upstream.headers.get('content-type') || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  const contentLength = upstream.headers.get('content-length');
  if (contentLength) headers.set('content-length', contentLength);
  return new Response(request.method === 'HEAD' ? null : upstream.body, { headers });
}

async function tcpCheck(hostname = 'setup.rbxcdn.com', port = 443) {
  return await new Promise((resolveResult) => {
    const socket = connect({ host: hostname, port });
    const finish = (ok, detail) => {
      socket.destroy();
      resolveResult({ ok, hostname, port, detail });
    };
    socket.setTimeout(5000, () => finish(false, 'Connection timed out'));
    socket.once('connect', () => finish(true, 'TCP connection succeeded'));
    socket.once('error', (error) => finish(false, error.message));
  });
}

async function handleRequest(request, pathname) {
  if (pathname === '/healthz') {
    return json({ ok: true, runtime: `node-${process.versions.node.split('.')[0]}`, engine: ENGINE_VERSION });
  }

  if (pathname === '/diagnostics/tcp') {
    const result = await tcpCheck();
    return json({
      tcpOutboundToRoblox443: result.ok,
      detail: result.detail,
      host: result.hostname,
      port: result.port,
      note: 'This checks outbound TCP connectivity to the Roblox CDN on port 443. It does not prove that Wisp or a game join will work.',
    }, result.ok ? 200 : 502);
  }

  if (pathname === '/diagnostics/browser') {
    const pagePath = resolve(ROOT, 'diagnostics.html');
    const page = await serveLocalFile(request, pagePath);
    return page || new Response('diagnostics.html is missing from the project root.', {
      status: 500,
      headers: isolatedHeaders({ 'content-type': 'text/plain; charset=utf-8' }),
    });
  }

  if (pathname === '/' || pathname === '/blox') {
    return new Response(null, { status: 308, headers: isolatedHeaders({ location: `/blox/${new URL(request.url).search}` }) });
  }

  if (!pathname.startsWith('/blox/')) return notFound();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: isolatedHeaders({ allow: 'GET, HEAD' }) });
  }

  let relative;
  try {
    relative = decodeURIComponent(pathname.slice('/blox/'.length));
  } catch {
    return notFound();
  }
  if (!relative) relative = 'index.html';

  if (relative === 'epoxy.mjs') {
    try {
      const epoxyPath = fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-transport'));
      return (await serveLocalFile(request, epoxyPath)) || notFound();
    } catch (error) {
      console.error('[webblox] Could not resolve epoxy-transport:', error?.message || error);
      return new Response('The epoxy-transport client bundle could not be found.', {
        status: 500,
        headers: isolatedHeaders({ 'content-type': 'text/plain; charset=utf-8' }),
      });
    }
  }

  if (HOST_FILES.has(relative)) {
    return (await serveLocalFile(request, resolve(HOST_ROOT, relative))) || notFound();
  }

  if (!relative.startsWith('engine/')) return notFound();
  return serveEngineFile(request, relative.slice('engine/'.length));
}

// Wisp is restricted to Roblox-owned domains and HTTPS port 443; do not turn this
// deployment into a general-purpose proxy.
wisp.options.hostname_whitelist = [/(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i];
wisp.options.port_whitelist = [443];
logging.set_level(logging.WARN);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) headers.set(name, value.join(', '));
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const request = new Request(url, { method: req.method || 'GET', headers, signal: abort.signal });
    const response = await handleRequest(request, url.pathname);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(res);
    else res.end();
  } catch (error) {
    console.error('[webblox] Request error:', error);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
  }
});

function acceptDiagnosticWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  // Keep the test connection alive briefly so the browser can report `open`.
  const closeTimer = setTimeout(() => socket.destroy(), 1500);
  closeTimer.unref?.();
  socket.once('close', () => clearTimeout(closeTimer));
}

server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    socket.destroy();
    return;
  }

  console.log(`[webblox] WebSocket upgrade request: ${pathname}`);
  if (pathname === '/diagnostics/ws-echo/') {
    acceptDiagnosticWebSocket(req, socket);
    return;
  }
  if (pathname === '/wisp/') {
    try {
      wisp.routeRequest(req, socket, head);
    } catch (error) {
      console.error('[webblox] Wisp upgrade failed:', error?.message || error);
      socket.destroy();
    }
    return;
  }
  socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`[webblox] listening on ${HOST}:${PORT}`);
  console.log('[webblox] player route: /blox/');
  console.log('[webblox] Wisp route: /wisp/ (Roblox domains only)');
  console.log('[webblox] browser diagnostics: /diagnostics/browser');
  console.log('[webblox] WebSocket echo test: /diagnostics/ws-echo/');
});
