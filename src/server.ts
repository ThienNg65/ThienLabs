import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { computeCurrentSprintId } from './contracts.js';
import {
  type ControllerConfig,
  forceReleaseIssueLease,
  readControllerConfig,
  readControllerLogTail,
  readIssueDebugDetails,
  readRuntimeStateSnapshot,
  writeControllerConfig,
  writeJsonAtomic,
} from './controller.js';
import { readGateFailures, resolveRuntimeDir } from './ledger.js';

export interface ControlPlaneServerOptions {
  rootDir: string;
  port?: number;
  secondaryPort?: number;
  tickTimeoutMs?: number;
  disableScheduler?: boolean;
  tickExecutor?: (type: 'tick' | 'refresh') => Promise<unknown>;
  workspaceRoot?: string;
}

export interface ControlPlaneServerHandle {
  server: http.Server;
  secondaryServer: http.Server | null;
  port: number;
  csrfToken: string;
  triggerTick: (type?: 'tick' | 'refresh') => Promise<{ accepted: boolean; queued: boolean }>;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_SSE_CLIENTS = 20;
const HOST_HEADER_RE = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;
const ALLOWED_ORIGIN_PREFIXES = [
  'http://127.0.0.1',
  'http://localhost',
  'vscode-webview://',
  'sidecar://',
  'plugin://',
];

function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  applySecurityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Expected JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin || origin === 'null') return true;
  return ALLOWED_ORIGIN_PREFIXES.some((prefix) => origin.startsWith(prefix));
}

function getFailedEnvelopes(rootDir: string): Record<string, unknown>[] {
  const failedDir = path.join(resolveRuntimeDir(rootDir), 'dispatch-queue', 'failed');
  if (!fs.existsSync(failedDir)) return [];
  const files = fs
    .readdirSync(failedDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort()
    .slice(-50)
    .reverse();
  const out: Record<string, unknown>[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(failedDir, file), 'utf8')) as Record<
        string,
        unknown
      >;
      out.push({
        file,
        run_id: parsed.run_id,
        issue_number: parsed.issue_number,
        role: parsed.role,
        model: parsed.model,
        created_at: parsed.created_at,
        _drain_attempts: parsed._drain_attempts,
        _last_drain_error: parsed._last_drain_error,
      });
    } catch {
      out.push({ file, error: 'Unparseable envelope' });
    }
  }
  return out;
}

