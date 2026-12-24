import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixture, listenerRestriction } from './helpers.js';
import { portAvailable } from '../src/system.js';

test('offline worktrees isolate edits and clear inherited database settings in commands and shells', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  const alpha = JSON.parse(await f.cli(['create', 'alpha', '--offline', '--json']));
  const beta = JSON.parse(await f.cli(['create', 'beta', '--offline', '--json']));
  await fs.writeFile(path.join(alpha.worktree, 'only-alpha.txt'), 'independent change');
  await assert.rejects(fs.access(path.join(beta.worktree, 'only-alpha.txt')));
  await assert.rejects(fs.access(path.join(f.root, 'only-alpha.txt')));
  assert.equal(await f.cli(['exec', 'alpha', '--', 'git', 'branch', '--show-current']), 'aw/alpha');
  assert.equal(await f.cli(['exec', 'beta', '--', 'git', 'branch', '--show-current']), 'aw/beta');
  assert.equal(await f.cli(['path', 'beta'], { cwd: alpha.worktree }), beta.worktree);
  const inspect = 'console.log(JSON.stringify({url:process.env.DATABASE_URL,service:process.env.PGSERVICE,hostaddr:process.env.PGHOSTADDR,port:process.env.PORT,worktree:process.env.AW_WORKTREE}))';
  const expected = { port: String(alpha.appPort), worktree: alpha.worktree };
  assert.deepEqual(JSON.parse(await f.cli(['exec', 'alpha', '--', process.execPath, '-e', inspect])), expected);
  const exports = await f.cli(['env', 'alpha']);
  const { stdout } = await promisify(execFile)('sh', ['-c', `${exports}\nexec "$1" -e "$2"`, 'sh', process.execPath, inspect], { cwd: f.root, env: f.env });
  assert.deepEqual(JSON.parse(stdout), expected);
});

test('two real app processes have independent worktrees, ports, and lifecycles', { skip: listenerRestriction }, async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  await f.cli(['create', 'alpha', '--start']);
  await f.cli(['create', 'beta', '--start']);
  const items = JSON.parse(await f.cli(['list', '--json']));
  assert.equal(items.length, 2);
  assert.notEqual(items[0].appPort, items[1].appPort);
  assert(items.every(item => item.app === 'running'));
  assert(!JSON.stringify(items).includes('password'));
  assert(!JSON.stringify(items).includes('token'));
  const [alpha, beta] = items;
  assert.equal((await (await fetch(alpha.url)).json()).workspace, 'alpha');
  assert.equal((await (await fetch(beta.url)).json()).workspace, 'beta');
  assert.equal((await (await fetch(alpha.url)).json()).databaseConfigured, false);
  await fs.writeFile(path.join(alpha.worktree, 'only-alpha.txt'), 'private branch change');
  await assert.rejects(fs.access(path.join(beta.worktree, 'only-alpha.txt')));
  assert.equal(await f.cli(['path', 'beta'], { cwd: alpha.worktree }), beta.worktree);
  const environment = JSON.parse(await f.cli(['exec', 'alpha', '--', 'node', '-e', 'console.log(JSON.stringify({url:process.env.DATABASE_URL,service:process.env.PGSERVICE,hostaddr:process.env.PGHOSTADDR,port:process.env.PORT}))']));
  assert.deepEqual(environment, { port: String(alpha.appPort) });
  assert.match(await f.cli(['logs', 'alpha']), /Demo listening/);
  await f.cli(['stop', 'alpha']);
  assert.equal(await portAvailable(alpha.appPort), true);
  assert.equal((await (await fetch(beta.url)).json()).workspace, 'beta');
  await f.cli(['up', 'alpha']);
  assert.equal((await (await fetch(alpha.url)).json()).workspace, 'alpha');
  assert.equal(await fs.readFile(path.join(alpha.worktree, 'only-alpha.txt'), 'utf8'), 'private branch change');
});

test('cleanup requires confirmation, refuses dirty data, and retains committed branches', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  const item = JSON.parse(await f.cli(['create', 'keep-my-work', '--offline', '--json']));
  const noConfirmation = await f.cli(['remove', item.name], { success: false });
  assert.match(noConfirmation.stderr, /--yes/);
  await fs.writeFile(path.join(item.worktree, 'notes.txt'), 'do not lose this');
  const dirty = await f.cli(['remove', item.name, '--yes'], { success: false });
  assert.match(dirty.stderr, /uncommitted or untracked/);
  assert.equal(await fs.readFile(path.join(item.worktree, 'notes.txt'), 'utf8'), 'do not lose this');
  await f.cli(['exec', item.name, '--', 'git', 'add', 'notes.txt']);
  await f.cli(['exec', item.name, '--', 'git', 'commit', '-qm', 'Saved work']);
  await f.cli(['remove', item.name, '--yes']);
  assert.match((await f.git('show', `${item.branch}:notes.txt`)).stdout, /do not lose this/);
  const recreate = await f.cli(['create', item.name], { success: false });
  assert.match(recreate.stderr, /Branch .* already exists/);
});

