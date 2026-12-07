import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_BODY_BYTES,
  RawSidecarServer,
  isLocalOrAllowedHost,
  parseHostHeader,
  tokenMatches,
} from '../lib/sidecar_http.mjs';
import { handleToolCall } from '../mcp/task_mcp.mjs';
import { createTaskUiServer } from '../sidecars/task_ui/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function sendHttpRequest({
  port,
  method = 'GET',
  path = '/',
  headers = {},
  body = null,
}) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON responses (HTML/CSS/JS/plain text)
          }
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function sendRawHttp(port, rawPayload) {
  return new Promise((resolvePromise, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port }, () => {
      socket.write(rawPayload);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      const [headPart, ...rest] = raw.split('\r\n\r\n');
      const statusLine = headPart.split('\r\n')[0] || '';
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;
      resolvePromise({ status, head: headPart, body: rest.join('\r\n\r\n') });
    });
    socket.on('error', reject);
  });
}

test('parseHostHeader and isLocalOrAllowedHost validate syntax, ports, loopback, and suffixes', () => {
  assert.deepEqual(parseHostHeader('127.0.0.1:8080'), {
    hostname: '127.0.0.1',
    port: 8080,
  });
  assert.deepEqual(parseHostHeader('LOCALHOST'), {
    hostname: 'localhost',
    port: null,
  });
  assert.deepEqual(parseHostHeader('[::1]:9000'), {
    hostname: '[::1]',
    port: 9000,
  });
  assert.deepEqual(parseHostHeader('task-progress-54321'), {
    hostname: 'task-progress-54321',
    port: null,
  });

  // Invalid host headers
  for (const invalid of [
    '',
    null,
    undefined,
    'bad host',
    '127.0.0.1:99999',
    '127.0.0.1:0',
    '127.0.0.1:abc',
    'evil.example:80:80',
    'user@evil.example',
    'evil.example/path',
    '127.0.0.1, evil.example',
    '[::1',
    '[]',
    '[:]',
    '[::1]:00000080',
  ]) {
    assert.equal(parseHostHeader(invalid), null, `expected null for ${invalid}`);
  }

  assert.equal(isLocalOrAllowedHost('127.0.0.1:1234'), true);
  assert.equal(isLocalOrAllowedHost('localhost:3000'), true);
  assert.equal(isLocalOrAllowedHost('[::1]:8080'), true);
  assert.equal(isLocalOrAllowedHost('task-progress-54321'), true);
  assert.equal(isLocalOrAllowedHost('evil.example:12345'), false);

  assert.equal(
    isLocalOrAllowedHost('ui.example.internal:443', ['.example.internal']),
    true
  );
  assert.equal(
    isLocalOrAllowedHost('example.internal:443', ['.example.internal']),
    false
  );
  assert.equal(
    isLocalOrAllowedHost('evil.example:443', ['.example.internal']),
    false
  );
  assert.equal(
    isLocalOrAllowedHost('example.internal:443', ['example.internal']),
    true
  );
  assert.equal(
    isLocalOrAllowedHost('sub.example.internal:443', ['example.internal']),
    true
  );
  assert.equal(
    isLocalOrAllowedHost('evilexample.internal:443', ['example.internal']),
    false
  );
});

test('tokenMatches performs constant-time comparison and rejects empty or non-string inputs', () => {
  assert.equal(tokenMatches('alpha-secret', 'alpha-secret'), true);
  assert.equal(tokenMatches('alpha-secret', 'alpha-secrex'), false);
  assert.equal(tokenMatches('short', 'much-longer-secret'), false);
  assert.equal(tokenMatches('', ''), false);
  assert.equal(tokenMatches('', 'expected'), false);
  assert.equal(tokenMatches('provided', ''), false);
  assert.equal(tokenMatches(null, 'expected'), false);
  assert.equal(tokenMatches(undefined, 'expected'), false);
  assert.equal(tokenMatches(12345, '12345'), false);
  assert.equal(tokenMatches(['alpha-secret'], 'alpha-secret'), false);
});