export async function createControlPlaneServer(
  options: ControlPlaneServerOptions,
): Promise<ControlPlaneServerHandle> {
  const {
    rootDir,
    port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.THIENLABS_UI_PORT || 4177),
    secondaryPort,
    tickTimeoutMs = 180_000,
    disableScheduler = false,
    tickExecutor,
    workspaceRoot = 'C:\\projects',
  } = options;

  const csrfToken = crypto.randomBytes(24).toString('hex');
  const publicDir = path.resolve(rootDir, 'public');
  const startedAtMs = Date.now();
  const sseClients = new Set<http.ServerResponse>();

  let tickState: 'idle' | 'ticking' = 'idle';
  let pendingType: 'tick' | 'refresh' | null = null;
  let lastTickAt: string | null = null;
  let nextTickAt: string | null = null;
  let lastTickError: string | null = null;
  let worker: Worker | null = null;
  let workerReqId = 0;
  let activeReject: ((err: Error) => void) | null = null;
  let activeTimeout: NodeJS.Timeout | null = null;
  let schedulerTimer: NodeJS.Timeout | null = null;
  let keepaliveTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const broadcastSse = (event: string, data: unknown): void => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const cleanupWorker = async (): Promise<void> => {
    if (!worker) return;
    const w = worker;
    worker = null;
    try {
      await w.terminate();
    } catch {
      return;
    }
  };

  const executeViaWorker = (type: 'tick' | 'refresh'): Promise<unknown> => {
    if (tickExecutor) {
      return tickExecutor(type);
    }
    return new Promise((resolve, reject) => {
      if (!worker) {
        const workerUrl = new URL('./controller-worker.js', import.meta.url);
        worker = new Worker(workerUrl);
        worker.on('error', (err) => {
          const rejectFn = activeReject;
          activeReject = null;
          if (activeTimeout) {
            clearTimeout(activeTimeout);
            activeTimeout = null;
          }
          worker = null;
          if (rejectFn) rejectFn(err);
        });
        worker.on('exit', (code) => {
          const rejectFn = activeReject;
          activeReject = null;
          if (activeTimeout) {
            clearTimeout(activeTimeout);
            activeTimeout = null;
          }
          worker = null;
          if (rejectFn && code !== 0) {
            rejectFn(new Error(`Controller worker exited with code ${code}`));
          }
        });
      }

      const id = ++workerReqId;
      const onMessage = (msg: {
        id: number;
        ok: boolean;
        result?: unknown;
        error?: { message: string; stack?: string };
      }): void => {
        if (msg.id !== id) return;
        worker?.off('message', onMessage);
        activeReject = null;
        if (activeTimeout) {
          clearTimeout(activeTimeout);
          activeTimeout = null;
        }
        if (msg.ok) {
          resolve(msg.result);
        } else {
          reject(new Error(msg.error?.message || 'Worker tick failed'));
        }
      };

      activeReject = (err: Error) => {
        worker?.off('message', onMessage);
        reject(err);
      };

      activeTimeout = setTimeout(() => {
        activeTimeout = null;
        const rejectFn = activeReject;
        activeReject = null;
        const lockPath = path.join(resolveRuntimeDir(rootDir), 'locks', 'controller.lock.json');
        try {
          if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        void cleanupWorker().then(() => {
          if (rejectFn) rejectFn(new Error(`Controller tick timed out after ${tickTimeoutMs}ms`));
        });
      }, tickTimeoutMs);

      worker.on('message', onMessage);
      worker.postMessage({
        id,
        type,
        rootDir,
        lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387',
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
        projectId: process.env.ANTIGRAVITY_PROJECT_ID || 'cf4a5b19-d687-4ef7-97f2-484868fdf627',
        selfConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      });
    });
  };

  const runSingleFlight = async (type: 'tick' | 'refresh'): Promise<void> => {
    if (closed) return;
    tickState = 'ticking';
    broadcastSse('tick_start', { type, timestamp: new Date().toISOString() });
    try {
      await executeViaWorker(type);
      lastTickAt = new Date().toISOString();
      lastTickError = null;
      broadcastSse('tick_end', { type, ok: true, timestamp: lastTickAt });
      broadcastSse('state_update', { timestamp: lastTickAt });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      lastTickAt = new Date().toISOString();
      lastTickError = message;
      writeJsonAtomic(path.join(resolveRuntimeDir(rootDir), 'last-error.json'), {
        timestamp: lastTickAt,
        message,
        stack,
      });
      broadcastSse('error', { timestamp: lastTickAt, message });
      broadcastSse('tick_end', { type, ok: false, error: message, timestamp: lastTickAt });
    } finally {
      tickState = 'idle';
      if (pendingType && !closed) {
        const nextType = pendingType;
        pendingType = null;
        void runSingleFlight(nextType);
      }
    }
  };

  const triggerTick = async (
    type: 'tick' | 'refresh' = 'tick',
  ): Promise<{ accepted: boolean; queued: boolean }> => {
    if (closed) return { accepted: false, queued: false };
    if (tickState === 'ticking') {
      if (pendingType !== 'tick') {
        pendingType = type;
      }
      return { accepted: true, queued: true };
    }
    void runSingleFlight(type);
    return { accepted: true, queued: false };
  };

  const scheduleNextTimer = (cfg: ControllerConfig): void => {
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = null;
    }
    if (disableScheduler || closed || cfg.paused) {
      nextTickAt = null;
      return;
    }
    nextTickAt = new Date(Date.now() + cfg.intervalMs).toISOString();
    schedulerTimer = setTimeout(() => {
      schedulerTimer = null;
      const latestCfg = readControllerConfig(rootDir);
      if (!latestCfg.paused && !closed) {
        void triggerTick('tick');
      }
      scheduleNextTimer(latestCfg);
    }, cfg.intervalMs);
  };

  const buildControllerMeta = (): Record<string, unknown> => {
    const cfg = readControllerConfig(rootDir);
    return {
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
      paused: cfg.paused,
      intervalMs: cfg.intervalMs,
      ticking: tickState === 'ticking',
      pendingTick: pendingType !== null,
      lastTickAt,
      nextTickAt,
      lastTickError,
      sprint: computeCurrentSprintId(),
    };
  };

  const requestHandler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const hostHeader = req.headers.host;
    if (!hostHeader || !HOST_HEADER_RE.test(hostHeader)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${hostHeader}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'POST') {
      const origin = req.headers.origin;
      if (!isAllowedOrigin(origin)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }
      const headerToken = String(req.headers['x-thienlabs-token'] || '');
      if (!headerToken || !timingSafeEqualStr(headerToken, csrfToken)) {
        sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
        return;
      }
    }

    if (method === 'GET' && pathname === '/') {
      const indexPath = path.join(publicDir, 'index.html');
      if (!fs.existsSync(indexPath)) {
        sendJson(res, 404, { error: 'UI index.html not found' });
        return;
      }
      const html = fs
        .readFileSync(indexPath, 'utf8')
        .replace('__THIENLABS_CSRF__', csrfToken);
      applySecurityHeaders(res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (method === 'GET' && (pathname === '/app.js' || pathname === '/styles.css')) {
      const fileName = pathname.slice(1);
      const filePath = path.join(publicDir, fileName);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: 'Asset not found' });
        return;
      }
      const contentType =
        fileName === 'app.js'
          ? 'application/javascript; charset=utf-8'
          : 'text/css; charset=utf-8';
      applySecurityHeaders(res);
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(fs.readFileSync(filePath, 'utf8'));
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, ...buildControllerMeta() });
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      const snapshot = readRuntimeStateSnapshot(rootDir);
      sendJson(res, 200, {
        controller: buildControllerMeta(),
        ...snapshot,
        failedEnvelopes: getFailedEnvelopes(rootDir),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const rawLimit = Number(reqUrl.searchParams.get('limit') || '100');
      const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.round(rawLimit))) : 100;
      const snapshot = readRuntimeStateSnapshot(rootDir);
      sendJson(res, 200, {
        logs: readControllerLogTail(rootDir, limit),
        lastError: snapshot.lastError,
        gateFailures: readGateFailures(rootDir).slice(-100).reverse(),
        failedEnvelopes: getFailedEnvelopes(rootDir),
      });
      return;
    }

    const issueGetMatch = pathname.match(/^\/api\/issues\/(\d+)$/);
    if (method === 'GET' && issueGetMatch) {
      const issueNum = Number(issueGetMatch[1]);
      try {
        const details = readIssueDebugDetails(rootDir, issueNum, workspaceRoot);
        sendJson(res, 200, details);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 503, { error: 'Too many SSE subscribers' });
        return;
      }
      applySecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      const cleanup = (): void => {
        sseClients.delete(res);
      };
      req.on('close', cleanup);
      req.on('error', cleanup);
      return;
    }

    if (method === 'POST' && pathname === '/api/control') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = Number((err as { statusCode?: number }).statusCode || 400);
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const prevCfg = readControllerConfig(rootDir);
      const nextCfg = writeControllerConfig(rootDir, {
        paused: typeof body.paused === 'boolean' ? body.paused : undefined,
        intervalMs: body.intervalMs !== undefined ? Number(body.intervalMs) : undefined,
      });
      scheduleNextTimer(nextCfg);
      broadcastSse('state_update', { config: nextCfg, timestamp: new Date().toISOString() });
      if (prevCfg.paused && !nextCfg.paused) {
        void triggerTick('tick');
      }
      sendJson(res, 200, { ok: true, config: nextCfg, controller: buildControllerMeta() });
      return;
    }

    if (method === 'POST' && pathname === '/api/tick') {
      const outcome = await triggerTick('tick');
      sendJson(res, outcome.queued ? 202 : 200, { ok: true, ...outcome });
      return;
    }

    if (method === 'POST' && pathname === '/api/refresh') {
      const outcome = await triggerTick('refresh');
      sendJson(res, outcome.queued ? 202 : 200, { ok: true, ...outcome });
      return;
    }

    const releaseMatch = pathname.match(/^\/api\/issues\/(\d+)\/release-lease$/);
    if (method === 'POST' && releaseMatch) {
      const issueNum = Number(releaseMatch[1]);
      const result = forceReleaseIssueLease(rootDir, issueNum);
      broadcastSse('state_update', { issueNumber: issueNum, timestamp: new Date().toISOString() });
      sendJson(res, 200, { ok: true, issue_number: issueNum, ...result });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };

  const server = http.createServer((req, res) => {
    void requestHandler(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  let secondaryServer: http.Server | null = null;
  if (secondaryPort !== undefined && secondaryPort !== actualPort && secondaryPort > 0) {
    const sec = http.createServer((req, res) => {
      void requestHandler(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });
    await new Promise<void>((resolve) => {
      sec.once('error', () => {
        secondaryServer = null;
        resolve();
      });
      sec.listen(secondaryPort, '127.0.0.1', () => {
        secondaryServer = sec;
        resolve();
      });
    });
  }

  keepaliveTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);

  const initialCfg = readControllerConfig(rootDir);
  scheduleNextTimer(initialCfg);
  if (!disableScheduler && !initialCfg.paused) {
    setTimeout(() => {
      if (!closed) void triggerTick('tick');
    }, 500);
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await cleanupWorker();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    if (secondaryServer) {
      await new Promise<void>((resolve) => {
        secondaryServer?.close(() => resolve());
        secondaryServer?.closeAllConnections?.();
      });
    }
  };

  return {
    server,
    secondaryServer,
    port: actualPort,
    csrfToken,
    triggerTick,
    close,
  };
}

async function startCliServer(): Promise<void> {
  const rootDir =
    process.env.THIENLABS_ROOT?.trim() ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const fixedUiPort = Number(process.env.THIENLABS_UI_PORT || 4177);
  const sidecarPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
    ? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT)
    : fixedUiPort;

  const handle = await createControlPlaneServer({
    rootDir,
    port: sidecarPort,
    secondaryPort: sidecarPort !== fixedUiPort ? fixedUiPort : undefined,
  });

  console.log(
    JSON.stringify({
      status: 'listening',
      port: handle.port,
      secondaryPort: handle.secondaryServer ? fixedUiPort : null,
      pid: process.pid,
    }),
  );

  const shutdown = (): void => {
    void handle.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1] ?? '') === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint || import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  startCliServer().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
