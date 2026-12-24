import { parseArgs } from 'node:util';
import { context, DATABASE_ENV_KEYS, environment, initialize, loadWorkspace } from './project.js';
import { run } from './system.js';
import * as workspace from './workspaces.js';

const HELP = `aw — isolated local environments for parallel coding agents

Usage:
  aw init [--no-db] [-- <app command> ...]   Write project configuration
  aw create <name> [--base <ref>] [--start] Create a branch and worktree
                   [--port <port>] [--db-port <port>] [--no-db] [--offline]
  aw up <name>                            Start Postgres and the app
  aw stop <name>                          Stop services, preserve data
  aw list                                 List workspaces and app processes
  aw status <name>                         Inspect app and database status
  aw exec <name> -- <command> ...           Run with workspace environment
  aw env <name>                            Print environment (includes credentials)
  aw path <name>                           Print the worktree path
  aw logs <name> [--lines <number>]         Print the app's recent log
  aw remove <name> --yes [--force]          Delete worktree and DB; retain branch
  aw doctor                               Check local prerequisites

Options:
  --json       Machine-readable output for supported commands
  --help       Show this help
  --version    Show version
  --offline    Reserve ports without checking host listeners (create only)

Run inside a Git repository. AW_HOME overrides the private local state directory.
App commands must honor PORT and HOST and stay in the foreground.
Workspaces isolate development state; they are not security sandboxes.
`;

const optionDefinitions = {
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }, json: { type: 'boolean' },
  'no-db': { type: 'boolean' }, base: { type: 'string' }, start: { type: 'boolean' },
  port: { type: 'string' }, 'db-port': { type: 'string' }, yes: { type: 'boolean' }, force: { type: 'boolean' }, lines: { type: 'string' }, offline: { type: 'boolean' },
};

function numberFlag(value, name) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer.`);
  return Number(value);
}

function output(value, json, format) {
  console.log(json ? JSON.stringify(value, null, 2) : format(value));
}

function description(item) {
  return `${item.name}  ${item.url}\n  Branch: ${item.branch}\n  Worktree: ${item.worktree}\n  Postgres: ${item.database ? `127.0.0.1:${item.databasePort}` : 'disabled'}`;
}

async function doctor() {
  const checks = [{ name: 'Node.js', ok: Number(process.versions.node.split('.')[0]) >= 22, detail: process.version }];
  for (const [name, command, args] of [
    ['Git', 'git', ['--version']],
    ['Docker Compose', 'docker', ['compose', 'version']],
    ['Docker daemon', 'docker', ['info', '--format', '{{.ServerVersion}}']],
  ]) {
    try { checks.push({ name, ok: true, detail: await run(command, args, { timeout: 5000 }) }); }
    catch (error) { checks.push({ name, ok: false, detail: error.message }); }
  }
  return checks;
}

export async function main(args) {
  const separator = args.indexOf('--');
  const trailing = separator >= 0 ? args.slice(separator + 1) : [];
  const { values, positionals } = parseArgs({ args: separator >= 0 ? args.slice(0, separator) : args, options: optionDefinitions, allowPositionals: true });
  if (values.version) { console.log('0.1.0'); return 0; }
  if (values.help || !positionals.length) { console.log(HELP); return 0; }
  const [command, name, ...extra] = positionals;
  const allowed = {
    init: ['no-db'], create: ['base', 'start', 'port', 'db-port', 'no-db', 'offline'],
    up: [], stop: [], list: [], status: [], exec: [], env: [], path: [], logs: ['lines'], remove: ['yes', 'force'], doctor: [],
  };
  if (!Object.hasOwn(allowed, command)) throw new Error(`Unknown command "${command}". Run aw --help.`);
  for (const flag of Object.keys(values)) {
    if (!['json', 'help', 'version', ...allowed[command]].includes(flag)) throw new Error(`--${flag} is not supported by ${command}.`);
  }
  const needsName = !['init', 'list', 'doctor'].includes(command);
  if (extra.length || (!needsName && name)) throw new Error(`Unexpected arguments for ${command}.`);
  if (needsName && !name) throw new Error(`${command} requires a workspace name.`);
  if (trailing.length && !['init', 'exec'].includes(command)) throw new Error(`Arguments after -- are only supported by init and exec.`);
  if (values.json && ['exec', 'path', 'logs'].includes(command)) throw new Error(`--json is not supported by ${command}.`);
  if (command === 'doctor') {
    const checks = await doctor();
    output(checks, values.json, entries => entries.map(check => `${check.ok ? 'OK' : 'FAIL'}  ${check.name}: ${check.detail}`).join('\n'));
    return checks.every(check => check.ok) ? 0 : 1;
  }
  const ctx = await context();
  switch (command) {
    case 'init': {
      const config = await initialize(ctx, { noDatabase: values['no-db'], command: trailing });
      output({ path: ctx.configFile, config }, values.json, result => `Created ${result.path}\nApp command: ${config.app.command.join(' ')}\nCommit the config if you want to share it. Then run aw create <name>.`);
      break;
    }
    case 'create': {
      if (values.offline && values.start) throw new Error('--offline prepares a workspace only; run aw up later in a local terminal.');
      let item = await workspace.create(ctx, name, { base: values.base, port: numberFlag(values.port, '--port'), databasePort: numberFlag(values['db-port'], '--db-port'), noDatabase: values['no-db'], offline: values.offline });
      if (values.start) item = await workspace.up(ctx, name);
      output(item, values.json, result => `${description(result)}\n${values.start ? 'App is listening.' : `Install dependencies with aw exec ${name} -- npm install, then run aw up ${name}.`}`);
      break;
    }
    case 'up': output(await workspace.up(ctx, name), values.json, item => `${description(item)}\nApp is listening.`); break;
    case 'stop': output(await workspace.stop(ctx, name), values.json, item => `Stopped ${item.name}. Worktree and database data are preserved.`); break;
    case 'remove': output(await workspace.remove(ctx, name, values), values.json, item => `Removed ${item.name}. Git branch ${item.branch} is retained.`); break;
    case 'list': output(await workspace.list(ctx), values.json, items => items.length ? ['NAME                 APP        APP PORT   DB PORT   BRANCH', ...items.map(item => `${item.name.padEnd(20)} ${item.app.padEnd(10)} ${String(item.appPort).padEnd(10)} ${String(item.databasePort || '-').padEnd(9)} ${item.branch}`)].join('\n') : 'No workspaces. Run aw create <name>.'); break;
    case 'status': output(await workspace.status(ctx, name), values.json, item => `${description(item)}\n  App: ${item.app}\n  Database: ${item.databaseStatus}${item.lastExit ? `\n  Last exit: ${item.lastExit.error || item.lastExit.signal || item.lastExit.code}` : ''}`); break;
    case 'exec': return workspace.executeIn(ctx, name, trailing);
    case 'path': console.log((await loadWorkspace(ctx, name)).worktree); break;
    case 'env': {
      const env = environment(await loadWorkspace(ctx, name));
      const keys = ['PORT', 'HOST', 'AW_WORKSPACE', 'AW_WORKTREE', 'DATABASE_URL', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE'];
      const result = Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
      output(result, values.json, entries => [`unset ${DATABASE_ENV_KEYS.join(' ')}`, ...Object.entries(entries).map(([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'`)].join('\n'));
      break;
    }
    case 'logs': {
      const lines = numberFlag(values.lines, '--lines') ?? 50;
      if (lines < 1 || lines > 10000) throw new Error('--lines must be between 1 and 10000.');
      console.log(await workspace.logs(ctx, name, lines));
      break;
    }
  }
  return 0;
}
