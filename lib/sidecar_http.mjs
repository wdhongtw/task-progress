/**
 * @fileoverview Minimal zero-dependency HTTP server helper for UI sidecars
 * using Node.js standard library (`node:http`) and the raw Sidecar HTTP contract.
 *
 * Contract:
 * - Binds to `127.0.0.1` on `ANTIGRAVITY_SIDECAR_WEB_PORT` (or `options.port`).
 * - Validates `Host` headers to prevent DNS rebinding while allowing loopback,
 *   plugin authority hosts, optional suffixes, and authenticated proxy requests
 *   carrying a valid `X-Sidecar-Token` header.
 * - Enforces `ANTIGRAVITY_SIDECAR_UI_TOKEN` (via `X-Sidecar-Token` header or
 *   `?token=` query param) on `/api/*` and non-GET/HEAD routes with fail-closed
 *   constant-time comparison when hosted.
 * - Enforces bounded request body buffering (`413`) and clean `400` error
 *   responses for invalid URLs or malformed JSON payloads.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIPv6 } from 'node:net';

const BIND_HOST = '127.0.0.1';
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

const HOSTNAME_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const ELECTRON_PLUGIN_HOST_RE = /^[a-z0-9][a-z0-9-]*-\d{1,5}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parses and validates an HTTP `Host` header value (`hostname[:port]` or `[ipv6][:port]`).
 * Returns `{ hostname, port }` on success or `null` if missing/malformed.
 */
export function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader || /\s/.test(hostHeader)) {
    return null;
  }

  let hostname = '';
  let port = null;

  if (hostHeader.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(hostHeader);
    if (!match) return null;
    const inner = match[1];
    if (!isIPv6(inner)) {
      return null;
    }
    hostname = `[${inner.toLowerCase()}]`;
    if (match[2] !== undefined) {
      port = Number.parseInt(match[2], 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
      }
    }
    return { hostname, port };
  }

  if (hostHeader.includes('[') || hostHeader.includes(']')) {
    return null;
  }

  const colonIdx = hostHeader.indexOf(':');
  let rawHost = hostHeader;
  if (colonIdx !== -1) {
    if (hostHeader.indexOf(':', colonIdx + 1) !== -1) {
      return null;
    }
    rawHost = hostHeader.slice(0, colonIdx);
    const portStr = hostHeader.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) {
      return null;
    }
    port = Number.parseInt(portStr, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }

  if (!rawHost || rawHost.length > 253) {
    return null;
  }

  const labels = rawHost.split('.');
  if (labels.some((label) => !HOSTNAME_LABEL_RE.test(label))) {
    return null;
  }

  return { hostname: rawHost.toLowerCase(), port };
}

/**
 * Returns true if `hostHeader` is a valid loopback address, plugin authority host,
 * or matches one of the optional `allowedHostSuffixes`.
 */
