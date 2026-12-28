import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';


const host = '127.0.0.1';
const defaultPort = 43771;
const defaultStateDir = join(process.env.LOCALAPPDATA ?? '.', 'DSH-Codex-Bridge');

const cli = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'DSH NEXT', 'resources', 'app',
  'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

const maxBody = 128 * 1024;

async function serverKey(stateDir) {
  const keyFile = join(stateDir, 'client.key');
  await mkdir(stateDir, { recursive: true });
  try {
    await writeFile(keyFile, randomBytes(32).toString('hex'), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const key = (await readFile(keyFile, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid bridge key file');
  return key;
}

function runTask(prompt, { cwd, cliPath, modelPatch, nodePath }) {
  return new Promise((done) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      done(result);
    };
    const child = spawn(nodePath,
      [cliPath, '--profile', 'headless', ...(modelPatch ? ['--patch', modelPatch] : []), '--json', '-'],
      { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    let failure;
    const timeout = setTimeout(() => {
      failure = 'timeout';
      child.kill();
    }, 120_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      output += chunk;
      if (output.length > 2_000_000) {
        failure = 'output_limit';
        child.kill();
      }
    });
    child.on('error', () => {
      failure = 'spawn_failed';
      finish({ ok: false, sessionId: undefined, error: 'spawn_failed', exitCode: null });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
    child.on('close', (exitCode) => {
      let sessionId;
      let answer;
      for (const line of output.split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'session') sessionId = event.sessionId;
          if (event.type === 'final') answer = event.text;
        } catch {
          // The CLI can emit non-JSON startup notices.
        }
      }
      if (failure || exitCode !== 0 || typeof answer !== 'string') {
        finish({ ok: false, sessionId, error: failure ?? 'dsh_failed', exitCode });
      } else {
        finish({ ok: true, sessionId, answer });
      }
    });
  });
}

export async function startWorker({ cwd, cliPath = cli, modelPatch, nodePath = 'node', port = defaultPort, stateDir = defaultStateDir }) {
  if (modelPatch) await readFile(modelPatch);
  const key = Buffer.from(await serverKey(stateDir));
  let busy = false;
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const auth = Buffer.from(req.headers.authorization?.slice(7) ?? '');
    if (!req.headers.authorization?.startsWith('Bearer ') ||
        auth.length !== key.length || !timingSafeEqual(auth, key)) {
      send(401, { error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      send(200, { ok: true, busy });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/batch') {
      send(404, { error: 'unknown_route' });
      return;
    }
    let tasks;
    try {
      const chunks = [];
      let bytes = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBody) {
          tooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        send(413, { error: 'request_too_large' });
        req.destroy();
        return;
      }
      ({ tasks } = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')));
      if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 8 ||
          tasks.some(task => typeof task !== 'string' || !task.trim() || task.length > 8000)) {
        throw new Error('invalid tasks');
      }
    } catch {
      send(400, { error: 'invalid_tasks' });
      return;
    }
    if (busy) {
      send(409, { error: 'batch_in_progress' });
      return;
    }
    busy = true;
    const batchId = randomBytes(12).toString('hex');

    try {
      await appendFile(join(stateDir, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), event: 'accepted', source: 'codex-client-key', batchId, count: tasks.length }) + '\n');
      const results = [];
      for (let i = 0; i < tasks.length; i += 2) {
        results.push(...await Promise.all(tasks.slice(i, i + 2).map(prompt => runTask(prompt, { cwd, cliPath, modelPatch, nodePath }))));
      }
      send(200, { batchId, results });
    } catch {
      send(500, { batchId, error: 'worker_failed' });
    } finally {
      busy = false;
    }
  });
  server.requestTimeout = 15_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}
