// End-to-end checks of the real routes on the MySQL layer (in-memory store).
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import express from 'express';
import nodemailer from 'nodemailer';
import db, { MemoryStore } from '../db/odm.js';
import * as routes from '../routes/index.js';
import { blockchainRoutes } from '../block_page.js';
import ensureInitialAdmin from '../config/initialAdmin.js';
import { apiAuthGate, withApiPrefix } from '../middleware/authMiddleware.js';

let server;
let base;
let adminToken;
const sent = [];

before(async () => {
  process.env.JWT_SECRET = 'test-secret';
  nodemailer.createTransport = () => ({ sendMail: async (m) => { sent.push(m); return {}; } });
  await db.connect({ store: new MemoryStore() });
  const app = express();
  app.use(withApiPrefix);
  app.use(express.json());
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  app.use('/api', apiAuthGate);
  app.use('/api/departments', routes.departmentRoutes);
  app.use('/api/suppliers', routes.supplierRoutes);
  app.use('/api/items', routes.itemRoutes);
  app.use('/api/stockins', routes.stockInRoutes);
  app.use('/api/currentstockins', routes.CurrentStockInRoutes);
  app.use('/api/stockouts', routes.stockOutRoutes);
  app.use('/api/users', routes.userRoutes);
  app.use('/api/categories', routes.categoryRoutes);
  app.use('/api/reports', routes.reportRoutes);
  app.use('/api/blockchain', blockchainRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
  // First admin, as on a fresh server, then a token for the tests.
  process.env.ADMIN_EMAIL = ' admin@example.test ';
  process.env.ADMIN_PASSWORD = 'pw123456';
  await ensureInitialAdmin();
  delete process.env.ADMIN_EMAIL;
  delete process.env.ADMIN_PASSWORD;
  adminToken = (await call('POST', '/users/login', { email: 'admin@example.test', password: 'pw123456' }, null)).body.token;
});

after(() => server?.close());

async function call(method, path, body, token = adminToken) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('departments CRUD keeps Mongo-style _id responses', async () => {
  let r = await call('POST', '/departments/create', { name: 'CSE', code: 'C1', faculty: 'CSIT' });
  assert.equal(r.status, 201);
  const id = r.body._id ?? r.body.data?._id ?? r.body.department?._id;
  assert.match(id, /^[0-9a-f]{24}$/);
  r = await call('GET', '/departments/get');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 1);
  assert.equal(r.body[0].name, 'CSE');
  assert.ok(r.body[0].createdAt);
  r = await call('PUT', `/departments/update/${id}`, { name: 'CSE Dept' });
  assert.equal(r.body.name, 'CSE Dept');
  r = await call('GET', `/departments/get/${id}`);
  assert.equal(r.body.name, 'CSE Dept');
  r = await call('DELETE', `/departments/delete/${id}`);
  assert.equal(r.status, 200);
  r = await call('GET', `/departments/get/${id}`);
  assert.equal(r.status, 404);
});

test('first admin comes from ADMIN_EMAIL/ADMIN_PASSWORD, once', async (t) => {
  t.after(() => { delete process.env.ADMIN_EMAIL; delete process.env.ADMIN_PASSWORD; });
  assert.equal(await ensureInitialAdmin(), null); // no variables: nothing happens
  process.env.ADMIN_EMAIL = 'second@example.test';
  process.env.ADMIN_PASSWORD = 'pw';
  assert.equal(await ensureInitialAdmin(), null); // an admin exists: no second one
  const users = (await call('GET', '/users/get')).body;
  assert.deepEqual(users.map((u) => [u.email, u.role]), [['admin@example.test', 'admin']]);
});

