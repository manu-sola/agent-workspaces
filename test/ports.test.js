import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { choosePort, portAvailable } from '../src/system.js';

test('offline allocation skips reservations and rejects invalid or duplicate explicit ports', async () => {
  assert.equal(await choosePort(3100, new Set([3100, 3101]), false, true), 3102);
  await assert.rejects(choosePort(3100, new Set([3100]), true, true), /occupied or reserved/);
  for (const port of [0, -1, 1023, 65536, 2.2, NaN]) await assert.rejects(choosePort(port, new Set(), false, true), /between 1024 and 65535/);
});

test('host permission denial is reported rather than mistaken for an occupied port', async t => {
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter();
    server.listen = () => queueMicrotask(() => server.emit('error', Object.assign(new Error('denied'), { code: 'EPERM' })));
    return server;
  });
  await assert.rejects(portAvailable(3100), /EPERM.*--offline/);
});

test('an occupied host port is skipped during automatic allocation', async t => {
  t.mock.method(net, 'createServer', () => {
    const server = new EventEmitter();
    server.listen = ({ port }, callback) => queueMicrotask(() => port === 3100 ? server.emit('error', { code: 'EADDRINUSE' }) : callback());
    server.close = callback => callback();
    return server;
  });
  assert.equal(await choosePort(3100, new Set()), 3101);
});
