import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { acquireIssueLease, readIssueLease, recordGateFailure, recordPhaseMetric } from '../ledger.js';
import { createControlPlaneServer } from '../server.js';

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('Control-Plane HTTP + SSE server', () => {
  it('enforces Host, CSRF token, Origin, body limit, security headers, and zero secret leaks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-srv-sec-'));
    const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'super-secret-ls-token-do-not-leak';
    fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'public', 'index.html'),
      '<meta name="thienlabs-csrf" content="__THIENLABS_CSRF__"><h1>OK</h1>',
      'utf8',
    );

    const handle = await createControlPlaneServer({
      rootDir: tmp,
      port: 0,
      disableScheduler: true,
      tickExecutor: async () => ({ ok: true }),
    });

    try {
      const badHost = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/health',
        headers: { Host: 'evil.example:4177' },
      });
      assert.equal(badHost.status, 403);

      const noCsrf = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/tick',
        headers: { Host: `127.0.0.1:${handle.port}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noCsrf.status, 403);

      const badOrigin = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/tick',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: 'https://evil.example',
          'X-ThienLabs-Token': handle.csrfToken,
        },
        body: '{}',
      });
      assert.equal(badOrigin.status, 403);

      const oversized = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/control',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          'X-ThienLabs-Token': handle.csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pad: 'x'.repeat(20_000) }),
      });
      assert.equal(oversized.status, 413);

      const badIssue = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/issues/..',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(badIssue.status, 404);

      const stateRes = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/state',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.headers['x-content-type-options'], 'nosniff');
      assert.ok(String(stateRes.headers['content-security-policy']).includes("default-src 'self'"));
      assert.ok(!stateRes.body.includes('super-secret-ls-token-do-not-leak'));

      const logsRes = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/logs',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(logsRes.status, 200);
      assert.ok(!logsRes.body.includes('super-secret-ls-token-do-not-leak'));
    } finally {
      if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent POST /api/tick calls into single-flight execution', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-srv-sf-'));
    let activeCount = 0;
    let maxConcurrent = 0;
    let totalExecutions = 0;

    const handle = await createControlPlaneServer({
      rootDir: tmp,
      port: 0,
      disableScheduler: true,
      tickExecutor: async () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        totalExecutions += 1;
        await new Promise((r) => setTimeout(r, 40));
        activeCount -= 1;
        return { ok: true };
      },
    });

    try {
      const postHeaders = {
        Host: `127.0.0.1:${handle.port}`,
        'X-ThienLabs-Token': handle.csrfToken,
        'Content-Type': 'application/json',
      };
      const [r1, r2, r3] = await Promise.all([
        rawHttpRequest({ port: handle.port, method: 'POST', path: '/api/tick', headers: postHeaders, body: '{}' }),
        rawHttpRequest({ port: handle.port, method: 'POST', path: '/api/tick', headers: postHeaders, body: '{}' }),
        rawHttpRequest({ port: handle.port, method: 'POST', path: '/api/tick', headers: postHeaders, body: '{}' }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 202);
      assert.equal(r3.status, 202);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(maxConcurrent, 1);
      assert.equal(totalExecutions, 2);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists control config, exposes issue debug details & lease release, and recovers from tick errors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-srv-dbg-'));
    let shouldFail = true;

    acquireIssueLease(tmp, {
      issue_number: 525,
      role: 'dev-implementer',
      run_id: 'run-525',
      pid: process.pid,
      acquired_at: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 600_000).toISOString(),
      head_sha: null,
    });
    recordPhaseMetric(tmp, {
      timestamp: new Date().toISOString(),
      issue_number: 525,
      sprint: '26.12.C',
      role: 'po',
      status_from: 'Backlog',
      status_to: 'Sprint Ready',
      outcome: 'po_groomed',
      rework_round: 0,
      duration_sec: 12,
      tool_calls: 3,
      est_tokens: 900,
      model: 'gemini-helium-medium',
    });
    recordGateFailure(tmp, {
      timestamp: new Date().toISOString(),
      issue_number: 525,
      phase: 'po_grooming',
      failed_codes: ['DOR-1'],
      responsible_role: 'po',
      summary: 'DoR failed (DOR-1)',
    });

    const handle = await createControlPlaneServer({
      rootDir: tmp,
      port: 0,
      disableScheduler: true,
      tickExecutor: async () => {
        if (shouldFail) {
          throw new Error('Simulated GitHub API outage');
        }
        return { ok: true };
      },
    });

    try {
      const postHeaders = {
        Host: `127.0.0.1:${handle.port}`,
        'X-ThienLabs-Token': handle.csrfToken,
        'Content-Type': 'application/json',
      };

      const ctrlRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/control',
        headers: postHeaders,
        body: JSON.stringify({ paused: true, intervalMs: 120000 }),
      });
      assert.equal(ctrlRes.status, 200);
      const savedCfg = JSON.parse(
        fs.readFileSync(path.join(tmp, 'runtime', 'controller-state.json'), 'utf8'),
      ) as { paused: boolean; intervalMs: number };
      assert.equal(savedCfg.paused, true);
      assert.equal(savedCfg.intervalMs, 120000);

      const issueRes = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/issues/525',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(issueRes.status, 200);
      const issueData = JSON.parse(issueRes.body) as {
        issue_number: number;
        lease: { role: string } | null;
        phase_metrics: unknown[];
        gate_failures: unknown[];
      };
      assert.equal(issueData.issue_number, 525);
      assert.equal(issueData.lease?.role, 'dev-implementer');
      assert.equal(issueData.phase_metrics.length, 1);
      assert.equal(issueData.gate_failures.length, 1);

      const releaseRes = await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/issues/525/release-lease',
        headers: postHeaders,
        body: '{}',
      });
      assert.equal(releaseRes.status, 200);
      assert.equal(readIssueLease(tmp, 525), null);

      await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/tick',
        headers: postHeaders,
        body: '{}',
      });
      await new Promise((r) => setTimeout(r, 40));

      const healthAfterErr = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/health',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(healthAfterErr.status, 200);
      const healthBody = JSON.parse(healthAfterErr.body) as { ok: boolean; lastTickError: string | null };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.lastTickError, 'Simulated GitHub API outage');

      shouldFail = false;
      await rawHttpRequest({
        port: handle.port,
        method: 'POST',
        path: '/api/tick',
        headers: postHeaders,
        body: '{}',
      });
      await new Promise((r) => setTimeout(r, 40));

      const healthRecovered = await rawHttpRequest({
        port: handle.port,
        method: 'GET',
        path: '/api/health',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      const recoveredBody = JSON.parse(healthRecovered.body) as { lastTickError: string | null };
      assert.equal(recoveredBody.lastTickError, null);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