test('every API route needs a login except health, login and password reset', async () => {
  assert.equal((await call('GET', '/health', null, null)).status, 200);
  for (const [method, path] of [['GET', '/departments/get'], ['GET', '/users/get'], ['POST', '/items/create'],
    ['DELETE', '/departments/delete/aaaaaaaaaaaaaaaaaaaaaaaa'], ['GET', '/blockchain/chain'], ['GET', '/stockins/get']]) {
    const r = await call(method, path, method === 'GET' ? undefined : {}, null);
    assert.equal(r.status, 401, `${method} ${path}`);
  }
  assert.equal((await call('GET', '/departments/get', null, 'forged.token.value')).status, 401);
  assert.equal((await call('POST', '/users/login', { email: 'nobody@example.test', password: 'x' }, null)).status, 400);
  assert.equal((await call('POST', '/users/request-password-otp', { email: 'nobody@example.test' }, null)).status, 404);
});

test('password hashes never appear in responses', async () => {
  const login = await call('POST', '/users/login', { email: 'admin@example.test', password: 'pw123456' }, null);
  assert.equal(login.body.user.password, undefined);
  assert.ok(login.body.user._id);
  for (const u of (await call('GET', '/users/get')).body) assert.equal(u.password, undefined);
  const id = login.body.user._id;
  assert.equal((await call('GET', `/users/get/${id}`)).body.password, undefined);
});

test('login works and only an admin can create users', async () => {
  let r = await call('POST', '/users/login', { email: 'admin@example.test', password: 'pw123456' }, null);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.token);
  r = await call('POST', '/users/login', { email: 'admin@example.test', password: 'wrong' }, null);
  assert.equal(r.status, 400);

  const staff = { name: 'Staff', email: 'staff@example.test', password: 'pw654321', role: 'staff', office_id: 'aaaaaaaaaaaaaaaaaaaaaaaa', phone_number: '01800000000' };
  r = await call('POST', '/users/create', staff, null);
  assert.equal(r.status, 401, 'no token');
  r = await call('POST', '/users/create', staff, 'not-a-real-token');
  assert.equal(r.status, 401, 'bad token');
  r = await call('POST', '/users/create', staff, adminToken);
  assert.equal(r.status, 201, JSON.stringify(r.body));

  r = await call('POST', '/users/login', { email: 'staff@example.test', password: 'pw654321' }, null);
  const staffToken = r.body.token;
  r = await call('POST', '/users/create', { ...staff, email: 'x@example.test', role: 'admin' }, staffToken);
  assert.equal(r.status, 403, 'non-admin token');
  const staffId = (await call('GET', '/users/get')).body.find((u) => u.role === 'staff')._id;
  assert.equal((await call('PUT', `/users/update/${staffId}`, { role: 'admin' }, staffToken)).status, 403);
  assert.equal((await call('DELETE', `/users/delete/${staffId}`, null, staffToken)).status, 403);
  assert.equal((await call('POST', '/blockchain/force-verify', {}, staffToken)).status, 403);
  // staff can still use ordinary routes
  assert.equal((await call('GET', '/items/get', null, staffToken)).status, 200);

  r = await call('GET', '/users/get');
  assert.equal(r.body.length, 2);
  assert.ok(r.body.every((u) => u.password === undefined));
});

