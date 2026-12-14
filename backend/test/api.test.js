// End-to-end checks of the real routes on the MySQL layer (in-memory store).
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import express from 'express';
import nodemailer from 'nodemailer';
import db, { MemoryStore } from '../db/odm.js';
import * as routes from '../routes/index.js';
import { blockchainRoutes } from '../block_page.js';
import ensureInitialAdmin from '../config/initialAdmin.js';

let server;
let base;
const sent = [];

before(async () => {
  process.env.JWT_SECRET = 'test-secret';
  nodemailer.createTransport = () => ({ sendMail: async (m) => { sent.push(m); return {}; } });
  await db.connect({ store: new MemoryStore() });
  const app = express();
  app.use(express.json());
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
});

after(() => server?.close());

async function call(method, path, body, token) {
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
  process.env.ADMIN_EMAIL = ' admin@example.test ';
  process.env.ADMIN_PASSWORD = 'pw123456';
  const admin = await ensureInitialAdmin();
  assert.equal(admin.email, 'admin@example.test');
  assert.equal(admin.role, 'admin');
  assert.notEqual(admin.password, 'pw123456');
  process.env.ADMIN_EMAIL = 'second@example.test';
  assert.equal(await ensureInitialAdmin(), null); // an admin exists: no second one
});

test('login works and only an admin can create users', async () => {
  let r = await call('POST', '/users/login', { email: 'admin@example.test', password: 'pw123456' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const adminToken = r.body.token;
  assert.ok(adminToken);
  r = await call('POST', '/users/login', { email: 'admin@example.test', password: 'wrong' });
  assert.equal(r.status, 400);

  const staff = { name: 'Staff', email: 'staff@example.test', password: 'pw654321', role: 'staff', office_id: 'aaaaaaaaaaaaaaaaaaaaaaaa', phone_number: '01800000000' };
  r = await call('POST', '/users/create', staff);
  assert.equal(r.status, 401, 'no token');
  r = await call('POST', '/users/create', staff, 'not-a-real-token');
  assert.equal(r.status, 401, 'bad token');
  r = await call('POST', '/users/create', staff, adminToken);
  assert.equal(r.status, 201, JSON.stringify(r.body));

  r = await call('POST', '/users/login', { email: 'staff@example.test', password: 'pw654321' });
  const staffToken = r.body.token;
  r = await call('POST', '/users/create', { ...staff, email: 'x@example.test', role: 'admin' }, staffToken);
  assert.equal(r.status, 403, 'non-admin token');

  r = await call('GET', '/users/get');
  assert.equal(r.body.length, 2);
  assert.ok(r.body.every((u) => !['pw123456', 'pw654321'].includes(u.password)));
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
