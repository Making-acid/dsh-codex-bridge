import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorker } from '../worker.js';

test('worker enforces auth, handles health, runs tasks, and recovers from spawn errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-bridge-test-'));
  const fakeCli = join(dir, 'fake-cli.mjs');
  await writeFile(fakeCli, `
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {
      console.log('startup notice');
      console.log(JSON.stringify({ type: 'session', sessionId: 'sess-1' }));
      console.log(JSON.stringify({ type: 'final', text: 'echo:' + input.trim() }));
    });
  `, 'utf8');

  let server;
  try {
    server = await startWorker({
      cwd: dir,
      cliPath: fakeCli,
      nodePath: process.execPath,
      port: 0,
      stateDir: dir,
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const key = (await readFile(join(dir, 'client.key'), 'utf8')).trim();

    // 1. Unauthorized rejected
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // 2. Authorized health
    const health = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, busy: false });

    // 3. Valid batch runs fake CLI
    const batch = await fetch(`${baseUrl}/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: ['hello', 'world'] }),
    });
    assert.equal(batch.status, 200);
    const body = await batch.json();
    assert.equal(body.results.length, 2);
    assert.deepEqual(body.results.map(r => r.answer), ['echo:hello', 'echo:world']);

    // 4. Invalid tasks rejected
    const bad = await fetch(`${baseUrl}/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: [] }),
    });
    assert.equal(bad.status, 400);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  // 5. Spawn error settles immediately instead of hanging forever
  let badServer;
  try {
    badServer = await startWorker({
      cwd: dir,
      cliPath: fakeCli,
      nodePath: join(dir, 'definitely-missing-node-binary.exe'),
      port: 0,
      stateDir: dir,
    });
    const { port } = badServer.address();
    const key = (await readFile(join(dir, 'client.key'), 'utf8')).trim();
    const res = await fetch(`http://127.0.0.1:${port}/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: ['ping'] }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.results[0].ok, false);
    assert.equal(data.results[0].error, 'spawn_failed');
  } finally {
    if (badServer) await new Promise((resolve) => badServer.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
