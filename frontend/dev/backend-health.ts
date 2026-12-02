import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin, ProxyOptions } from 'vite';

const runtimeBackendFile = fileURLToPath(new URL('../../.runtime/backend.json', import.meta.url));

/** Read the active backend origin written by backend/src/index.ts when port 3001 is busy. */
export function resolveBackendTarget(explicitUrl?: string): string {
  if (explicitUrl) return explicitUrl;
  try {
    const info = JSON.parse(readFileSync(runtimeBackendFile, 'utf8')) as { origin?: unknown; port?: unknown };
    if (typeof info?.origin === 'string' && /^https?:\/\/[^/]+$/i.test(info.origin)) return info.origin;
    if (typeof info?.port === 'number' && Number.isInteger(info.port) && info.port > 0) {
      return `http://127.0.0.1:${info.port}`;
    }
  } catch { /* Backend not started yet or runtime marker removed. */ }
  return 'http://127.0.0.1:3001';
}

/** A missing backend is an expected startup state, not a Vite proxy stack trace. */
export function backendHealth(target: string | (() => string), apiProxy?: ProxyOptions): Plugin {
  const getTarget = typeof target === 'function' ? target : () => target;
  return {
    name: 'student-attention-backend-health',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = request.url?.split('?')[0];
        const currentTarget = getTarget();
        if (apiProxy && path?.startsWith('/api')) {
          apiProxy.target = currentTarget;
        }
        if (request.method !== 'GET' || !['/api/health', '/api/pi/status'].includes(path ?? '')) return next();
        try {
          const upstream = await fetch(currentTarget.replace(/\/$/, '') + path, {
            signal: AbortSignal.timeout(5000),
          });
          const body = await upstream.text();
          // Guard against an unrelated local app occupying port 3001 before our backend starts.
          if (path === '/api/health') {
            try {
              const parsed = JSON.parse(body) as Record<string, unknown>;
              if (typeof parsed.modelReady !== 'boolean' && parsed.detector !== 'classroom') {
                throw new Error('Foreign app on port');
              }
            } catch {
              response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
              response.end(JSON.stringify({ status: 'unavailable', modelReady: false,
                error: 'Chưa kết nối backend. Chạy npm start trong thư mục backend.' }));
              return;
            }
          }
          response.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(body);
        } catch {
          response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(JSON.stringify({ status: 'unavailable', modelReady: false,
            error: 'Chưa kết nối backend. Chạy npm start trong thư mục backend.' }));
        }
      });
    },
  };
}
