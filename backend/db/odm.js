// A small Mongoose-compatible data layer that stores documents in MySQL.
//
// The routes were written against Mongoose. Rather than rewrite every query,
// this module offers the subset of the Mongoose API they use (Schema, model,
// find/findOne/findById, save, findByIdAndUpdate/Delete, findOneAndUpdate,
// countDocuments, populate, sort, limit, a simple aggregate, and
// Types.ObjectId), and keeps each document as a JSON row in a MySQL table.
// API responses keep the same shape as before (_id, createdAt, updatedAt, __v,
// populated objects), so the frontend needs no changes.
//
// Filtering, sorting and aggregation run in Node over a table's rows. That
// suits this app's data size (an institution's inventory: thousands of rows,
// not millions); lookups by _id go straight to the primary key.

import crypto from "node:crypto";

/* ============================ ObjectId ============================ */

const PROCESS_UNIQUE = crypto.randomBytes(5);
let counter = crypto.randomInt(0xffffff);

export class ObjectId {
  constructor(value) {
    if (value instanceof ObjectId) {
      this.hex = value.hex;
    } else if (value === undefined || value === null) {
      const buf = Buffer.alloc(12);
      buf.writeUInt32BE(Math.floor(Date.now() / 1000), 0);
      PROCESS_UNIQUE.copy(buf, 4);
      counter = (counter + 1) % 0xffffff;
      buf.writeUIntBE(counter, 9, 3);
      this.hex = buf.toString("hex");
    } else if (ObjectId.isValid(value)) {
      this.hex = String(value).toLowerCase();
    } else {
      const err = new Error(
        `input must be a 24 character hex string, 12 byte Uint8Array, or an integer`
      );
      err.name = "BSONError";
      throw err;
    }
  }

  static isValid(value) {
    if (value instanceof ObjectId) return true;
    return typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);
  }

  toString() { return this.hex; }
  toHexString() { return this.hex; }
  toJSON() { return this.hex; }
  valueOf() { return this.hex; }
  equals(other) { return other != null && String(other) === this.hex; }
  [Symbol.for("nodejs.util.inspect.custom")]() { return `new ObjectId('${this.hex}')`; }
}

const Mixed = Symbol("Mixed");

/* ============================ Errors ============================ */

function castError(kind, value, path, modelName) {
  const err = new Error(
    `Cast to ${kind} failed for value "${typeof value === "object" ? JSON.stringify(value) : value}" ` +
      `(type ${typeof value}) at path "${path}"${modelName ? ` for model "${modelName}"` : ""}`
  );
  err.name = "CastError";
  err.kind = kind;
  err.path = path;
  err.value = value;
  return err;
}

function validationError(modelName, problems) {
  const err = new Error(
    `${modelName} validation failed: ` + problems.map(([p, m]) => `${p}: ${m}`).join(", ")
  );
  err.name = "ValidationError";
  err.errors = Object.fromEntries(problems.map(([p, m]) => [p, { path: p, message: m }]));
  return err;
}

/* ============================ Schema ============================ */

function typeName(type) {
  if (type === String) return "String";
  if (type === Number) return "Number";
  if (type === Date) return "Date";
  if (type === Boolean) return "Boolean";
  if (type === ObjectId || type === Schema.Types.ObjectId) return "ObjectId";
  if (Array.isArray(type)) return "Array";
  return "Mixed"; // Object, Mixed, anything else
}

export class Schema {
  constructor(definition = {}, options = {}) {
    this.options = { strict: true, ...options };
    this.paths = {};
    for (const [path, def] of Object.entries(definition)) {
      const spec =
        def && typeof def === "object" && !Array.isArray(def) && "type" in def ? def : { type: def };
      this.paths[path] = {
        type: typeName(spec.type),
        ref: spec.ref,
        required: spec.required,
        default: spec.default,
        unique: spec.unique,
        maxlength: spec.maxlength,
      };
    }
    if (this.options.timestamps) {
      this.paths.createdAt = { type: "Date" };
      this.paths.updatedAt = { type: "Date" };
    }
  }
}
Schema.Types = { ObjectId, Mixed, String, Number, Date, Boolean };

