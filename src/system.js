import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';

const execute = promisify(execFile);
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
export const stateHome = () => path.resolve(process.env.AW_HOME || path.join(os.homedir(), '.local/state/agent-workspaces'));

export async function run(command, args, options = {}) {
  try {
    const { stdout } = await execute(command, args, {
      timeout: 15_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', ...options,
    });
    return stdout.trimEnd();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${command} is not installed or is not on PATH.`);
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
}

export async function exists(file) {
  try { await fs.access(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
}

export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function withLock(fn) {
  const home = stateHome();
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const lock = path.join(home, 'mutation.lock');
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
      await fs.writeFile(path.join(lock, 'owner'), String(process.pid), { mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = Number(await fs.readFile(path.join(lock, 'owner'), 'utf8')); } catch {}
      if (Number.isInteger(owner) && owner > 0) {
        try { process.kill(owner, 0); } catch (checkError) {
          if (checkError.code === 'ESRCH') { await fs.rm(lock, { recursive: true, force: true }); continue; }
        }
      }
      if (Date.now() > deadline) throw new Error(`Another aw command holds ${lock}. Wait for it to finish. If it crashed before writing an owner, remove this lock directory manually.`);
      await delay(100);
    }
  }
  try { return await fn(); } finally { await fs.rm(lock, { recursive: true, force: true }); }
}

export async function portAvailable(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(new Error(`Cannot probe local port ${port}: ${error.code}. This environment may prohibit local listeners. Use aw create --offline to prepare a workspace without probing ports, then run aw up in a local terminal.`));
    });
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

export async function portListening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = result => { socket.destroy(); resolve(result); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(300, () => done(false));
  });
}

export async function choosePort(start, reserved, exact = false, offline = false) {
  if (!Number.isInteger(start) || start < 1024 || start > 65535) throw new Error('Ports must be integers between 1024 and 65535.');
  for (let port = start; port <= Math.min(65535, exact ? start : start + 2000); port++) {
    if (!reserved.has(port) && (offline || await portAvailable(port))) return port;
  }
  throw new Error(exact ? `Port ${start} is occupied or reserved by another workspace.` : `No free port found starting at ${start}.`);
}

// Authenticated file-based IPC avoids local socket permissions and path limits.
// A response from the supervisor proves it is alive. No persisted PID is killed.
export async function supervisor(workspace, endpoint = '/status') {
  const heartbeatFile = path.join(workspace.runtime, 'heartbeat.json');
  const heartbeat = await readJson(heartbeatFile, null);
  if (!heartbeat || Date.now() - heartbeat.at > 5000) return null;
  const id = crypto.randomUUID();
  const request = path.join(workspace.runtime, 'requests', `${id}.json`);
  const response = path.join(workspace.runtime, 'responses', `${id}.json`);
  try {
    await writeJson(request, { token: workspace.token, action: endpoint });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const value = await readJson(response, null);
      if (value) return value;
      if (!await exists(heartbeatFile)) return null;
      await delay(25);
    }
    return null;
  } finally {
    await fs.rm(request, { force: true });
    await fs.rm(response, { force: true });
  }
}
