import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { compose } from '../src/docker.js';

test('real Postgres containers isolate records and persist data across stop/up', { skip: process.env.AW_TEST_DOCKER !== '1', timeout: 300_000 }, async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  await f.cli(['init']);
  await f.cli(['create', 'first', '--start']);
  await f.cli(['create', 'second', '--start']);
  const first = await f.metadata('first');
  const second = await f.metadata('second');
  const sql = (item, statement) => compose(item, ['exec', '-T', 'db', 'psql', '-U', 'aw', '-d', 'app', '-v', 'ON_ERROR_STOP=1', '-Atc', statement]);
  await sql(first, "CREATE TABLE marker(value text); INSERT INTO marker VALUES ('only-first');");
  assert.equal(await sql(second, "SELECT to_regclass('public.marker') IS NULL;"), 't');
  await f.cli(['stop', 'first']);
  await f.cli(['up', 'first']);
  assert.equal(await sql(first, 'SELECT value FROM marker;'), 'only-first');
  await f.cli(['remove', 'first', '--yes']);
  assert.equal(await sql(second, 'SELECT 42;'), '42');
});