test('static UI routes work on loopback without token and do not leak secret token', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-http-static-'));
  const token = 'super-secret-ui-token-12345';
  const { app } = createTaskUiServer({
    port: 0,
    token,
    failClosed: true,
    pluginDataDir,
  });

  try {
    await app.run();
    for (const route of ['/', '/fullscreen', '/styles.css', '/icons.js', '/app.js']) {
      const res = await sendHttpRequest({ port: app.port, path: route });
      assert.equal(res.status, 200, `expected 200 for ${route}`);
      assert.equal(
        res.text.includes(token),
        false,
        `response for ${route} must not leak token`
      );
    }
  } finally {
    await app.close();
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('GET /api/* enforces token authentication via X-Sidecar-Token or ?token= query', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-http-api-'));
  const convId = 'conv-http-auth-1';
  const token = 'api-auth-token-98765';

  try {
    await handleToolCall(
      {
        name: 'task_register',
        arguments: {
          id: 't-auth-1',
          title: 'Protected Task',
          status: 'in_progress',
        },
        _meta: { 'antigravity.google/conversation_id': convId },
      },
      { pluginDataDir }
    );

    const { app } = createTaskUiServer({
      port: 0,
      token,
      failClosed: true,
      pluginDataDir,
    });
    await app.run();

    try {
      const stateNoToken = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}`,
      });
      assert.equal(stateNoToken.status, 401);
      assert.equal(stateNoToken.json?.error, 'unauthorized');

      const exportNoToken = await sendHttpRequest({
        port: app.port,
        path: `/api/export-tree?conversationId=${encodeURIComponent(convId)}`,
      });
      assert.equal(exportNoToken.status, 401);
      assert.equal(exportNoToken.json?.error, 'unauthorized');

      const wrongToken = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}`,
        headers: { 'X-Sidecar-Token': 'wrong' },
      });
      assert.equal(wrongToken.status, 401);

      // Header token takes precedence over query token (no fallback when header present)
      const badHeaderGoodQuery = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}&token=${encodeURIComponent(token)}`,
        headers: { 'X-Sidecar-Token': 'wrong-header-token' },
      });
      assert.equal(badHeaderGoodQuery.status, 401);

      const emptyHeaderGoodQuery = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}&token=${encodeURIComponent(token)}`,
        headers: { 'X-Sidecar-Token': '' },
      });
      assert.equal(emptyHeaderGoodQuery.status, 401);

      const dupHeaderGoodQuery = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}&token=${encodeURIComponent(token)}`,
        headers: { 'X-Sidecar-Token': [token, 'extra-token'] },
      });
      assert.equal(dupHeaderGoodQuery.status, 401);

      const headNoToken = await sendHttpRequest({
        port: app.port,
        method: 'HEAD',
        path: `/api/state?conversationId=${encodeURIComponent(convId)}`,
      });
      assert.equal(headNoToken.status, 401);

      const headerState = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}`,
        headers: { 'X-Sidecar-Token': token },
      });
      assert.equal(headerState.status, 200);
      assert.equal(headerState.json?.tasks?.length, 1);
      assert.equal(headerState.json?.tasks?.[0]?.id, 't-auth-1');
      assert.equal(headerState.json?.tasks?.[0]?.title, 'Protected Task');

      const headerExport = await sendHttpRequest({
        port: app.port,
        path: `/api/export-tree?conversationId=${encodeURIComponent(convId)}`,
        headers: { 'X-Sidecar-Token': token },
      });
      assert.equal(headerExport.status, 200);
      assert.equal(headerExport.json?.ok, true);
      assert.match(headerExport.json?.markdown || '', /Protected Task/);

      const queryState = await sendHttpRequest({
        port: app.port,
        path: `/api/state?conversationId=${encodeURIComponent(convId)}&token=${encodeURIComponent(token)}`,
      });
      assert.equal(queryState.status, 200);
      assert.equal(queryState.json?.tasks?.[0]?.id, 't-auth-1');
    } finally {
      await app.close();
    }
  } finally {
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('Host header validation blocks DNS rebinding while permitting local, plugin, and authenticated proxy hosts', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-http-host-'));
  const token = 'host-guard-token-456';
  const { app } = createTaskUiServer({
    port: 0,
    token,
    failClosed: true,
    pluginDataDir,
  });

  try {
    await app.run();

    // Missing Host header over HTTP/1.0 reaches handler -> 403 forbidden_host
    // (HTTP/1.1 without Host is rejected earlier by Node's HTTP parser with 400)
    const missingHostHttp10 = await sendRawHttp(
      app.port,
      'GET / HTTP/1.0\r\nConnection: close\r\n\r\n'
    );
    assert.equal(missingHostHttp10.status, 403);
    assert.match(missingHostHttp10.body, /forbidden_host/);

    const missingHostHttp11 = await sendRawHttp(
      app.port,
      'GET / HTTP/1.1\r\nConnection: close\r\n\r\n'
    );
    assert.equal(missingHostHttp11.status, 400);

    // Malformed Host headers -> 403
    for (const badHost of ['bad host', '127.0.0.1:99999']) {
      const res = await sendHttpRequest({
        port: app.port,
        path: '/',
        headers: { Host: badHost },
      });
      assert.equal(res.status, 403, `expected 403 for Host: ${badHost}`);
      assert.equal(res.json?.error, 'forbidden_host');
    }

    // DNS rebinding attempt without token -> 403 on both / and /api/state
    const evilRoot = await sendHttpRequest({
      port: app.port,
      path: '/',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(evilRoot.status, 403);
    assert.equal(evilRoot.json?.error, 'forbidden_host');

    const evilApi = await sendHttpRequest({
      port: app.port,
      path: '/api/state',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(evilApi.status, 403);

    // DNS rebinding with wrong token -> 403
    const evilWrongToken = await sendHttpRequest({
      port: app.port,
      path: '/api/state',
      headers: {
        Host: 'evil.example:12345',
        'X-Sidecar-Token': 'wrong-token',
      },
    });
    assert.equal(evilWrongToken.status, 403);

    // Non-local Host must NOT accept ?token= query without X-Sidecar-Token header
    const evilQueryOnly = await sendHttpRequest({
      port: app.port,
      path: `/api/state?token=${encodeURIComponent(token)}`,
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(evilQueryOnly.status, 403);

    // Simulated remote proxy gateway injecting X-Sidecar-Token -> 200 on all routes
    for (const route of ['/', '/app.js', '/api/state']) {
      const proxyRes = await sendHttpRequest({
        port: app.port,
        path: route,
        headers: {
          Host: 'pen-123.proxy.example:443',
          'X-Sidecar-Token': token,
        },
      });
      assert.equal(proxyRes.status, 200, `expected 200 for proxy ${route}`);
    }

    // Electron plugin authority host -> static page 200, API requires token (401 without, 200 with)
    const pluginPage = await sendHttpRequest({
      port: app.port,
      path: '/',
      headers: { Host: 'task-progress-54321' },
    });
    assert.equal(pluginPage.status, 200);

    const pluginApiNoToken = await sendHttpRequest({
      port: app.port,
      path: '/api/state',
      headers: { Host: 'task-progress-54321' },
    });
    assert.equal(pluginApiNoToken.status, 401);

    const pluginApiWithToken = await sendHttpRequest({
      port: app.port,
      path: '/api/state',
      headers: {
        Host: 'task-progress-54321',
        'X-Sidecar-Token': token,
      },
    });
    assert.equal(pluginApiWithToken.status, 200);

    // IPv6 loopback host
    const ipv6Page = await sendHttpRequest({
      port: app.port,
      path: '/',
      headers: { Host: '[::1]:8080' },
    });
    assert.equal(ipv6Page.status, 200);
  } finally {
    await app.close();
    rmSync(pluginDataDir, { recursive: true, force: true });
  }
});

test('failClosed: true with empty token rejects protected routes and non-local hosts', async () => {
  const pluginDataDir = mkdtempSync(join(tmpdir(), 'task-progress-http-failclosed-'));
  const { app } = createTaskUiServer({
    port: 0,
    token: '',
    failClosed: true,
    pluginDataDir,
  });

  try {
    await app.run();

    const staticRes = await sendHttpRequest({ port: app.port, path: '/' });
    assert.equal(staticRes.status, 200);

    const apiRes = await sendHttpRequest({
      port: app.port,
      path: '/api/state',
    });
    assert.equal(apiRes.status, 401);
    assert.equal(apiRes.json?.error, 'unauthorized');

    const nonLocalRes = await sendHttpRequest({
      port: app.port,
      path: '/',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(nonLocalRes.status, 403);
    assert.equal(nonLocalRes.json?.error, 'forbidden_host');
  } finally {
    await app.close();
    rmSync(pluginDataDir, { recursive: true, force: true });
  }

  // failClosed: false with empty token must still reject non-local Host with 403
  const standaloneServer = new RawSidecarServer({
    port: 0,
    token: '',
    failClosed: false,
  });
  standaloneServer.page('/', () => 'ok');
  try {
    await standaloneServer.run();
    const evilStandalone = await sendHttpRequest({
      port: standaloneServer.port,
      path: '/',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(evilStandalone.status, 403);
    assert.equal(evilStandalone.json?.error, 'forbidden_host');
  } finally {
    await standaloneServer.close();
  }
});

test('RawSidecarServer enforces maxBodyBytes (413), JSON syntax (400), method (405), and array token headers', async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 2 * 1024 * 1024);

  const server = new RawSidecarServer({
    port: 0,
    token: 'echo-token',
    failClosed: true,
    maxBodyBytes: 64,
  });
  server.api('/api/echo', (data) => ({ echoed: data }), 'POST');
  server.api('/api/state', () => ({ ok: true }), 'GET');

  try {
    await server.run();

    // Valid small POST
    const okRes = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: JSON.stringify({ msg: 'hi' }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json, { echoed: { msg: 'hi' } });

    // Oversized body with Content-Length > 64 -> 413
    const tooLargeCl = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: JSON.stringify({ pad: 'a'.repeat(100) }),
    });
    assert.equal(tooLargeCl.status, 413);
    assert.equal(tooLargeCl.json?.code, 'payload_too_large');

    // Oversized chunked body (no Content-Length) with multi-byte UTF-8 (< 64 chars, > 64 bytes) -> 413
    const multiByteBody = JSON.stringify({ s: '🚀'.repeat(20) }); // 20 emojis = 80 UTF-8 bytes
    assert.equal(multiByteBody.length < 64, true);
    assert.equal(Buffer.byteLength(multiByteBody, 'utf-8') > 64, true);
    const tooLargeChunked = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
        'X-Sidecar-Token': 'echo-token',
      },
      body: multiByteBody,
    });
    assert.equal(tooLargeChunked.status, 413);

    // Malformed JSON -> 400
    const badJson = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: '{bad',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json?.code, 'invalid_json');

    // Non-object JSON -> 400
    const arrayJson = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: '[1, 2, 3]',
    });
    assert.equal(arrayJson.status, 400);

    // Method not allowed (with valid token) -> 405; without token -> 401
    const deleteNoAuth = await sendHttpRequest({
      port: server.port,
      method: 'DELETE',
      path: '/api/state',
    });
    assert.equal(deleteNoAuth.status, 401);

    const deleteWithAuth = await sendHttpRequest({
      port: server.port,
      method: 'DELETE',
      path: '/api/state',
      headers: { 'X-Sidecar-Token': 'echo-token' },
    });
    assert.equal(deleteWithAuth.status, 405);

    // Array / duplicate X-Sidecar-Token headers must not crash and must fail safely
    const dupHeaderRes = await sendHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/api/state',
      headers: { 'X-Sidecar-Token': ['echo-token', 'other-token'] },
    });
    assert.equal(dupHeaderRes.status, 401);

    // Scheme-relative URL must be rejected with 400
    const schemeRelRes = await sendHttpRequest({
      port: server.port,
      method: 'GET',
      path: '//evil.example/api/state',
      headers: { 'X-Sidecar-Token': 'echo-token' },
    });
    assert.equal(schemeRelRes.status, 400);
    assert.equal(schemeRelRes.json?.code, 'bad_request');

    // Prototype pollution guards on both query params and JSON body (within 64-byte cap)
    const protoRes = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo?constructor=x&__proto__=y&prototype=z&safeQuery=yes',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: '{"__proto__":{"polluted":true},"constructor":"x","ok":1}',
    });
    assert.equal(protoRes.status, 200);
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.hasOwn(protoRes.json.echoed, '__proto__'), false);
    assert.equal(Object.hasOwn(protoRes.json.echoed, 'constructor'), false);
    assert.equal(Object.hasOwn(protoRes.json.echoed, 'prototype'), false);
    assert.deepEqual(protoRes.json.echoed, { safeQuery: 'yes', ok: 1 });

    const protoKeyRes = await sendHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/api/echo',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'echo-token',
      },
      body: '{"prototype":"y","ok":2}',
    });
    assert.equal(protoKeyRes.status, 200);
    assert.equal(Object.hasOwn(protoKeyRes.json.echoed, 'prototype'), false);
    assert.deepEqual(protoKeyRes.json.echoed, { ok: 2 });
  } finally {
    await server.close();
  }
});