function castValue(spec, value, path, modelName) {
  if (value === undefined || value === null) return value;
  switch (spec.type) {
    case "String":
      if (value instanceof ObjectId || value instanceof Date) return String(value);
      if (typeof value === "object" && value._id !== undefined) return String(value._id); // populated ref
      if (typeof value === "object") throw castError("string", value, path, modelName);
      return String(value);
    case "Number": {
      if (value === "") return null;
      const n = typeof value === "number" ? value : Number(value);
      if (Number.isNaN(n) || typeof value === "object") throw castError("Number", value, path, modelName);
      return n;
    }
    case "Date": {
      if (value === "") return null;
      const d = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(d.getTime())) throw castError("date", value, path, modelName);
      return d;
    }
    case "Boolean":
      if (value === true || value === "true" || value === 1 || value === "1") return true;
      if (value === false || value === "false" || value === 0 || value === "0") return false;
      throw castError("Boolean", value, path, modelName);
    case "ObjectId":
      if (value === "") return null;
      if (typeof value === "object" && !(value instanceof ObjectId) && value._id !== undefined) {
        value = value._id; // a populated document
      }
      if (!ObjectId.isValid(value)) throw castError("ObjectId", value, path, modelName);
      return String(value).toLowerCase();
    default:
      return value;
  }
}

/* ============================ Matching ============================ */

function getPath(obj, path) {
  if (obj == null) return undefined;
  if (!path.includes(".")) return obj[path];
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function norm(v) {
  if (v instanceof ObjectId) return v.hex;
  if (v instanceof Date) return v.getTime();
  if (v && typeof v === "object" && v._id !== undefined && !(v instanceof RegExp)) return String(v._id);
  return v;
}

function looseEqual(a, b) {
  a = norm(a);
  b = norm(b);
  if (a == null && b == null) return true; // { field: null } matches null and missing
  if (a == null || b == null) return false;
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "") return a === Number(b) || String(a) === b;
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "") return b === Number(a) || String(b) === a;
  if (typeof a === "string" && typeof b === "string" && /^[0-9a-fA-F]{24}$/.test(a) && /^[0-9a-fA-F]{24}$/.test(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function compareValues(a, b) {
  a = norm(a);
  b = norm(b);
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === "number" && typeof b === "string" && !Number.isNaN(Date.parse(b)) && Number.isNaN(Number(b))) b = Date.parse(b);
  if (typeof b === "number" && typeof a === "string" && !Number.isNaN(Date.parse(a)) && Number.isNaN(Number(a))) a = Date.parse(a);
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))) b = Number(b);
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a))) a = Number(a);
  if (typeof a !== typeof b) return String(typeof a) < String(typeof b) ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchOne(value, cond) {
  const values = Array.isArray(value) ? value : [value];
  if (cond instanceof RegExp) return values.some((v) => typeof v === "string" && cond.test(v));
  if (
    cond && typeof cond === "object" && !(cond instanceof ObjectId) && !(cond instanceof Date) &&
    Object.keys(cond).length > 0 && Object.keys(cond).every((k) => k.startsWith("$"))
  ) {
    return Object.entries(cond).every(([op, arg]) => {
      switch (op) {
        case "$eq": return values.some((v) => looseEqual(v, arg));
        case "$ne": return !values.some((v) => looseEqual(v, arg));
        case "$in": return arg.some((a) => matchOne(value, a));
        case "$nin": return !arg.some((a) => matchOne(value, a));
        case "$gt": return values.some((v) => v != null && compareValues(v, arg) > 0);
        case "$gte": return values.some((v) => v != null && compareValues(v, arg) >= 0);
        case "$lt": return values.some((v) => v != null && compareValues(v, arg) < 0);
        case "$lte": return values.some((v) => v != null && compareValues(v, arg) <= 0);
        case "$exists": return arg ? value !== undefined : value === undefined;
        case "$regex": return matchOne(value, arg instanceof RegExp ? arg : new RegExp(arg, cond.$options || ""));
        case "$options": return true;
        default: throw new Error(`Unsupported query operator ${op}`);
      }
    });
  }
  return values.some((v) => looseEqual(v, cond)) || (Array.isArray(value) && looseEqual(value, cond));
}

