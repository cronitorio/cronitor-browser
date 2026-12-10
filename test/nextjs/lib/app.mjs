// Builds and starts the fixture application the way a user would:
// `next build`, then `next start`.
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Runs a command to completion. Rejects with the output tail when it fails. */
export function run(command, args, { cwd, env, label, timeoutMs = 600_000, echo = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const onData = (chunk) => {
      output += chunk;
      if (echo) process.stdout.write(chunk);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${label ?? command} timed out after ${timeoutMs} ms\n${tail(output, 60)}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(`${label ?? command} exited with code ${code}\n${tail(output, 80)}`));
    });
  });
}

export function tail(text, lines) {
  return text.split('\n').slice(-lines).join('\n');
}

/** Plain HTTP request to 127.0.0.1 with full control over the headers. */
export function httpRequest(url, { method = 'GET', headers = {}, body, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no response from ${url} within ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Starts `next start` on a free 127.0.0.1 port and resolves once the server
 * answers. The returned handle keeps the whole server log for failure reports.
 */
export async function startNext({ appDir, env, readyTimeoutMs = 60_000 }) {
  const port = await freePort();
  const nextBin = path.join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: appDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handle = {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    log: '',
    exited: null,
    logTail: (lines = 40) => tail(handle.log, lines),
    stop: () =>
      new Promise((resolve) => {
        if (handle.exited) return resolve();
        child.once('close', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      }),
  };
  child.stdout.on('data', (c) => (handle.log += c));
  child.stderr.on('data', (c) => (handle.log += c));
  child.once('close', (code, signal) => {
    handle.exited = { code, signal };
  });

  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (handle.exited) {
      throw new Error(`next start exited early (${JSON.stringify(handle.exited)})\n${handle.logTail(60)}`);
    }
    try {
      const res = await httpRequest(`${handle.baseUrl}/`, { timeoutMs: 2_000 });
      if (res.status === 200) return handle;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await handle.stop();
      throw new Error(`next start was not ready within ${readyTimeoutMs} ms\n${handle.logTail(60)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}
