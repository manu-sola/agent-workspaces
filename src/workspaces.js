import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allRecords, configFor, environment, loadWorkspace, publicRecord, records, validateName } from './project.js';
import { choosePort, delay, exists, portAvailable, portListening, readJson, run, supervisor, withLock, writeJson } from './system.js';
import { compose, databaseStatus, writeCompose } from './docker.js';

const runnerPath = fileURLToPath(new URL('./runner.js', import.meta.url));

export async function create(ctx, name, options = {}) {
  return withLock(async () => {
    validateName(name);
    const config = await configFor(ctx);
    const runtime = path.join(ctx.directory, name);
    if (await exists(runtime)) throw new Error(`Workspace "${name}" already exists.`);
    const branch = `aw/${name}`;
    if (await run('git', ['branch', '--list', branch], { cwd: ctx.root })) throw new Error(`Branch ${branch} already exists. Branches are preserved on removal; choose a new workspace name or manage that branch with Git.`);
    const base = await run('git', ['rev-parse', '--verify', '--end-of-options', `${options.base || 'HEAD'}^{commit}`], { cwd: ctx.root });
    const worktree = path.resolve(ctx.root, config.workspaceDirectory, name);
    if (ctx.root === worktree || ctx.root.startsWith(`${worktree}${path.sep}`) || worktree.startsWith(`${ctx.common}${path.sep}`)) throw new Error('The worktree path must not overlap the main repository or Git metadata.');
    if (await exists(worktree)) throw new Error(`The worktree path already exists: ${worktree}`);
    const reserved = new Set((await allRecords()).flatMap(item => [item.appPort, item.databasePort]).filter(Boolean));
    const appPort = await choosePort(options.port ?? config.ports.appStart, reserved, options.port !== undefined, options.offline);
    reserved.add(appPort);
    const database = options.noDatabase ? false : config.database.enabled;
    if (!database && options.databasePort !== undefined) throw new Error('--db-port cannot be used when the database is disabled.');
    const databasePort = database ? await choosePort(options.databasePort ?? config.ports.databaseStart, reserved, options.databasePort !== undefined, options.offline) : null;
    const uuid = crypto.randomUUID();
    const workspace = {
      version: 1, id: uuid, name, branch, base, root: ctx.root, worktree, runtime,
      project: `aw-${ctx.id}-${name}`, appPort, databasePort, database,
      command: config.app.command, readyTimeoutSeconds: config.app.readyTimeoutSeconds,
      password: crypto.randomBytes(24).toString('base64url'),
      token: crypto.randomBytes(24).toString('base64url'),
      createdAt: new Date().toISOString(),
    };
    let added = false;
    await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
    try {
      if (database) await writeCompose(workspace);
      await fs.mkdir(path.dirname(worktree), { recursive: true });
      await run('git', ['worktree', 'add', '-b', branch, worktree, base], { cwd: ctx.root, timeout: 60_000 });
      added = true;
      await writeJson(path.join(runtime, 'workspace.json'), workspace);
      return publicRecord(workspace);
    } catch (error) {
      if (added) {
        try {
          await run('git', ['worktree', 'remove', worktree], { cwd: ctx.root });
          await run('git', ['branch', '-d', branch], { cwd: ctx.root });
        } catch { error.message += `\nA partial worktree may remain at ${worktree}; inspect it with git worktree list.`; }
      }
      await fs.rm(runtime, { recursive: true, force: true });
      throw error;
    }
  });
}

async function startApp(workspace) {
  const running = await supervisor(workspace);
  if (running?.stopping) throw new Error('The app is still stopping. Retry in a few seconds.');
  let spawnError;
  if (!running?.running) {
    if (!await portAvailable(workspace.appPort)) throw new Error(`App port ${workspace.appPort} is occupied. Stop the other process before running aw up.`);
    await fs.rm(path.join(workspace.runtime, 'last-exit.json'), { force: true });
    const log = await fs.open(path.join(workspace.runtime, 'app.log'), 'a', 0o600);
    const child = spawn(process.execPath, [runnerPath, path.join(workspace.runtime, 'workspace.json')], {
      cwd: workspace.worktree, detached: true, stdio: ['ignore', log.fd, log.fd], env: process.env,
    });
    child.once('error', error => { spawnError = error; });
    child.unref();
    await log.close();
  }
  const deadline = Date.now() + workspace.readyTimeoutSeconds * 1000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const status = await supervisor(workspace);
    if (status?.running && await portListening(workspace.appPort)) return;
    const exit = await readJson(path.join(workspace.runtime, 'last-exit.json'), null);
    if (exit) throw new Error(`App exited before becoming ready (${exit.error || exit.signal || `code ${exit.code}`}). Run aw logs ${workspace.name}. The database, if started, is preserved.`);
    await delay(100);
  }
  throw new Error(`App did not listen on port ${workspace.appPort} within ${workspace.readyTimeoutSeconds}s. It may still be starting. Check aw logs ${workspace.name}; the command must honor PORT and remain in the foreground. Run aw stop ${workspace.name} to stop it.`);
}

