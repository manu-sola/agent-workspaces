import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { fixture, projectRoot } from './helpers.js';
import { supervisor, delay, readJson } from '../src/system.js';

async function eventually(fn, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw new Error('Timed out waiting for supervised process.');
}

async function launch(f, name) {
  const metadata = await f.metadata(name);
  const child = spawn(process.execPath, [path.join(projectRoot, 'src/runner.js'), path.join(metadata.runtime, 'workspace.json')], { cwd: f.root, env: f.env, stdio: 'ignore' });
  const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  return { metadata, child, exited };
}

test('supervisors manage two real background apps without network access', async t => {
  const f = await fixture({ app: "import {writeFileSync} from 'node:fs'; console.log('started', process.env.AW_WORKSPACE); setInterval(()=>{},1000); process.on('SIGTERM',()=>{writeFileSync('stopped.txt','yes'); process.exit(0);});\n" });
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db']);
  await f.cli(['create', 'alpha', '--offline']);
  await f.cli(['create', 'beta', '--offline']);
  const a = await launch(f, 'alpha');
  const b = await launch(f, 'beta');
  t.after(() => { if (a.child.exitCode === null) a.child.kill('SIGTERM'); if (b.child.exitCode === null) b.child.kill('SIGTERM'); });
  await eventually(async () => (await supervisor(a.metadata))?.running);
  await eventually(async () => (await supervisor(b.metadata))?.running);
  await eventually(async () => (await f.cli(['logs', 'alpha'])).includes('started alpha'));
  const items = JSON.parse(await f.cli(['list', '--json']));
  assert(items.every(item => item.app === 'running'));
  await f.cli(['stop', 'alpha']);
  await a.exited;
  assert.equal(await supervisor(a.metadata), null);
  assert.equal((await supervisor(b.metadata)).running, true);
  assert.equal(await fs.readFile(path.join(a.metadata.worktree, 'stopped.txt'), 'utf8'), 'yes');
  await f.cli(['stop', 'beta']);
  await b.exited;
});

test('supervisor records an immediate command failure', async t => {
  const f = await fixture({ app: "console.error('intentional failure'); process.exit(7);\n" });
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db', '--', 'node', 'server.js']);
  await f.cli(['create', 'crash', '--offline']);
  const runner = await launch(f, 'crash');
  await runner.exited;
  const exit = await readJson(path.join(runner.metadata.runtime, 'last-exit.json'));
  assert.equal(exit.code, 7);
  assert.match(await f.cli(['logs', 'crash']), /intentional failure/);
  assert.equal(await supervisor(runner.metadata), null);
});

test('stopping waits for and kills a descendant when its wrapper exits first', { timeout: 20_000 }, async t => {
  const descendant = "const fs=require('node:fs'); process.on('SIGTERM',()=>{}); fs.writeFileSync('descendant.pid',String(process.pid)); setInterval(()=>fs.writeFileSync('pulse.txt',String(Date.now())),30);";
  const f = await fixture({ app: `import {spawn} from 'node:child_process'; spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'inherit'}); process.on('SIGTERM',()=>process.exit(0));\n` });
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db', '--', 'node', 'server.js']);
  await f.cli(['create', 'wrapper', '--offline']);
  const runner = await launch(f, 'wrapper');
  let descendantPid;
  t.after(() => {
    if (runner.child.exitCode === null) runner.child.kill('SIGTERM');
    if (descendantPid) { try { process.kill(descendantPid, 'SIGKILL'); } catch {} }
  });
  const pidFile = path.join(runner.metadata.worktree, 'descendant.pid');
  const pulseFile = path.join(runner.metadata.worktree, 'pulse.txt');
  await eventually(async () => { try { descendantPid = Number(await fs.readFile(pidFile, 'utf8')); return await fs.readFile(pulseFile, 'utf8'); } catch { return false; } });
  const began = Date.now();
  await f.cli(['stop', 'wrapper']);
  await runner.exited;
  assert(Date.now() - began >= 4500, 'stop must keep supervising the child until forced termination');
  await delay(100);
  const pulse = await fs.readFile(pulseFile, 'utf8');
  await delay(150);
  assert.equal(await fs.readFile(pulseFile, 'utf8'), pulse, 'descendant must no longer execute');
  assert.equal(await supervisor(runner.metadata), null);
});

test('supervisor records missing executables without an unhandled error', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init', '--no-db', '--', 'aw-deliberately-missing-executable']);
  await f.cli(['create', 'missing', '--offline']);
  const runner = await launch(f, 'missing');
  await runner.exited;
  const exit = await readJson(path.join(runner.metadata.runtime, 'last-exit.json'));
  assert.match(exit.error, /ENOENT/);
});
