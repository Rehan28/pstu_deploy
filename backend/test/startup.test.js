import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import db from '../db/odm.js';
import connectDB, { mysqlConfig, connectionTargets } from '../config/db.js';

const DB_VARS = [
  'DATABASE_URL', 'MYSQL_URL', 'DB_HOST', 'MYSQL_HOST', 'DB_PORT', 'MYSQL_PORT', 'DB_USER', 'DB_USERNAME',
  'MYSQL_USER', 'DB_PASSWORD', 'DB_PASS', 'MYSQL_PASSWORD', 'DB_NAME', 'DB_DATABASE', 'MYSQL_DATABASE', 'DB_SOCKET', 'MYSQL_SOCKET',
];

function isolateEnv(t) {
  const saved = Object.fromEntries(DB_VARS.map((k) => [k, process.env[k]]));
  for (const k of DB_VARS) delete process.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
}

const noDbEnv = Object.fromEntries(DB_VARS.map((k) => [k, '']));

test('configuration is required before connecting', async (t) => {
  isolateEnv(t);
  const connect = t.mock.method(db, 'connect', async () => {});
  await assert.rejects(connectDB(), /MySQL settings are required/);
  process.env.DB_NAME = '   ';
  process.env.DB_USER = 'u';
  await assert.rejects(connectDB(), /MySQL settings are required/);
  assert.equal(connect.mock.callCount(), 0);
});

test('reads a URL or separate variables from the current environment', (t) => {
  isolateEnv(t);
  process.env.DB_NAME = ' inv ';
  process.env.DB_USER = 'u';
  process.env.DB_PASSWORD = 'p';
  assert.deepEqual(mysqlConfig(), { host: 'localhost', port: 3306, user: 'u', password: 'p', database: 'inv' });
  process.env.MYSQL_HOST = 'db.example.test';
  process.env.DB_PORT = '3307';
  assert.equal(mysqlConfig().host, 'db.example.test');
  assert.equal(mysqlConfig().port, 3307);
  process.env.DATABASE_URL = ' mysql://u:p@h:3306/inv ';
  assert.equal(mysqlConfig(), 'mysql://u:p@h:3306/inv');
});

test('driver failures are reported by code only', async (t) => {
  isolateEnv(t);
  process.env.DATABASE_URL = 'mysql://user:secret-password@localhost/inv';
  const connect = t.mock.method(db, 'connect', async () => {
    const err = new Error("Access denied for user 'user'@'localhost' (using password: YES) secret-password");
    err.code = 'ER_ACCESS_DENIED_ERROR';
    err.errno = 1045;
    throw err;
  });
  await assert.rejects(connectDB(), (error) => {
    assert.match(error.message, /MySQL connection failed \(DATABASE_URL: ER_ACCESS_DENIED_ERROR \/ 1045\)/);
    assert.doesNotMatch(error.message, /secret-password|Access denied/);
    return true;
  });
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(connect.mock.calls[0].arguments[0], 'mysql://user:secret-password@localhost/inv');
});

test('local hosts try the socket, then 127.0.0.1; remote hosts are used as given', (t) => {
  isolateEnv(t);
  const base = { host: 'localhost', port: 3306, user: 'u', password: 'p', database: 'd' };
  const labels = (cfg, exists) => connectionTargets(cfg, exists).map((x) => x.label);
  assert.deepEqual(labels(base, (p) => p === '/var/lib/mysql/mysql.sock'), ['socket /var/lib/mysql/mysql.sock', '127.0.0.1:3306']);
  assert.deepEqual(labels(base, () => false), ['127.0.0.1:3306']);
  assert.equal(connectionTargets(base, () => false)[0].config.host, '127.0.0.1');
  assert.deepEqual(labels({ ...base, host: 'db.example.test' }, () => true), ['db.example.test:3306']);
  process.env.DB_SOCKET = '/custom.sock';
  assert.deepEqual(labels(base, () => false), ['socket /custom.sock']);
});

test('connection tries each local target and stops on credential errors', async (t) => {
  isolateEnv(t);
  Object.assign(process.env, { DB_NAME: 'd', DB_USER: 'u', DB_PASSWORD: 'p' });
  const tried = [];
  t.mock.method(db, 'connect', async (cfg) => {
    tried.push(cfg.socketPath || cfg.host);
    const err = new Error('nope');
    err.code = cfg.host === '127.0.0.1' ? 'ER_ACCESS_DENIED_ERROR' : 'ECONNREFUSED';
    throw err;
  });
  await assert.rejects(connectDB(), /127\.0\.0\.1:3306: ER_ACCESS_DENIED_ERROR/);
  assert.equal(tried.at(-1), '127.0.0.1');
});

test('missing configuration exits startup without listening or scheduling jobs', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ...noDbEnv, DOTENV_CONFIG_PATH: '__nonexistent_test_env__' },
  });
  let output = '';
  child.stdout.on('data', (data) => output += data);
  child.stderr.on('data', (data) => output += data);
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(code, 1);
  assert.match(output, /MySQL settings are required/);
  assert.doesNotMatch(output, /Server running|Verification job started/);
});

test('startup waits for the database and health tracks connection loss', { timeout: 15000 }, async (t) => {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import db, { MemoryStore } from './db/odm.js';
    import express from 'express';
    import cron from 'node-cron';
    import assert from 'node:assert/strict';
    let connected = false;
    const realConnect = db.connect;
    db.connect = async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      await realConnect({ store: new MemoryStore() });
      connected = true;
    };
    cron.schedule = () => { assert.equal(connected, true); };
    const listen = express.application.listen;
    express.application.listen = function () {
      assert.equal(connected, true);
      const server = listen.call(this, 0, '127.0.0.1', () => {
        process.send({ port: server.address().port });
      });
      return server;
    };
    process.on('message', () => {
      db.connection.readyState = 0;
      process.send({ disconnected: true });
    });
    await import('./server.js');
  `], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ...noDbEnv, DATABASE_URL: 'mysql://u:p@localhost/test', DOTENV_CONFIG_PATH: '__nonexistent_test_env__' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => child.kill());
  const [message] = await once(child, 'message');
  const url = `http://127.0.0.1:${message.port}/api/health`;
  let response = await fetch(url);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', db: 'connected' });
  const disconnected = once(child, 'message');
  child.send('disconnect');
  await disconnected;
  response = await fetch(url);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable', db: 'disconnected' });
});