export async function up(ctx, name) {
  return withLock(async () => {
    const workspace = await loadWorkspace(ctx, name);
    if (!await exists(workspace.worktree)) throw new Error(`Worktree is missing: ${workspace.worktree}`);
    if (workspace.database) await compose(workspace, ['up', '-d', '--wait', '--wait-timeout', '60', 'db'], 180_000);
    await startApp(workspace);
    return publicRecord(workspace);
  });
}

async function stopApp(workspace) {
  if (!await supervisor(workspace)) return;
  if (!await supervisor(workspace, '/stop')) throw new Error('Could not contact the app supervisor to stop it. No saved PID was killed.');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!await supervisor(workspace)) return;
    await delay(100);
  }
  throw new Error('App supervisor did not finish stopping. Inspect the workspace log before retrying.');
}

export async function stop(ctx, name) {
  return withLock(async () => {
    const workspace = await loadWorkspace(ctx, name);
    await stopApp(workspace);
    if (workspace.database) await compose(workspace, ['stop', '--timeout', '10'], 30_000);
    return publicRecord(workspace);
  });
}

export async function remove(ctx, name, { yes = false, force = false } = {}) {
  return withLock(async () => {
    const workspace = await loadWorkspace(ctx, name);
    if (!yes) throw new Error(`Removal deletes ${workspace.worktree} and its local database volume. Re-run with --yes. The Git branch is retained.`);
    if (await exists(workspace.worktree)) {
      const dirty = await run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: workspace.worktree });
      if (dirty && !force) throw new Error(`Worktree ${name} has uncommitted or untracked files. Commit/stash them first, or explicitly use --force to discard them.`);
    }
    await stopApp(workspace);
    // down --volumes is scoped to this exact Compose project; other projects are untouched.
    if (workspace.database) await compose(workspace, ['down', '--volumes', '--timeout', '10'], 30_000);
    await run('git', ['worktree', 'remove', ...(force || !await exists(workspace.worktree) ? ['--force'] : []), workspace.worktree], { cwd: ctx.root, timeout: 30_000 });
    await fs.rm(workspace.runtime, { recursive: true, force: true });
    return { name, branch: workspace.branch, removed: true };
  });
}

export async function list(ctx) {
  return Promise.all((await records(ctx)).map(async workspace => ({
    ...publicRecord(workspace), app: (await supervisor(workspace))?.running ? 'running' : 'stopped',
  })));
}

export async function status(ctx, name) {
  const workspace = await loadWorkspace(ctx, name);
  const [app, database, lastExit] = await Promise.all([
    supervisor(workspace), databaseStatus(workspace), readJson(path.join(workspace.runtime, 'last-exit.json'), null),
  ]);
  return {
    ...publicRecord(workspace), app: app?.running ? (await portListening(workspace.appPort) ? 'listening' : 'starting') : 'stopped',
    databaseStatus: database, process: app, lastExit,
  };
}

export async function executeIn(ctx, name, command) {
  if (!command.length) throw new Error('Supply a command after --, e.g. aw exec feature -- npm install.');
  const workspace = await loadWorkspace(ctx, name);
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { cwd: workspace.worktree, env: environment(workspace), stdio: 'inherit' });
    const forward = signal => { try { child.kill(signal); } catch {} };
    const interrupt = () => forward('SIGINT');
    const terminate = () => forward('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => { cleanup(); resolve(code ?? (signal === 'SIGINT' ? 130 : 143)); });
  });
}

export async function logs(ctx, name, lines = 50) {
  const workspace = await loadWorkspace(ctx, name);
  const file = path.join(workspace.runtime, 'app.log');
  if (!await exists(file)) return 'No app log yet. Run aw up first.';
  // Read at most the final 1 MiB rather than loading an indefinitely growing log.
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
    await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } finally { await handle.close(); }
}