export function isLocalOrAllowedHost(hostHeader, allowedHostSuffixes = []) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;

  const { hostname } = parsed;
  if (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '[::1]'
  ) {
    return true;
  }

  if (ELECTRON_PLUGIN_HOST_RE.test(hostname)) {
    return true;
  }

  if (Array.isArray(allowedHostSuffixes)) {
    for (const rawSuffix of allowedHostSuffixes) {
      const suffix = String(rawSuffix || '').trim().toLowerCase();
      if (!suffix) continue;
      if (suffix.startsWith('.')) {
        if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
          return true;
        }
      } else if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Constant-time token comparison using SHA-256 digests and `timingSafeEqual`.
 * Non-strings and empty strings always return `false`.
 */
export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function extractHeaderToken(req) {
  const raw = req?.headers?.['x-sidecar-token'];
  if (typeof raw === 'string') {
    return raw.trim();
  }
  if (Array.isArray(raw)) {
    if (raw.length === 1 && typeof raw[0] === 'string') {
      return raw[0].trim();
    }
    return '';
  }
  return '';
}

export class HttpResponse {
  constructor(
    body,
    { contentType = 'text/plain; charset=utf-8', status = 200, headers = {} } = {}
  ) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

export class RawSidecarServer {
  #port;
  #token;
  #failClosed;
  #maxBodyBytes;
  #allowedHostSuffixes;
  #pages = new Map();
  #apis = new Map();
  #server = null;

  constructor(options = {}) {
    if (options.port !== undefined && options.port !== null) {
      const explicitPort =
        typeof options.port === 'number'
          ? options.port
          : Number.parseInt(String(options.port), 10);
      if (
        !Number.isInteger(explicitPort) ||
        explicitPort < 0 ||
        explicitPort > 65535
      ) {
        throw new Error(
          'Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT environment variable.'
        );
      }
      this.#port = explicitPort;
    } else {
      const portStr =
        process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || '';
      const parsedPort = Number.parseInt(portStr, 10);
      if (
        !Number.isInteger(parsedPort) ||
        parsedPort < 0 ||
        parsedPort > 65535
      ) {
        throw new Error(
          'Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT environment variable.'
        );
      }
      this.#port = parsedPort;
    }

    const rawToken =
      options.token !== undefined
        ? options.token
        : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
    this.#token = typeof rawToken === 'string' ? rawToken.trim() : '';
    this.#failClosed = Boolean(
      options.failClosed ?? process.env.ANTIGRAVITY_LS_ADDRESS
    );

    const rawMaxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const parsedMaxBytes = Number(rawMaxBytes);
    this.#maxBodyBytes =
      Number.isFinite(parsedMaxBytes) && parsedMaxBytes > 0
        ? Math.floor(parsedMaxBytes)
        : DEFAULT_MAX_BODY_BYTES;

    this.#allowedHostSuffixes = Array.isArray(options.allowedHostSuffixes)
      ? [...options.allowedHostSuffixes]
      : [];
  }

  get port() {
    if (this.#server) {
      const addr = this.#server.address();
      if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
        return addr.port;
      }
    }
    return this.#port;
  }

  get config() {
    return {
      projectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
      conversationId:
        process.env.ANTIGRAVITY_SIDECAR_CONVERSATION_ID ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        '',
    };
  }

  page(routePath, handler, options = {}) {
    const requireAuth = Boolean(options?.requireAuth ?? false);
    this.#pages.set(routePath, { handler, requireAuth });
  }

  api(routePath, handler, methodOrOptions = 'POST', extraOptions = {}) {
    let method = 'POST';
    let opts = extraOptions || {};
    if (typeof methodOrOptions === 'string') {
      method = methodOrOptions;
    } else if (methodOrOptions && typeof methodOrOptions === 'object') {
      opts = methodOrOptions;
      if (typeof opts.method === 'string') {
        method = opts.method;
      }
    }

    const upper = method.toUpperCase();
    const isApiRoute = routePath === '/api' || routePath.startsWith('/api/');
    const isHealthRoute = routePath === '/api/health';
    const defaultRequireAuth =
      upper !== 'GET' && upper !== 'HEAD' ? true : isApiRoute && !isHealthRoute;
    const requireAuth = Boolean(opts?.requireAuth ?? defaultRequireAuth);

    if (!this.#apis.has(routePath)) {
      this.#apis.set(routePath, new Map());
    }
    this.#apis.get(routePath).set(upper, { handler, requireAuth });
  }

  #hasValidHeaderToken(req) {
    const headerToken = extractHeaderToken(req);
    return tokenMatches(headerToken, this.#token);
  }

  #validateToken(req, url) {
    if (!this.#token) {
      return !this.#failClosed;
    }
    const hasHeader = req?.headers?.['x-sidecar-token'] !== undefined;
    const provided = hasHeader
      ? extractHeaderToken(req)
      : url.searchParams.get('token') || '';
    return tokenMatches(provided, this.#token);
  }

  #readRequestBuffer(req) {
    return new Promise((resolve, reject) => {
      const contentLength = Number.parseInt(
        String(req.headers['content-length'] || ''),
        10
      );
      if (
        Number.isFinite(contentLength) &&
        contentLength > this.#maxBodyBytes
      ) {
        req.pause();
        req.on('error', () => {});
        const err = new Error('Payload Too Large');
        err.status = 413;
        err.code = 'payload_too_large';
        reject(err);
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let settled = false;

      const cleanupBodyListeners = () => {
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('aborted', onAborted);
      };

      const onData = (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > this.#maxBodyBytes) {
          settled = true;
          chunks.length = 0;
          cleanupBodyListeners();
          req.pause();
          const err = new Error('Payload Too Large');
          err.status = 413;
          err.code = 'payload_too_large';
          reject(err);
          return;
        }
        chunks.push(buf);
      };

      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanupBodyListeners();
        req.removeListener('error', onError);
        resolve(Buffer.concat(chunks, totalBytes));
      };

      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanupBodyListeners();
        req.removeListener('error', onError);
        reject(err);
      };

      const onAborted = () => {
        if (settled) return;
        settled = true;
        cleanupBodyListeners();
        const err = new Error('Request aborted');
        err.status = 400;
        err.code = 'request_aborted';
        reject(err);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onAborted);
    });
  }

  #sendJsonError(res, status, error, extra = {}) {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    };
    if (status === 413) {
      headers.Connection = 'close';
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify({ error, ...extra }));
  }

  #sendResponse(
    res,
    result,
    defaultContentType = 'application/json; charset=utf-8'
  ) {
    if (
      result instanceof HttpResponse ||
      (result &&
        typeof result === 'object' &&
        result.contentType &&
        result.body !== undefined)
    ) {
      const status = result.status || 200;
      const payload =
        typeof result.body === 'string' || Buffer.isBuffer(result.body)
          ? result.body
          : Buffer.from(result.body);
      res.writeHead(status, {
        'Content-Type': result.contentType,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        ...result.headers,
      });
      res.end(payload);
      return;
    }

    res.writeHead(200, {
      'Content-Type': defaultContentType,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(typeof result === 'string' ? result : JSON.stringify(result));
  }

  run() {
    const server = createServer(async (req, res) => {
      try {
        const parsedHost = parseHostHeader(req.headers.host);
        if (!parsedHost) {
          this.#sendJsonError(res, 403, 'forbidden_host');
          return;
        }
        if (
          !isLocalOrAllowedHost(req.headers.host, this.#allowedHostSuffixes) &&
          !this.#hasValidHeaderToken(req)
        ) {
          this.#sendJsonError(res, 403, 'forbidden_host');
          return;
        }

        const rawUrl = req.url || '/';
        if (rawUrl.startsWith('//')) {
          const err = new Error('Invalid request URL');
          err.status = 400;
          err.code = 'bad_request';
          throw err;
        }

        let url;
        try {
          url = new URL(rawUrl, `http://${BIND_HOST}:${this.port}`);
        } catch {
          const err = new Error('Invalid request URL');
          err.status = 400;
          err.code = 'bad_request';
          throw err;
        }

        if (
          (req.method === 'GET' || req.method === 'HEAD') &&
          this.#pages.has(url.pathname)
        ) {
          const pageEntry = this.#pages.get(url.pathname);
          if (pageEntry.requireAuth && !this.#validateToken(req, url)) {
            this.#sendJsonError(res, 401, 'unauthorized');
            return;
          }
          const content = await pageEntry.handler(url, req);
          if (content instanceof HttpResponse) {
            this.#sendResponse(res, content);
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(req.method === 'HEAD' ? undefined : content);
          return;
        }

        if (this.#apis.has(url.pathname)) {
          const methodMap = this.#apis.get(url.pathname);
          if (!methodMap.has(req.method)) {
            const routeRequiresAuth =
              (req.method !== 'GET' && req.method !== 'HEAD') ||
              Array.from(methodMap.values()).some((entry) => entry.requireAuth);
            if (routeRequiresAuth && !this.#validateToken(req, url)) {
              this.#sendJsonError(res, 401, 'unauthorized');
              return;
            }
            this.#sendJsonError(res, 405, 'Method Not Allowed');
            return;
          }

          const apiEntry = methodMap.get(req.method);
          if (apiEntry.requireAuth && !this.#validateToken(req, url)) {
            this.#sendJsonError(res, 401, 'unauthorized');
            return;
          }

          const data = {};
          for (const [key, value] of url.searchParams.entries()) {
            if (
              key.toLowerCase() !== 'token' &&
              !UNSAFE_OBJECT_KEYS.has(key)
            ) {
              data[key] = value;
            }
          }

          const rawBuf = await this.#readRequestBuffer(req);
          if (rawBuf.length > 0) {
            const rawBody = rawBuf.toString('utf-8');
            if (rawBody.trim()) {
              let parsedBody;
              try {
                parsedBody = JSON.parse(rawBody);
              } catch {
                const err = new Error('Invalid JSON request body');
                err.status = 400;
                err.code = 'invalid_json';
                throw err;
              }
              if (
                !parsedBody ||
                typeof parsedBody !== 'object' ||
                Array.isArray(parsedBody)
              ) {
                const err = new Error('JSON request body must be an object');
                err.status = 400;
                err.code = 'invalid_json';
                throw err;
              }
              for (const [k, v] of Object.entries(parsedBody)) {
                if (!UNSAFE_OBJECT_KEYS.has(k)) {
                  data[k] = v;
                }
              }
            }
          }

          const result = await apiEntry.handler(data, req, url);
          this.#sendResponse(res, result);
          return;
        }

        if (
          req.method !== 'GET' &&
          req.method !== 'HEAD' &&
          !this.#validateToken(req, url)
        ) {
          this.#sendJsonError(res, 401, 'unauthorized');
          return;
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        const rawStatus = err?.status ?? err?.statusCode;
        const status =
          Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
            ? rawStatus
            : 500;
        if (!res.headersSent) {
          const extra = err?.code ? { code: err.code } : {};
          this.#sendJsonError(
            res,
            status,
            err?.message || String(err),
            extra
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    return new Promise((resolve) => {
      this.#server = server.listen(this.#port, BIND_HOST, () => {
        const addr = server.address();
        const boundPort =
          typeof addr === 'object' && addr ? addr.port : this.#port;
        console.log(`[task_ui] listening on ${BIND_HOST}:${boundPort}`);
        resolve(server);
      });
    });
  }

  close() {
    return new Promise((resolve) => {
      if (!this.#server) {
        resolve();
        return;
      }
      this.#server.close(() => {
        this.#server = null;
        resolve();
      });
    });
  }
}