test('stock in, duplicate invoice, item stats and blockchain chain', async () => {
  const user = (await call('GET', '/users/get')).body.find((u) => u.role === 'admin');
  const cat = (await call('POST', '/categories/create', { name: 'Stationery' })).body;
  const catId = cat._id ?? cat.data?._id ?? cat.category?._id;
  let r = await call('POST', '/items/create', { name: 'Pen', category_id: catId, unit: 'pcs' });
  const item = r.body._id ? r.body : r.body.data ?? r.body.item;
  r = await call('GET', `/categories/category/${item._id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('POST', '/suppliers/create', { name: 'ACME' });
  const supplier = r.body._id ? r.body : r.body.data ?? r.body.supplier;
  const dept = (await call('POST', '/departments/create', { name: 'EEE' })).body;
  const deptId = dept._id ?? dept.data?._id ?? dept.department?._id;

  const entry = {
    user_id: user._id, department_id: deptId, item_id: item._id, supplier_id: supplier._id,
    quantity: 10, unit_price: 5, total_price: 50, purchase_date: '2026-12-01', invoice_no: 'INV-100',
  };
  r = await call('POST', '/stockins/create', entry);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await call('POST', '/stockins/create', entry);
  assert.equal(r.status, 409);
  r = await call('POST', '/stockins/create', { ...entry, invoice_no: 'INV-101', quantity: 4 });
  assert.equal(r.status, 201);

  r = await call('GET', `/stockins/item/${item._id}`);
  assert.equal(r.body.length, 2);

  r = await call('GET', `/reports/${item._id}/stats`);
  assert.equal(r.status, 200);
  assert.equal(r.body.stock_in, 14);
  assert.equal(r.body.current_stock, 14);

  r = await call('GET', '/blockchain/chain/verify');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(JSON.stringify(r.body).includes('"isValid":true') || r.body.valid === true || r.body.isValid === true, true, JSON.stringify(r.body));
});

test('current stock create then increment uses findOne + save', async () => {
  const user = (await call('GET', '/users/get')).body.find((u) => u.role === 'admin');
  const item = (await call('GET', '/items/get')).body[0];
  const body = {
    user_id: user._id, department_id: 'd', item_id: item._id, supplier_id: 's',
    quantity: 3, unit_price: 2, total_price: 6, purchase_date: '2026-12-01', invoice_no: 'X',
  };
  let r = await call('POST', '/currentstockins/create', body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await call('POST', '/currentstockins/create', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.quantity, 6);
  assert.equal(r.body.data.total_price, 12);
});

test('OTP reset: five wrong codes use up the OTP', async () => {
  sent.length = 0;
  const email = 'admin@example.test';
  assert.equal((await call('POST', '/users/request-password-otp', { email }, null)).status, 200);
  const otp = sent.at(-1).text.match(/\d{6}/)[0];
  const wrong = otp === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) {
    assert.equal((await call('POST', '/users/verify-password-otp', { email, otp: wrong }, null)).body.message, 'Invalid OTP');
  }
  assert.match((await call('POST', '/users/verify-password-otp', { email, otp: wrong }, null)).body.message, /Too many/);
  // the real code no longer works either
  assert.equal((await call('POST', '/users/verify-password-otp', { email, otp }, null)).body.message, 'OTP not requested');
  assert.equal((await call('POST', '/users/update-password', { email, new_password: 'hacked' }, null)).status, 400);
});

test('routes answer with or without the /api prefix (host may strip it)', async () => {
  const root = base.replace(/\/api$/, '');
  const login = (path) => fetch(root + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'pw123456' }),
  });
  assert.equal((await login('/api/users/login')).status, 200);
  assert.equal((await login('/users/login')).status, 200); // still public without the prefix
  assert.equal((await fetch(root + '/health')).status, 200);
  assert.equal((await fetch(root + '/departments/get')).status, 401); // still guarded without the prefix
  const ok = await fetch(root + '/departments/get', { headers: { authorization: `Bearer ${adminToken}` } });
  assert.equal(ok.status, 200);
});

test('a failed welcome email still creates the user, and duplicates get 409', async () => {
  const original = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ sendMail: async () => { const e = new Error('Connection timeout'); e.code = 'ETIMEDOUT'; throw e; } });
  const quietError = console.error;
  console.error = () => {};
  try {
    const teacher = { name: 'Teacher', email: 'Teacher@Example.test', password: 'pw111111', role: 'teacher', department_id: 'bbbbbbbbbbbbbbbbbbbbbbbb', phone_number: '01700000000' };
    let r = await call('POST', '/users/create', teacher);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.emailSent, false);
    assert.equal(r.body.user.password, undefined);

    r = await call('POST', '/users/create', { ...teacher, email: 'teacher@example.test' });
    assert.equal(r.status, 409, JSON.stringify(r.body));

    r = await call('POST', '/users/create', { ...teacher, email: 'new@example.test', name: '' });
    assert.equal(r.status, 400);

    r = await call('POST', '/users/login', { email: 'teacher@example.test', password: 'pw111111' }, null);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally {
    nodemailer.createTransport = original;
    console.error = quietError;
  }
});