function evalExpr(expr, doc) {
  if (typeof expr === "string" && expr.startsWith("$")) return getPath(doc, expr.slice(1));
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(e, doc));
  if (expr && typeof expr === "object" && !(expr instanceof Date) && !(expr instanceof ObjectId)) {
    const [op] = Object.keys(expr);
    const arg = expr[op];
    const args = () => (Array.isArray(arg) ? arg : [arg]).map((a) => evalExpr(a, doc));
    switch (op) {
      case "$eq": { const [a, b] = args(); return looseEqual(a, b); }
      case "$ne": { const [a, b] = args(); return !looseEqual(a, b); }
      case "$gt": { const [a, b] = args(); return compareValues(a, b) > 0; }
      case "$gte": { const [a, b] = args(); return compareValues(a, b) >= 0; }
      case "$lt": { const [a, b] = args(); return compareValues(a, b) < 0; }
      case "$lte": { const [a, b] = args(); return compareValues(a, b) <= 0; }
      case "$and": return args().every(Boolean);
      case "$or": return args().some(Boolean);
      case "$toString": {
        const v = evalExpr(arg, doc);
        if (v == null) return v;
        return v instanceof Date ? v.toISOString() : String(norm(v));
      }
      default: throw new Error(`Unsupported expression operator ${op}`);
    }
  }
  return expr;
}

export function matches(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter || {})) {
    if (key === "$or") { if (!cond.some((f) => matches(doc, f))) return false; continue; }
    if (key === "$and") { if (!cond.every((f) => matches(doc, f))) return false; continue; }
    if (key === "$nor") { if (cond.some((f) => matches(doc, f))) return false; continue; }
    if (key === "$expr") { if (!evalExpr(cond, doc)) return false; continue; }
    if (key.startsWith("$")) throw new Error(`Unsupported query operator ${key}`);
    if (!matchOne(getPath(doc, key), cond)) return false;
  }
  return true;
}

function sortDocs(docs, spec) {
  if (!spec) return docs;
  let fields;
  if (typeof spec === "string") {
    fields = spec.split(/\s+/).filter(Boolean).map((f) => (f.startsWith("-") ? [f.slice(1), -1] : [f, 1]));
  } else {
    fields = Object.entries(spec).map(([k, d]) => [k, d === -1 || d === "desc" || d === "descending" ? -1 : 1]);
  }
  return [...docs].sort((a, b) => {
    for (const [f, dir] of fields) {
      const c = compareValues(getPath(a, f), getPath(b, f));
      if (c !== 0) return c * dir;
    }
    return 0;
  });
}

function parseProjection(projection) {
  if (!projection) return null;
  let entries;
  if (typeof projection === "string") {
    entries = projection.split(/\s+/).filter(Boolean).map((f) => (f.startsWith("-") ? [f.slice(1), 0] : [f, 1]));
  } else {
    entries = Object.entries(projection).map(([k, v]) => [k, v ? 1 : 0]);
  }
  if (entries.length === 0) return null;
  const include = entries.some(([k, v]) => v === 1 && k !== "_id");
  return { include, fields: new Map(entries) };
}

function applyProjection(obj, projection) {
  const p = parseProjection(projection);
  if (!p) return obj;
  const out = {};
  if (p.include) {
    if (p.fields.get("_id") !== 0 && "_id" in obj) out._id = obj._id;
    for (const [k, v] of p.fields) if (v === 1 && k in obj) out[k] = obj[k];
    return out;
  }
  for (const [k, v] of Object.entries(obj)) if (p.fields.get(k) !== 0) out[k] = v;
  return out;
}

/* ============================ Storage ============================ */

const SERIAL = "__serial";

