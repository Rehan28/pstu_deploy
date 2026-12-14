import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import db, { MemoryStore, Schema, model, ObjectId } from '../db/odm.js';

const Dept = model('OdmDept', new Schema({ name: String, code: String }, { timestamps: true }));
const Thing = model('OdmThing', new Schema({
  name: { type: String, required: true, maxlength: 10 },
  qty: Number,
  when: Date,
  owner: { type: Schema.Types.ObjectId, ref: 'OdmDept' },
  owner_str: { type: String, ref: 'OdmDept' },
  invoice: { type: String, unique: true },
  status: { type: String, default: 'pending' },
  meta: Object,
}, { timestamps: true }));

beforeEach(async () => { await db.connect({ store: new MemoryStore() }); });

test('ObjectId generates and validates 24-hex ids', () => {
  const id = new ObjectId();
  assert.match(String(id), /^[0-9a-f]{24}$/);
  assert.equal(ObjectId.isValid(String(id)), true);
  assert.equal(ObjectId.isValid('nope'), false);
  assert.equal(new ObjectId(String(id)).toString(), String(id));
  assert.throws(() => new ObjectId('bad'));
  assert.equal(JSON.stringify({ id }), `{"id":"${id}"}`);
});

test('save casts fields, applies defaults and timestamps, and round-trips', async () => {
  const t = new Thing({ name: 'pen', qty: '5', when: '2026-01-02', unknown: 'dropped' });
  await t.save();
  assert.equal(t.qty, 5);
  assert.equal(t.status, 'pending');
  assert.ok(t.createdAt instanceof Date);
  const back = await Thing.findById(t._id);
  assert.equal(back.name, 'pen');
  assert.equal(back.qty, 5);
  assert.ok(back.when instanceof Date);
  assert.equal(back.unknown, undefined);
  const json = JSON.parse(JSON.stringify(back));
  assert.equal(json._id, String(t._id));
  assert.equal(json.__v, 0);
  assert.equal(typeof json.createdAt, 'string');
});

test('required, maxlength and cast errors are ValidationError/CastError', async () => {
  await assert.rejects(new Thing({ qty: 1 }).save(), { name: 'ValidationError' });
  await assert.rejects(new Thing({ name: 'way too long name' }).save(), { name: 'ValidationError' });
  assert.throws(() => new Thing({ name: 'x', qty: 'abc' }), { name: 'CastError' });
  await assert.rejects(Thing.findById('not-an-id'), { name: 'CastError' });
  assert.equal(await Thing.findById(undefined), null);
});

test('unique fields raise a Mongo-style 11000 error', async () => {
  await new Thing({ name: 'a', invoice: 'INV-1' }).save();
  await assert.rejects(new Thing({ name: 'b', invoice: 'INV-1' }).save(), (err) => {
    assert.equal(err.code, 11000);
    assert.deepEqual(err.keyPattern, { invoice: 1 });
    return true;
  });
});

test('find filters by equality, ObjectId/string ids, regex, $or, $in, comparisons and $expr', async () => {
  const d = await new Dept({ name: 'CSE' }).save();
  await new Thing({ name: 'a', qty: 1, owner: d._id, owner_str: String(d._id) }).save();
  await new Thing({ name: 'b', qty: 5, owner: d._id }).save();
  await new Thing({ name: 'c', qty: 9 }).save();

  assert.equal((await Thing.find({ owner: new ObjectId(String(d._id)) })).length, 2);
  assert.equal((await Thing.find({ owner: String(d._id) })).length, 2);
  assert.equal((await Thing.find({ owner_str: new ObjectId(String(d._id)) })).length, 1);
  assert.equal((await Thing.findOne({ name: /^B$/i })).name, 'b');
  assert.equal((await Thing.find({ $or: [{ name: 'a' }, { name: 'c' }] })).length, 2);
  assert.equal((await Thing.find({ name: { $in: ['a', 'b'] } })).length, 2);
  assert.equal((await Thing.find({ qty: { $gte: 5 } })).length, 2);
  assert.equal((await Thing.find({ qty: '5' })).length, 1);
  assert.equal((await Dept.findOne({ $expr: { $eq: [{ $toString: '$_id' }, String(d._id)] } })).name, 'CSE');
  assert.equal(await Thing.countDocuments({ owner: d._id }), 2);
  assert.equal(await Thing.countDocuments(), 3);
});