test('database credentials and Docker lifecycle are isolated and cleanup is project scoped', async t => {
  const f = await fixture({ fakeDocker: true });
  t.after(() => f.cleanup());
  await f.cli(['init']);
  const alpha = JSON.parse(await f.cli(['create', 'alpha', '--offline', '--json']));
  const beta = JSON.parse(await f.cli(['create', 'beta', '--offline', '--json']));
  const a = await f.metadata('alpha');
  const b = await f.metadata('beta');
  assert.notEqual(a.databasePort, b.databasePort);
  assert.notEqual(a.password, b.password);
  assert.notEqual(a.project, b.project);
  assert.equal((await fs.stat(path.join(a.runtime, 'compose.yaml'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(a.runtime, 'workspace.json'))).mode & 0o777, 0o600);
  const yaml = await fs.readFile(path.join(a.runtime, 'compose.yaml'), 'utf8');
  assert(yaml.includes(`127.0.0.1:${a.databasePort}:5432`));
  const envA = JSON.parse(await f.cli(['env', 'alpha', '--json']));
  const envB = JSON.parse(await f.cli(['env', 'beta', '--json']));
  assert.notEqual(envA.DATABASE_URL, envB.DATABASE_URL);
  const inherited = JSON.parse(await f.cli(['exec', 'alpha', '--', 'node', '-e', 'console.log(JSON.stringify({port:process.env.PGPORT,service:process.env.PGSERVICE,hostaddr:process.env.PGHOSTADDR}))']));
  assert.deepEqual(inherited, { port: String(a.databasePort) });
  await f.cli(['stop', 'alpha']);
  let calls = (await fs.readFile(f.dockerLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert(!calls.some(call => call.includes('--volumes')));
  await fs.writeFile(path.join(beta.worktree, 'dirty.txt'), 'keep');
  await f.cli(['remove', 'beta', '--yes'], { success: false });
  calls = (await fs.readFile(f.dockerLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert(!calls.some(call => call.includes('down')));
  await f.cli(['remove', 'alpha', '--yes']);
  calls = (await fs.readFile(f.dockerLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const down = calls.filter(call => call.includes('down'));
  assert.equal(down.length, 1);
  assert(down[0].includes(a.project));
  assert(!down[0].includes(b.project));
  assert(down[0].includes('--volumes'));
  await fs.access(beta.worktree);
  assert.equal((JSON.parse(await f.cli(['list', '--json'])))[0].name, 'beta');
});

test('failed Docker startup preserves the worktree and does not launch the app', async t => {
  const f = await fixture({ fakeDocker: true });
  t.after(() => f.cleanup());
  await f.cli(['init']);
  const item = JSON.parse(await f.cli(['create', 'broken', '--offline', '--json']));
  const failure = await f.cli(['up', 'broken'], { extraEnv: { MOCK_DOCKER_FAIL: '1' }, success: false });
  assert.match(failure.stderr, /Test daemon unavailable/);
  assert.equal((JSON.parse(await f.cli(['list', '--json'])))[0].app, 'stopped');
  await fs.access(item.worktree);
  if (!listenerRestriction) {
    await f.cli(['up', 'broken']);
    assert.equal((await (await fetch(item.url)).json()).workspace, 'broken');
  }
});

test('invalid names, bases, occupied ports, and duplicate paths do not damage the repository', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  for (const name of ['../outside', 'UPPERCASE', 'has spaces', '-bad']) {
    await f.cli(['create', name, '--offline'], { success: false });
  }
  await f.cli(['create', 'bad-base', '--base', 'missing-ref'], { success: false });
  if (!listenerRestriction) {
    const listener = net.createServer();
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => listener.close(resolve)));
    await f.cli(['create', 'occupied', '--port', String(listener.address().port)], { success: false });
  }
  assert.deepEqual(JSON.parse(await f.cli(['list', '--json'])), []);
  assert.equal((await f.git('branch', '--list', 'aw/*')).stdout.trim(), '');
  const item = JSON.parse(await f.cli(['create', 'unique', '--offline', '--json']));
  await f.cli(['create', 'unique'], { success: false });
  assert.equal((JSON.parse(await f.cli(['list', '--json']))).length, 1);
  assert.match((await f.git('worktree', 'list')).stdout, /unique/);
  assert.equal((await f.cli(['path', 'unique'])), item.worktree);
});

test('concurrent workspace creation reserves different ports', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  const [a, b] = await Promise.all([
    f.cli(['create', 'first', '--offline', '--json']).then(JSON.parse),
    f.cli(['create', 'second', '--offline', '--json']).then(JSON.parse),
  ]);
  assert.notEqual(a.appPort, b.appPort);
});

test('a failed app command reports its exit and leaves inspectable logs and state', { skip: listenerRestriction }, async t => {
  const f = await fixture({ app: "console.error('intentional failure'); process.exit(7);\n" });
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db', '--', 'node', 'server.js']);
  await f.cli(['create', 'crash']);
  const failure = await f.cli(['up', 'crash'], { success: false });
  assert.match(failure.stderr, /code 7/);
  assert.match(await f.cli(['logs', 'crash']), /intentional failure/);
  const state = JSON.parse(await f.cli(['status', 'crash', '--json']));
  assert.equal(state.app, 'stopped');
  assert.equal(state.lastExit.code, 7);
});

test('unsupported flags and malformed configuration fail clearly', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  await f.cli(['list', '--force'], { success: false });
  await f.cli(['init', '--no-db'], { success: false });
  const configFile = path.join(f.root, '.agent-workspaces.json');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  config.app.command = 'npm run dev';
  await fs.writeFile(configFile, JSON.stringify(config));
  const failure = await f.cli(['create', 'bad-config'], { success: false });
  assert.match(failure.stderr, /array of command arguments/);
});