test('symlinked plugin root entrypoint starts cleanly and enforces HTTP security', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'task-progress-symlink-'));
  const pluginDataDir = join(workDir, 'plugin-data');
  const symlinkRoot = join(workDir, 'linked-plugin');
  symlinkSync(REPO_ROOT, symlinkRoot, 'dir');

  const entrypoint = join(symlinkRoot, 'sidecars', 'task_ui', 'main.mjs');
  const token = 'symlink-entry-token-777';

  const child = spawn(process.execPath, [entrypoint], {
    env: {
      ...process.env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      PLUGIN_DATA: pluginDataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const boundPort = await new Promise((resolvePromise, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for sidecar startup. stdout=${stdoutBuf} stderr=${stderrBuf}`
          )
        );
      }, 10000);

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf-8');
        const match = /listening on 127\.0\.0\.1:(\d+)/.exec(stdoutBuf);
        if (match) {
          clearTimeout(timer);
          resolvePromise(Number.parseInt(match[1], 10));
        }
      });
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf-8');
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Sidecar exited early with code ${code}. stdout=${stdoutBuf} stderr=${stderrBuf}`
          )
        );
      });
    });

    const unauthState = await sendHttpRequest({
      port: boundPort,
      path: '/api/state',
    });
    assert.equal(unauthState.status, 401);

    const authState = await sendHttpRequest({
      port: boundPort,
      path: '/api/state',
      headers: { 'X-Sidecar-Token': token },
    });
    assert.equal(authState.status, 200);

    const evilHost = await sendHttpRequest({
      port: boundPort,
      path: '/',
      headers: { Host: 'evil.example:12345' },
    });
    assert.equal(evilHost.status, 403);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolvePromise) => {
      const exitTimer = setTimeout(resolvePromise, 2000);
      exitTimer.unref?.();
      child.once('exit', () => {
        clearTimeout(exitTimer);
        resolvePromise();
      });
    });
    rmSync(workDir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

if (failed > 0) {
  process.exit(1);
}
console.log(`All ${tests.length} tests passed.`);