test('sort, limit and findOne().sort()', async () => {
  for (const [name, qty] of [['x', 3], ['y', 1], ['z', 2]]) await new Thing({ name, qty }).save();
  assert.deepEqual((await Thing.find().sort({ qty: 1 })).map((t) => t.name), ['y', 'z', 'x']);
  assert.deepEqual((await Thing.find().sort({ qty: -1 }).limit(2)).map((t) => t.name), ['x', 'z']);
  assert.equal((await Thing.findOne().sort({ qty: -1 })).name, 'x');
  assert.deepEqual((await Thing.find()).map((t) => t.name), ['x', 'y', 'z']); // insertion order
});

test('populate replaces ids with the referenced document fields', async () => {
  const d = await new Dept({ name: 'EEE', code: 'E1' }).save();
  await new Thing({ name: 'p', owner: d._id }).save();
  await new Thing({ name: 'q', owner: String(new ObjectId()) }).save();
  const [p, q] = await Thing.find().populate('owner', 'name');
  assert.deepEqual(JSON.parse(JSON.stringify(p.owner)), { _id: String(d._id), name: 'EEE' });
  assert.equal(q.owner, null);
  // saving a populated document stores the id again
  p.qty = 2;
  await p.save();
  assert.equal((await Thing.findById(p._id)).owner, String(d._id));
});

test('mutating a loaded document and saving updates it', async () => {
  const t = await new Thing({ name: 'm', qty: 1 }).save();
  const loaded = await Thing.findOne({ name: 'm' });
  loaded.qty += 4;
  await loaded.save();
  assert.equal((await Thing.findById(t._id)).qty, 5);
  assert.equal(await Thing.countDocuments(), 1);
});

test('findByIdAndUpdate / findOneAndUpdate / delete', async () => {
  const t = await new Thing({ name: 'u', qty: 1 }).save();
  const old = await Thing.findByIdAndUpdate(t._id, { qty: '7', bogus: 1 });
  assert.equal(old.qty, 1);
  const updated = await Thing.findByIdAndUpdate(t._id, { $set: { status: 'approved' } }, { new: true });
  assert.equal(updated.qty, 7);
  assert.equal(updated.status, 'approved');
  assert.equal(updated.bogus, undefined);
  await Thing.findOneAndUpdate({ name: 'u' }, { $inc: { qty: 3 } });
  assert.equal((await Thing.findById(t._id)).qty, 10);
  assert.equal(await Thing.findByIdAndUpdate(String(new ObjectId()), { qty: 1 }), null);
  const deleted = await Thing.findByIdAndDelete(t._id);
  assert.equal(deleted.name, 'u');
  assert.equal(await Thing.findById(t._id), null);
  assert.equal(await Thing.findByIdAndDelete(t._id), null);
});

test('aggregate $match + $group with $sum', async () => {
  const id = String(new ObjectId());
  await new Thing({ name: 'a', qty: 2, owner: id }).save();
  await new Thing({ name: 'b', qty: 3, owner: id }).save();
  await new Thing({ name: 'c', qty: 10 }).save();
  const [total] = await Thing.aggregate([
    { $match: { $or: [{ owner: id }, { owner: new ObjectId(id) }] } },
    { $group: { _id: null, total: { $sum: '$qty' } } },
  ]);
  assert.deepEqual(total, { _id: null, total: 5 });
  const byStatus = await Thing.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]);
  assert.deepEqual(byStatus, [{ _id: 'pending', count: 3 }]);
});

test('Mixed fields keep nested objects', async () => {
  const t = await new Thing({ name: 'mx', meta: { a: 1, b: [1, 2] } }).save();
  assert.deepEqual((await Thing.findById(t._id)).meta, { a: 1, b: [1, 2] });
});
