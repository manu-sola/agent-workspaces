import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';

const exec = promisify(execFile);
export const projectRoot = fileURLToPath(new URL('..', import.meta.url));
export const executable = path.join(projectRoot, 'bin/aw.js');
export const listenerRestriction = await new Promise(resolve => {
  const server = net.createServer();
  server.once('error', error => resolve(`Local TCP listeners are unavailable: ${error.code}`));
  server.listen(0, '127.0.0.1', () => server.close(() => resolve(false)));
});

export async function fixture({ fakeDocker = false, app } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-test-'));
  const root = path.join(base, 'project with spaces');
  const home = path.join(base, 'state');
  await fs.mkdir(root);
  await fs.cp(path.join(projectRoot, 'examples/node-app'), root, { recursive: true });
  if (app) await fs.writeFile(path.join(root, 'server.js'), app);
  const env = { ...process.env, AW_HOME: home };
  // Discard inherited debugging and deliberately poison inherited PG variables.
  delete env.AW_DEBUG;
  env.DATABASE_URL = 'postgresql://production.invalid/should-never-be-inherited';
  env.PGSERVICE = 'production';
  env.PGHOSTADDR = '203.0.113.1';
  const git = (...args) => exec('git', args, { cwd: root, env, encoding: 'utf8' });
  await git('init', '-q');
  await git('config', 'user.name', 'Workspace Tests');
  await git('config', 'user.email', 'workspace-tests@example.invalid');
  await git('add', '.');
  await git('commit', '-qm', 'Fixture');
  const dockerLog = path.join(base, 'docker-calls.jsonl');
  if (fakeDocker) {
    const bin = path.join(base, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.appendFileSync(process.env.MOCK_DOCKER_LOG, JSON.stringify(args) + '\\n');\nif (process.env.MOCK_DOCKER_FAIL === '1' && args.includes('up')) { console.error('Test daemon unavailable'); process.exit(1); }\nif (args.includes('ps')) console.log(JSON.stringify({Service:'db',State:'running',Health:'healthy'}));\n`, { mode: 0o755 });
    env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    env.MOCK_DOCKER_LOG = dockerLog;
  }
  async function cli(args, { cwd = root, extraEnv = {}, success = true } = {}) {
    try {
      const result = await exec(process.execPath, [executable, ...args], { cwd, env: { ...env, ...extraEnv }, timeout: 200_000, encoding: 'utf8' });
      if (!success) throw new Error(`Expected failure: ${args.join(' ')}\n${result.stdout}`);
      return result.stdout.trim();
    } catch (error) {
      if (!success && typeof error.code === 'number') return error;
      throw error;
    }
  }
  async function metadata(name) {
    const ids = await fs.readdir(path.join(home, 'repos'));
    return JSON.parse(await fs.readFile(path.join(home, 'repos', ids[0], name, 'workspace.json'), 'utf8'));
  }
  async function cleanup() {
    // Retain normal CLI protections in tests: every fixture owns its entire repo.
    try {
      const items = JSON.parse(await cli(['list', '--json']));
      for (const item of items) await cli(['remove', item.name, '--yes', '--force']);
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  }
  return { base, root, home, env, git, cli, metadata, cleanup, dockerLog };
}
