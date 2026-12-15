import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import net from 'node:net';
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server';

// Wasmer single-app adapter for x8rr/webblox-built.
// Keep this server restricted to Roblox hosts: Wisp is a network relay.
const ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(ROOT, 'webblox');
const PREFIX = '/blox/';
const HOST_FILES = new Set(['index.html', 'host.js', 'host.css', 'sw.js']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
};
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

wisp.options.hostname_whitelist = [/(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i];
wisp.options.port_whitelist = [443];
logging.set_level(logging.WARN);

// Resolve the Roblox WebClientApp CDN version once per instance. The large
// engine files are streamed from Roblox's CDN instead of being bundled into
// the Wasmer upload (the upstream project documents roughly 255 MB of assets).
const VERSION_ENDPOINT = 'https://clientsettings.roblox.com/v2/client-version/WebClientApp';
const versionResponse = await fetch(VERSION_ENDPOINT);
if (!versionResponse.ok) {
  throw new Error(`Could not get Roblox WebClientApp version: HTTP ${versionResponse.status}`);
}
const versionInfo = await versionResponse.json();
const upload = versionInfo?.clientVersionUpload;
if (typeof upload !== 'string' || !/^version-[0-9a-f]{16}$/i.test(upload)) {
  throw new Error('Roblox returned an unexpected WebClientApp version response');
}
const ENGINE_SOURCE = `https://setup.rbxcdn.com/webclient/${upload}-RobloxWebClient`;
console.log(`[webblox] using Roblox WebClientApp ${upload}`);

function response(status, body, headers = {}) {
  return new Response(body, {
    status,
    headers: { ...ISOLATION_HEADERS, ...headers },
  });
}

async function serveLocalFile(path, req) {
  try {
    const data = await readFile(path);
    const headers = {
      'Content-Type': MIME[extname(path).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    };
    return response(200, req.method === 'HEAD' ? null : data, headers);
  } catch {
    return response(404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
}

async function handleBlox(req, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return response(405, 'Method not allowed', {
      Allow: 'GET, HEAD',
      'Content-Type': 'text/plain; charset=utf-8',
    });
  }

  let relative;
  try {
    relative = decodeURIComponent(pathname.slice(PREFIX.length));
  } catch {
    return response(400, 'Bad path');
  }
  if (relative === '') relative = 'index.html';
  if (relative.includes('\\') || relative.split('/').some((part) => part === '.' || part === '..')) {
    return response(400, 'Bad path');
  }

  if (relative === 'epoxy.mjs') {
    const epoxyPath = fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-transport'));
    return serveLocalFile(epoxyPath, req);
  }
  if (HOST_FILES.has(relative)) {
    return serveLocalFile(resolve(WEB_ROOT, relative), req);
  }
  if (relative === 'engine/version.json') {
    return response(200, JSON.stringify({
      clientVersionUpload: upload,
      version: versionInfo.version ?? null,
      source: ENGINE_SOURCE,
      complete: false,
    }), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  }

  // The original project normally downloads all engine files into
  // vendor/webblox/engine. This adapter fetches those version-pinned files
  // from Roblox's official CDN as needed, keeping the Wasmer package small.
  if (relative.startsWith('engine/')) {
    const enginePath = relative.slice('engine/'.length);
    if (!/^[A-Za-z0-9_@ .()+-]+(?:\/[A-Za-z0-9_@ .()+-]+)*$/.test(enginePath)) {
      return response(400, 'Bad engine path');
    }
    const encodedPath = enginePath.split('/').map(encodeURIComponent).join('/');
    let upstream;
    try {
      upstream = await fetch(`${ENGINE_SOURCE}/${encodedPath}`, {
        method: req.method,
        signal: req.signal,
      });
    } catch (error) {
      return response(502, `Roblox CDN request failed: ${error.message}`, {
        'Content-Type': 'text/plain; charset=utf-8',
      });
    }
    if (!upstream.ok) return response(upstream.status, 'Engine asset unavailable');
    const headers = {
      'Content-Type': MIME[extname(enginePath).toLowerCase()] || upstream.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': 'public, max-age=86400',
    };
    const length = upstream.headers.get('content-length');
    if (length) headers['Content-Length'] = length;
    return response(upstream.status, req.method === 'HEAD' ? null : upstream.body, headers);
  }
  return response(404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
}

function testRobloxTcp(timeoutMs = 5000) {
  return new Promise((resolveResult) => {
    let socket;
    let timer;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      socket?.destroy();
      resolveResult(result);
    };
    try {
      socket = net.createConnection({ host: 'www.roblox.com', port: 443 });
      timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
      socket.once('connect', () => finish({ ok: true }));
      socket.once('error', (error) => finish({ ok: false, error: error.code || error.message }));
    } catch (error) {
      finish({ ok: false, error: error?.code || error?.message || 'socket creation failed' });
    }
  });
}

const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let result;
  try {
    if (url.pathname === '/') {
      result = response(302, null, { Location: PREFIX });
    } else if (url.pathname === '/healthz') {
      result = response(200, JSON.stringify({ ok: true, runtime: 'node-24', engine: upload }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    } else if (url.pathname === '/diagnostics/tcp') {
      const tcp = await testRobloxTcp();
      result = response(200, JSON.stringify({
        tcpOutboundToRoblox443: tcp.ok,
        detail: tcp.ok ? 'TCP connection succeeded' : tcp.error,
        note: 'This checks the outbound TCP capability required by Wisp. It does not prove a full game join.',
      }), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    } else if (url.pathname.startsWith(PREFIX)) {
      result = await handleBlox(req, url.pathname);
    } else {
      result = response(404, 'Not found');
    }
  } catch (error) {
    console.error('[webblox] request error:', error);
    result = response(500, 'Internal server error');
  }
  res.writeHead(result.status, Object.fromEntries(result.headers));
  if (result.body) Readable.fromWeb(result.body).pipe(res);
  else res.end();
});

server.on('upgrade', (req, socket, head) => {
  if (req.url?.startsWith('/wisp/')) {
    wisp.routeRequest(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[webblox] listening on ${HOST}:${PORT}`);
  console.log(`[webblox] player route: /blox/`);
  console.log(`[webblox] Wisp route: /wisp/`);
});
