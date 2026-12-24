// Private file-based control keeps app lifecycle independent of TCP/Unix sockets.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { environment } from './project.js';
import { delay, readJson, supervisor, writeJson } from './system.js';

const workspace = await readJson(process.argv[2]);
if (await supervisor(workspace)) process.exit(0);
const heartbeat = path.join(workspace.runtime, 'heartbeat.json');
const requests = path.join(workspace.runtime, 'requests');
const responses = path.join(workspace.runtime, 'responses');
await fs.mkdir(requests, { recursive: true, mode: 0o700 });
await fs.mkdir(responses, { recursive: true, mode: 0o700 });
let child;
let stopping = false;
let finished = false;
let finishing = false;
let processing = false;
let killTimer;
let controlTimer;
let stopDeadline;
const startedAt = new Date().toISOString();

function status() {
  return { running: Boolean(child && child.exitCode === null && child.signalCode === null), pid: process.pid, appPid: child?.pid, startedAt, stopping };
}

async function finish(code, signal, error) {
  if (finishing) return;
  finishing = true;
  // npm/shell wrappers may exit before their foreground descendants do.
  // Keep serving control requests until that process group has been stopped.
  if (!stopping) {
    stopping = true;
    stopDeadline = Date.now() + 5000;
    signalGroup('SIGTERM');
  }
  while (groupAlive() && Date.now() < stopDeadline) await delay(25);
  if (groupAlive()) signalGroup('SIGKILL');
  finished = true;
  clearInterval(controlTimer);
  clearTimeout(killTimer);
  // A pending poll must not recreate the heartbeat after it is removed.
  while (processing) await delay(5);
  await writeJson(path.join(workspace.runtime, 'last-exit.json'), { code, signal, error, stoppedAt: new Date().toISOString() });
  await fs.rm(heartbeat, { force: true });
  process.exit(error ? 1 : 0);
}

function groupAlive() {
  if (!child?.pid) return false;
  try { process.kill(-child.pid, 0); return true; } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function signalGroup(signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (error.code !== 'ESRCH') console.error(error.message);
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  stopDeadline = Date.now() + 5000;
  signalGroup('SIGTERM');
  killTimer = setTimeout(() => signalGroup('SIGKILL'), 5000);
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) void finish(child?.exitCode ?? 0, child?.signalCode ?? null);
}

async function poll() {
  if (processing || finished) return;
  processing = true;
  try {
    await writeJson(heartbeat, { at: Date.now() });
    for (const name of await fs.readdir(requests)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const requestFile = path.join(requests, name);
      const request = await readJson(requestFile, null);
      await fs.rm(requestFile, { force: true });
      if (!request || request.token !== workspace.token) continue;
      if (request.action === '/status') await writeJson(path.join(responses, name), status());
      if (request.action === '/stop') {
        await writeJson(path.join(responses, name), { stopping: true });
        stop();
      }
    }
  } catch (error) {
    console.error(`[aw] Supervisor error: ${error.message}`);
    stop();
  } finally { processing = false; }
}

process.on('SIGTERM', stop);
process.on('SIGINT', stop);
const log = await fs.open(path.join(workspace.runtime, 'app.log'), 'a', 0o600);
console.log(`[aw] ${startedAt} starting ${workspace.command.join(' ')} in ${workspace.worktree}`);
child = spawn(workspace.command[0], workspace.command.slice(1), {
  cwd: workspace.worktree, env: environment(workspace), detached: true,
  stdio: ['ignore', log.fd, log.fd],
});
child.on('error', error => { console.error(error.message); void finish(null, null, error.message); });
child.on('exit', (code, signal) => { void finish(code, signal); });
await log.close();
if (!finished) {
  await poll();
  controlTimer = setInterval(() => { void poll(); }, 100);
}
