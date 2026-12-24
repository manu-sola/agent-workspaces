import { promises as fs } from 'node:fs';
import path from 'node:path';
import { exists, hash, readJson, run, stateHome } from './system.js';

export const CONFIG = '.agent-workspaces.json';
export const DATABASE_ENV_KEYS = ['DATABASE_URL', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', 'PGOPTIONS', 'PGSSLMODE'];

export async function context(cwd = process.cwd()) {
  if (process.platform === 'win32') throw new Error('This MVP supports macOS and Linux. On Windows, use WSL.');
  let common;
  try { common = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd }); }
  catch { throw new Error('Run this command inside a Git repository.'); }
  common = await fs.realpath(common);
  const listing = await run('git', ['worktree', 'list', '--porcelain', '-z'], { cwd });
  const first = listing.split('\0').find(field => field.startsWith('worktree '));
  if (!first || listing.split('\0').includes('bare')) throw new Error('A non-bare repository with a main worktree is required.');
  const root = first.slice('worktree '.length);
  const id = hash(common);
  return { root, common, id, directory: path.join(stateHome(), 'repos', id), configFile: path.join(root, CONFIG) };
}

export function validateConfig(config) {
  if (config.version !== 1) throw new Error('Configuration version must be 1.');
  if (!Array.isArray(config.app?.command) || !config.app.command.length || config.app.command.some(arg => typeof arg !== 'string' || !arg.length || arg.includes('\0'))) {
    throw new Error('app.command must be a nonempty array of command arguments, e.g. ["npm", "run", "dev"].');
  }
  for (const key of ['appStart', 'databaseStart']) {
    if (!Number.isInteger(config.ports?.[key]) || config.ports[key] < 1024 || config.ports[key] > 65535) throw new Error(`ports.${key} must be an integer between 1024 and 65535.`);
  }
  if (typeof config.workspaceDirectory !== 'string' || !config.workspaceDirectory.length || config.workspaceDirectory.includes('\0')) throw new Error('workspaceDirectory must be a path.');
  if (typeof config.database?.enabled !== 'boolean') throw new Error('database.enabled must be true or false.');
  if (!Number.isInteger(config.app.readyTimeoutSeconds) || config.app.readyTimeoutSeconds < 1 || config.app.readyTimeoutSeconds > 300) throw new Error('app.readyTimeoutSeconds must be between 1 and 300.');
  return config;
}

export async function configFor(ctx) {
  if (!await exists(ctx.configFile)) throw new Error(`Missing ${CONFIG}. Run aw init first.`);
  return validateConfig(await readJson(ctx.configFile));
}

export async function initialize(ctx, { noDatabase = false, command } = {}) {
  if (await exists(ctx.configFile)) throw new Error(`${ctx.configFile} already exists; edit it directly.`);
  let manifest = {};
  if (await exists(path.join(ctx.root, 'package.json'))) manifest = await readJson(path.join(ctx.root, 'package.json'));
  const manager = await exists(path.join(ctx.root, 'pnpm-lock.yaml')) ? 'pnpm' : await exists(path.join(ctx.root, 'yarn.lock')) ? 'yarn' : 'npm';
  const inferred = manifest.scripts?.dev ? [manager, 'run', 'dev'] : manifest.scripts?.start ? [manager, 'run', 'start'] : ['node', 'server.js'];
  const config = {
    version: 1,
    workspaceDirectory: `../${path.basename(ctx.root)}.workspaces`,
    app: { command: command?.length ? command : inferred, readyTimeoutSeconds: 30 },
    database: { enabled: !noDatabase },
    ports: { appStart: 3100, databaseStart: 55432 },
  };
  validateConfig(config);
  await fs.writeFile(ctx.configFile, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  return config;
}

export function validateName(name) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name || '')) throw new Error('Workspace names must be 1–40 lowercase letters, digits, or hyphens, starting with a letter or digit.');
  return name;
}

export async function records(ctx) {
  let directories;
  try { directories = await fs.readdir(ctx.directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const result = [];
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const record = await readJson(path.join(ctx.directory, directory.name, 'workspace.json'), null);
    if (record) result.push(record);
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export async function allRecords() {
  const repos = path.join(stateHome(), 'repos');
  let entries;
  try { entries = await fs.readdir(repos, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const result = [];
  for (const entry of entries) {
    if (entry.isDirectory()) result.push(...await records({ directory: path.join(repos, entry.name) }));
  }
  return result;
}

export async function loadWorkspace(ctx, name) {
  validateName(name);
  const workspace = await readJson(path.join(ctx.directory, name, 'workspace.json'), null);
  if (!workspace) throw new Error(`Workspace "${name}" does not exist. Run aw list.`);
  return workspace;
}

export function environment(workspace) {
  const env = { ...process.env, PORT: String(workspace.appPort), HOST: '127.0.0.1', AW_WORKSPACE: workspace.name, AW_WORKTREE: workspace.worktree };
  // Never accidentally inherit a parent's production database connection.
  for (const key of DATABASE_ENV_KEYS) delete env[key];
  if (workspace.database) Object.assign(env, {
    DATABASE_URL: `postgresql://aw:${workspace.password}@127.0.0.1:${workspace.databasePort}/app`,
    PGHOST: '127.0.0.1', PGPORT: String(workspace.databasePort), PGUSER: 'aw', PGPASSWORD: workspace.password, PGDATABASE: 'app', PGSSLMODE: 'disable',
  });
  return env;
}

export function publicRecord(workspace) {
  const { name, branch, base, worktree, appPort, databasePort, database, createdAt } = workspace;
  return { name, branch, base, worktree, appPort, databasePort, database, createdAt, url: `http://127.0.0.1:${appPort}` };
}