// Plain JSON for storage: ObjectIds and Dates become strings.
function toStorable(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export class MemoryStore {
  constructor() { this.tables = new Map(); this.seq = 0; }
  table(name) { if (!this.tables.has(name)) this.tables.set(name, new Map()); return this.tables.get(name); }
  async ensureTable(name) { this.table(name); }
  async all(name) { return [...this.table(name).values()].map((r) => structuredClone(r.doc)); }
  async getMany(name, ids) { const t = this.table(name); return ids.filter((id) => t.has(id)).map((id) => structuredClone(t.get(id).doc)); }
  async insert(name, id, doc) { const t = this.table(name); if (t.has(id)) { const e = new Error(`Duplicate _id ${id}`); e.code = 11000; throw e; } t.set(id, { seq: ++this.seq, doc: structuredClone(doc) }); }
  async update(name, id, doc) { const r = this.table(name).get(id); if (r) r.doc = structuredClone(doc); }
  async remove(name, id) { this.table(name).delete(id); }
  async ping() {}
  async close() {}
}

export class MySQLStore {
  constructor(pool) { this.pool = pool; this.ready = new Map(); }
  q(name) { return "`" + name.replace(/`/g, "") + "`"; }
  ensureTable(name) {
    if (!this.ready.has(name)) {
      this.ready.set(
        name,
        this.pool.query(
          `CREATE TABLE IF NOT EXISTS ${this.q(name)} (
             seq BIGINT NOT NULL AUTO_INCREMENT,
             _id CHAR(24) NOT NULL,
             doc JSON NOT NULL,
             PRIMARY KEY (seq),
             UNIQUE KEY uq_id (_id)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
        ).catch((err) => { this.ready.delete(name); throw err; })
      );
    }
    return this.ready.get(name);
  }
  parse(doc) { return typeof doc === "string" ? JSON.parse(doc) : doc; }
  async all(name) {
    await this.ensureTable(name);
    const [rows] = await this.pool.query(`SELECT doc FROM ${this.q(name)} ORDER BY seq`);
    return rows.map((r) => this.parse(r.doc));
  }
  async getMany(name, ids) {
    if (ids.length === 0) return [];
    await this.ensureTable(name);
    const [rows] = await this.pool.query(`SELECT doc FROM ${this.q(name)} WHERE _id IN (?) ORDER BY seq`, [ids]);
    return rows.map((r) => this.parse(r.doc));
  }
  async insert(name, id, doc) {
    await this.ensureTable(name);
    try {
      await this.pool.query(`INSERT INTO ${this.q(name)} (_id, doc) VALUES (?, ?)`, [id, JSON.stringify(doc)]);
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") err.code = 11000;
      throw err;
    }
  }
  async update(name, id, doc) {
    await this.ensureTable(name);
    await this.pool.query(`UPDATE ${this.q(name)} SET doc = ? WHERE _id = ?`, [JSON.stringify(doc), id]);
  }
  async remove(name, id) {
    await this.ensureTable(name);
    await this.pool.query(`DELETE FROM ${this.q(name)} WHERE _id = ?`, [id]);
  }
  async ping() { await this.pool.query("SELECT 1"); }
  async close() { await this.pool.end(); }
}

/* ============================ Connection ============================ */

const models = new Map();

export const connection = {
  readyState: 0, // 0 = disconnected, 1 = connected (as in Mongoose)
  store: null,
};

function requireStore() {
  if (!connection.store) {
    const err = new Error("Database is not connected");
    err.name = "DatabaseNotConnected";
    throw err;
  }
  return connection.store;
}

// Connects to MySQL. `config` is a mysql2 pool config object or a
// mysql://user:pass@host:port/db URL. Tests may pass { store } instead.
export async function connect(config) {
  let store;
  if (config && config.store) {
    store = config.store;
  } else {
    const mysql = (await import("mysql2/promise")).default;
    const pool = mysql.createPool(
      typeof config === "string"
        ? { uri: config, waitForConnections: true, connectionLimit: 5, dateStrings: false }
        : { waitForConnections: true, connectionLimit: 5, ...config }
    );
    store = new MySQLStore(pool);
    try {
      await store.ping();
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    }
  }
  connection.store = store;
  for (const model of models.values()) await store.ensureTable(model.collectionName);
  connection.readyState = 1;
  return connection;
}

export async function disconnect() {
  const store = connection.store;
  connection.store = null;
  connection.readyState = 0;
  if (store) await store.close();
}

/* ============================ Documents ============================ */

const META = Symbol("meta");

function pluralize(name) {
  const lower = name.toLowerCase();
  if (/[^aeiou]y$/.test(lower)) return lower.slice(0, -1) + "ies";
  if (/(s|x|z|ch|sh)$/.test(lower)) return lower + "es";
  return lower + "s";
}

class Document {
  constructor() {}

  get id() { return this._id == null ? this._id : String(this._id); }

  toObject() {
    const out = {};
    for (const [k, v] of Object.entries(this)) {
      out[k] = v instanceof Document ? v.toObject() : v;
    }
    return out;
  }

  toJSON() { return this.toObject(); }

  get isNew() { return this[META].isNew; }

  async save() {
    const Model = this.constructor;
    const store = requireStore();
    const { schema, modelName, collectionName } = Model;
    const now = new Date();

    // Cast every known path; strict mode drops unknown fields.
    const problems = [];
    for (const key of Object.keys(this)) {
      if (key === "_id" || key === "__v") continue;
      const spec = schema.paths[key];
      if (!spec) {
        if (schema.options.strict !== false) delete this[key];
        continue;
      }
      this[key] = castValue(spec, this[key], key, modelName);
    }
    for (const [path, spec] of Object.entries(schema.paths)) {
      const v = this[path];
      if (spec.required && (v === undefined || v === null || (spec.type === "String" && v === ""))) {
        problems.push([path, `Path \`${path}\` is required.`]);
      }
      if (spec.maxlength && typeof v === "string" && v.length > spec.maxlength) {
        problems.push([path, `Path \`${path}\` (\`${v}\`) is longer than the maximum allowed length (${spec.maxlength}).`]);
      }
    }
    if (problems.length) throw validationError(modelName, problems);

    await Model._checkUnique(this, this._id);

    if (schema.options.timestamps) {
      if (this[META].isNew || !this.createdAt) this.createdAt = now;
      this.updatedAt = now;
    }

    const stored = toStorable(this.toObject());
    if (this[META].isNew) {
      await store.insert(collectionName, String(this._id), stored);
      this[META].isNew = false;
    } else {
      await store.update(collectionName, String(this._id), stored);
    }
    return this;
  }

  async deleteOne() {
    const Model = this.constructor;
    await requireStore().remove(Model.collectionName, String(this._id));
    return this;
  }
}

/* ============================ Query ============================ */

class Query {
  constructor(Model, op, filter, projection) {
    this.Model = Model;
    this.op = op; // "find" | "findOne"
    this.filter = filter || {};
    this.projection = projection;
    this._sort = null;
    this._limit = null;
    this._skip = 0;
    this._populate = [];
    this._lean = false;
  }

  sort(spec) { this._sort = spec; return this; }
  limit(n) { this._limit = n; return this; }
  skip(n) { this._skip = n; return this; }
  select(projection) { this.projection = projection; return this; }
  lean() { this._lean = true; return this; }
  populate(path, select) {
    if (Array.isArray(path)) path.forEach((p) => this.populate(p));
    else if (typeof path === "object") this._populate.push({ path: path.path, select: path.select });
    else for (const p of path.split(/\s+/).filter(Boolean)) this._populate.push({ path: p, select });
    return this;
  }

  async exec() {
    const { Model } = this;
    let rows = await Model._load(this.filter);
    rows = rows.map((r) => Model._hydrateRaw(r)).filter((d) => matches(d, this.filter));
    rows = sortDocs(rows, this._sort);
    if (this._skip) rows = rows.slice(this._skip);
    if (this.op === "findOne") rows = rows.slice(0, 1);
    else if (this._limit) rows = rows.slice(0, this._limit);

    let docs = rows.map((r) => Model._wrap(r));
    for (const { path, select } of this._populate) await Model._populate(docs, path, select);

    if (this.projection) {
      docs = docs.map((d) => {
        const projected = applyProjection(d.toObject(), this.projection);
        return this._lean ? projected : Model._wrap(projected);
      });
    } else if (this._lean) {
      docs = docs.map((d) => d.toObject());
    }
    return this.op === "findOne" ? docs[0] ?? null : docs;
  }

  then(resolve, reject) { return this.exec().then(resolve, reject); }
  catch(reject) { return this.exec().catch(reject); }
  finally(fn) { return this.exec().finally(fn); }
}

/* ============================ Model ============================ */

export function model(name, schema) {
  if (models.has(name)) return models.get(name);

  class Model extends Document {
    constructor(data = {}) {
      super();
      Object.defineProperty(this, META, { value: { isNew: true }, enumerable: false, writable: true });
      this._id = data._id != null ? castValue({ type: "ObjectId" }, data._id, "_id", name) : new ObjectId().hex;
      for (const [path, spec] of Object.entries(schema.paths)) {
        if (data[path] !== undefined) {
          this[path] = castValue(spec, data[path], path, name);
        } else if (spec.default !== undefined) {
          const d = typeof spec.default === "function" ? spec.default() : spec.default;
          this[path] = castValue(spec, d, path, name);
        }
      }
      if (schema.options.strict === false) {
        for (const [k, v] of Object.entries(data)) if (!(k in this)) this[k] = v;
      }
      this.__v = data.__v ?? 0;
    }

    static get modelName() { return name; }
    static get schema() { return schema; }
    static get collectionName() { return pluralize(name); }

    // Rebuild Date fields from stored JSON.
    static _hydrateRaw(raw) {
      for (const [path, spec] of Object.entries(schema.paths)) {
        if (spec.type === "Date" && raw[path] != null) raw[path] = new Date(raw[path]);
      }
      return raw;
    }

    // Wrap a plain object as a saved document, keeping key order.
    static _wrap(obj) {
      const doc = Object.create(Model.prototype);
      Object.defineProperty(doc, META, { value: { isNew: false }, enumerable: false, writable: true });
      Object.assign(doc, obj);
      return doc;
    }

    static async _load(filter) {
      const store = requireStore();
      const idCond = filter && filter._id;
      if (idCond !== undefined && (typeof idCond !== "object" || idCond instanceof ObjectId)) {
        if (!ObjectId.isValid(idCond)) {
          if (idCond == null) return [];
          throw castError("ObjectId", idCond, "_id", name);
        }
        return store.getMany(Model.collectionName, [String(idCond).toLowerCase()]);
      }
      return store.all(Model.collectionName);
    }

    static async _populate(docs, path, select) {
      const spec = schema.paths[path];
      const ref = spec && spec.ref && models.get(spec.ref);
      if (!ref) return;
      const ids = [...new Set(docs.map((d) => d[path]).filter((v) => ObjectId.isValid(v)).map((v) => String(v).toLowerCase()))];
      const found = new Map(
        (await requireStore().getMany(ref.collectionName, ids)).map((r) => [String(r._id), ref._wrap(ref._hydrateRaw(r))])
      );
      for (const d of docs) {
        const v = d[path];
        if (v == null || !ObjectId.isValid(v)) continue;
        const target = found.get(String(v).toLowerCase());
        if (!target) { d[path] = null; continue; }
        d[path] = select ? ref._wrap(applyProjection(target.toObject(), select)) : target;
      }
    }

    static async _checkUnique(doc, ownId) {
      for (const [path, spec] of Object.entries(schema.paths)) {
        if (!spec.unique || doc[path] == null) continue;
        const rows = await requireStore().all(Model.collectionName);
        const clash = rows.find((r) => String(r._id) !== String(ownId) && looseEqual(r[path], doc[path]));
        if (clash) {
          const err = new Error(
            `E11000 duplicate key error collection: ${Model.collectionName} index: ${path}_1 dup key: { ${path}: ${JSON.stringify(doc[path])} }`
          );
          err.name = "MongoServerError";
          err.code = 11000;
          err.keyPattern = { [path]: 1 };
          err.keyValue = { [path]: doc[path] };
          throw err;
        }
      }
    }

    static find(filter, projection) { return new Query(Model, "find", filter, projection); }
    static findOne(filter, projection) { return new Query(Model, "findOne", filter, projection); }
    static findById(id, projection) {
      if (id === undefined || id === null) return new Query(Model, "findOne", { _id: { $in: [] } }, projection);
      return new Query(Model, "findOne", { _id: id }, projection);
    }

    static async countDocuments(filter = {}) {
      const rows = (await Model._load(filter)).map((r) => Model._hydrateRaw(r));
      return rows.filter((d) => matches(d, filter)).length;
    }

    static async create(data) {
      if (Array.isArray(data)) return Promise.all(data.map((d) => Model.create(d)));
      return new Model(data).save();
    }

    static async findOneAndUpdate(filter, update = {}, options = {}) {
      const doc = await Model.findOne(filter);
      if (!doc) {
        if (!options.upsert) return null;
        const created = new Model({ ...filter, ...(update.$set || stripOperators(update)) });
        await created.save();
        return options.new ? created : null;
      }
      const before = Model._wrap(doc.toObject());
      const set = { ...stripOperators(update), ...(update.$set || {}) };
      for (const [path, value] of Object.entries(set)) {
        const spec = schema.paths[path];
        if (!spec) { if (schema.options.strict === false) doc[path] = value; continue; }
        doc[path] = castValue(spec, value, path, name);
      }
      for (const [path, by] of Object.entries(update.$inc || {})) {
        doc[path] = (Number(doc[path]) || 0) + Number(by);
      }
      for (const path of Object.keys(update.$unset || {})) delete doc[path];

      await Model._checkUnique(doc, doc._id);
      if (schema.options.timestamps) doc.updatedAt = new Date();
      await requireStore().update(Model.collectionName, String(doc._id), toStorable(doc.toObject()));
      return options.new || options.returnDocument === "after" ? doc : before;
    }

    static findByIdAndUpdate(id, update, options) {
      if (id == null) return Promise.resolve(null);
      return Model.findOneAndUpdate({ _id: id }, update, options);
    }

    static async findOneAndDelete(filter) {
      const doc = await Model.findOne(filter);
      if (!doc) return null;
      await requireStore().remove(Model.collectionName, String(doc._id));
      return doc;
    }

    static findByIdAndDelete(id) {
      if (id == null) return Promise.resolve(null);
      return Model.findOneAndDelete({ _id: id });
    }

    static async deleteOne(filter) {
      const doc = await Model.findOneAndDelete(filter);
      return { deletedCount: doc ? 1 : 0 };
    }

    static async deleteMany(filter = {}) {
      const docs = await Model.find(filter);
      for (const d of docs) await requireStore().remove(Model.collectionName, String(d._id));
      return { deletedCount: docs.length };
    }

    static async aggregate(pipeline = []) {
      let rows = (await requireStore().all(Model.collectionName)).map((r) => Model._hydrateRaw(r));
      for (const stage of pipeline) {
        const [op] = Object.keys(stage);
        const arg = stage[op];
        if (op === "$match") rows = rows.filter((d) => matches(d, arg));
        else if (op === "$sort") rows = sortDocs(rows, arg);
        else if (op === "$limit") rows = rows.slice(0, arg);
        else if (op === "$skip") rows = rows.slice(arg);
        else if (op === "$project") rows = rows.map((r) => applyProjection(r, arg));
        else if (op === "$group") rows = groupRows(rows, arg);
        else throw new Error(`Unsupported aggregate stage ${op}`);
      }
      return rows;
    }
  }

  Object.defineProperty(Model, "name", { value: name });
  models.set(name, Model);
  if (connection.store) connection.store.ensureTable(Model.collectionName).catch(() => {});
  return Model;
}

function stripOperators(update) {
  return Object.fromEntries(Object.entries(update || {}).filter(([k]) => !k.startsWith("$")));
}

function groupRows(rows, spec) {
  const { _id: keyExpr, ...accs } = spec;
  const groups = new Map();
  for (const row of rows) {
    const keyVal = keyExpr === null ? null : evalExpr(keyExpr, row);
    const key = JSON.stringify(norm(keyVal) ?? null);
    if (!groups.has(key)) groups.set(key, { _id: keyVal ?? null, rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()].map(({ _id, rows: members }) => {
    const out = { _id };
    for (const [field, acc] of Object.entries(accs)) {
      const [op] = Object.keys(acc);
      const expr = acc[op];
      const vals = members.map((m) => evalExpr(expr, m));
      const nums = vals.map(Number).filter((n) => !Number.isNaN(n));
      if (op === "$sum") out[field] = vals.reduce((s, v) => s + (typeof v === "number" ? v : Number(v) || 0), 0);
      else if (op === "$avg") out[field] = nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : null;
      else if (op === "$min") out[field] = nums.length ? Math.min(...nums) : null;
      else if (op === "$max") out[field] = nums.length ? Math.max(...nums) : null;
      else if (op === "$first") out[field] = vals[0];
      else if (op === "$last") out[field] = vals[vals.length - 1];
      else if (op === "$push") out[field] = vals;
      else throw new Error(`Unsupported accumulator ${op}`);
    }
    return out;
  });
}

const odm = { Schema, model, connect, disconnect, connection, Types: { ObjectId }, MemoryStore, MySQLStore };
export default odm;
