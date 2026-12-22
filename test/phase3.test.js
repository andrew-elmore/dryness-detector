const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, extractUnits, languageOf } = require('../src/extract');
const javascript = require('../src/languages/javascript');
const python = require('../src/languages/python');
const csharp = require('../src/languages/csharp');
const rust = require('../src/languages/rust');
const { OPS, callOp, guardOp, portKind, readKind, requestPart } = require('../src/flow/taxonomy');
const { buildFlows } = require('../src/flow/flows');
const { sqlOf } = require('../src/flow/boundaries');
const { valueRanges } = require('../src/languages/treesitter');

const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(__dirname, '..', 'bin', 'dry-check.js');
const CORE = { recognizers: [] };
const builtFlows = new Map();

/**
 * Every file under a folder, as paths relative to base with forward slashes.
 * @param {string} dir
 * @param {string} base
 * @returns {string[]}
 */
function listFiles(dir, base) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full).replace(/\\/g, '/')];
  });
}

/**
 * The flows of one fixture folder, built once, with the optional recognizers off so the core is tested alone.
 * @param {string} folder
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function fixtureFlows(folder) {
  if (!builtFlows.has(folder)) {
    const files = listFiles(path.join(FIXTURES, folder), FIXTURES).filter((file) => languageOf(file)).sort();
    await prepare(files);
    builtFlows.set(folder, buildFlows(files.map((file) => extractUnits(file, fs.readFileSync(path.join(FIXTURES, file), 'utf8'), new Map(), { consistency: true }).flow), CORE));
  }
  return builtFlows.get(folder);
}

/**
 * The flows of some source texts, with the optional recognizers off so the core is tested alone.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function sourceFlows(sources) {
  await prepare(sources.map((source) => source.file));
  return buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow), CORE);
}

/**
 * A flow in short form: source (cardinality) -> operations -> sink, with ? after a heuristic operation.
 * @param {object} flow
 * @returns {string}
 */
function flowText(flow) {
  const end = (item) => `${item.kind}${item.callee ? ` ${item.callee}${item.argIndex === undefined ? '' : `#${item.argIndex}`}` : ''}${item.holder ? ` (${item.holder})` : ''}`;
  const ops = flow.ops.map((item) => `${item.op}${item.confidence === 'certain' ? '' : '?'}`).join(' > ') || '-';
  return `${end(flow.source)}${flow.cardinality ? ` (${flow.cardinality})` : ''} -> ${ops} -> ${end(flow.sink)}`;
}

/**
 * The one function of a result with a name in a file, or the one an entry route binds; fails when there is not
 * exactly one.
 * @param {object} result
 * @param {string} file
 * @param {string} name a qualified name, or a route like "POST /orders"
 * @returns {object}
 */
function functionAt(result, file, name) {
  const found = result.functions.filter((fn) => fn.file === file && (fn.name === name || (fn.entry && `${fn.entry.verb} ${fn.entry.path}` === name)));
  assert.strictEqual(found.length, 1, `${file} ${name}: ${found.length} functions; there: ${result.functions.filter((fn) => fn.file === file).map((fn) => fn.name).join(', ')}`);
  return found[0];
}

/**
 * The flows of a function in short form.
 * @param {object} result
 * @param {string} file
 * @param {string} name
 * @returns {string[]}
 */
function flowsAt(result, file, name) {
  return functionAt(result, file, name).flows.map(flowText);
}

/**
 * Asserts that a list holds every expected item.
 * @param {string[]} list
 * @param {string[]} expected
 * @param {string} where
 */
function holdsAll(list, expected, where) {
  for (const item of expected) assert.ok(list.includes(item), `${where}: no flow "${item}"; flows: ${list.join(' | ')}`);
}

/**
 * The facts of the one function with a qualified name in a source text.
 * @param {object} lang
 * @param {string} file
 * @param {string} text
 * @param {string} name
 * @returns {Promise<{facts: object, text: string}>}
 */
async function factsOf(lang, file, text, name) {
  await prepare([file]);
  const fn = fingerprint(lang, file, text, new Map(), { consistency: true }).flow.functions.find((item) => item.name === name);
  assert.ok(fn, `${lang.name}: no function ${name}`);
  return { facts: fn.facts, text };
}

/**
 * A call descriptor for the operation tables.
 * @param {string} name
 * @param {string[]} [callPath]
 * @param {object} [extra]
 * @returns {object}
 */
function call(name, callPath = [name], extra = {}) {
  return { name, path: callPath, receiver: callPath.length > 1 ? callPath.slice(0, -1).join('.') : null, literals: [], awaited: false, macro: false, construct: false, typeArgs: [], pos: 0, end: 0, ...extra };
}

/**
 * Copies a fixture folder into a new git repo with one commit.
 * @param {string} folder
 * @returns {string} the repo folder
 */
function fixtureRepo(folder) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-flows-'));
  const base = path.join(FIXTURES, folder);
  for (const file of listFiles(base, base)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(base, file), path.join(dir, file));
  }
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-q', '-b', 'fixture']);
  git(['add', '-A']);
  git(['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'fixture']);
  return dir;
}

module.exports = {
  async 'the operation tables give canonical operations, certain from a language table and heuristic from a name'() {
    const cases = [
      [csharp, call('Where', ['_db', 'Orders', 'Where']), 'FILTER', 'certain'],
      [csharp, call('ToListAsync', ['_db', 'Orders', 'ToListAsync']), null, null],
      [csharp, call('LogWarning', ['_logger', 'LogWarning']), 'LOG', 'certain'],
      [javascript, call('JSON.parse', ['JSON', 'parse']), 'PARSE', 'certain'],
      [javascript, call('log', ['console', 'log']), 'LOG', 'certain'],
      [javascript, call('validateOrder'), 'VALIDATE', 'heuristic'],
      [javascript, call('parse', ['orderSchema', 'parse']), 'VALIDATE', 'heuristic'],
      [javascript, call('canEdit', ['user', 'canEdit']), 'AUTHORIZE', 'heuristic'],
      [javascript, call('save', ['repo', 'save']), null, null],
      [python, call('json.loads', ['json', 'loads']), 'PARSE', 'certain'],
      [python, call('sorted'), 'SORT', 'certain'],
      [python, call('info', ['logger', 'info']), 'LOG', 'certain'],
      [rust, call('from_str', ['serde_json', 'from_str']), 'PARSE', 'certain'],
      [rust, call('unwrap', ['row', 'unwrap']), 'CRASH', 'certain'],
      [rust, call('map_err', ['result', 'map_err']), 'CONVERT', 'certain'],
      [rust, call('warn', ['tracing', 'warn'], { macro: true }), 'LOG', 'certain'],
    ];
    for (const [lang, described, op, confidence] of cases) {
      const found = callOp(described, lang.vocab);
      assert.deepStrictEqual(found && [found.op, found.confidence], op && [op, confidence], `${lang.name} ${described.path.join('.')}`);
    }
    for (const lang of [javascript, python, csharp, rust]) for (const op of lang.vocab.opNames.values()) assert.ok(OPS.includes(op), `${lang.name}: ${op} is a canonical operation`);
  },

  async 'guards, port calls, environment reads and request fields map to their kinds'() {
    assert.deepStrictEqual(['null', 'type', 'value'].map((kind) => guardOp({ kind, exits: 'return', pos: 0 }).op), ['NULL_GUARD', 'TYPE_CHECK', 'VALIDATE']);
    assert.strictEqual(guardOp({ kind: 'value', exits: null, pos: 0 }), null, 'a guard whose branch goes on does nothing to the value');
    assert.strictEqual(portKind({ class: 'store', direction: 'write', verb: 'create' }), 'store.write.create');
    assert.strictEqual(portKind({ class: 'store', direction: 'write', verb: null }), 'store.write');
    assert.strictEqual(portKind({ class: 'http', direction: 'read', verb: null }), 'net.in');
    assert.strictEqual(portKind({ class: 'file', direction: 'write', verb: null }), 'file.write');
    assert.strictEqual(portKind({ class: 'store', direction: null, verb: null }), null);
    assert.deepStrictEqual([['process', 'env'], ['os', 'getenv'], ['std', 'env', 'var'], ['sys', 'argv'], ['os', 'path', 'join']].map(readKind), ['config', 'config', 'config', 'external.cli', null]);
    assert.deepStrictEqual(['body', 'json', 'query', 'params', 'headers', 'constructor', 'toString'].map(requestPart), ['body', 'body', 'query', 'route', 'header', null, null]);
  },

  async 'every language says what a guard tests and where its condition is written'() {
    const cases = [
      [javascript, 'g.ts', 'function f(a, b) {\n  if (!a) return;\n  if (typeof b !== "string") throw new Error("x");\n  if (a.total > 10) return;\n}\n', 'f', ['null', 'type', 'value'], ['!a', 'typeof b !== "string"', 'a.total > 10']],
      [python, 'g.py', 'def f(a, b):\n    if a is None:\n        return\n    if isinstance(b, str):\n        raise ValueError()\n    if a.total > 10:\n        return\n', 'f', ['null', 'type', 'value'], ['a is None', 'isinstance(b, str)', 'a.total > 10']],
      [csharp, 'G.cs', 'class A { void F(Order a, object b) { if (a == null) return; if (b is string) throw new Exception(); if (a.Total > 10) return; var c = a ?? throw new Exception(); } }', 'A.F', ['null', 'type', 'value', 'null'], ['a == null', 'b is string', 'a.Total > 10', 'a']],
      [rust, 'g.rs', 'fn f(a: Option<i32>, b: i32) -> i32 {\n    if a.is_none() {\n        return 0;\n    }\n    if b > 10 {\n        return 1;\n    }\n    match a {\n        Some(x) => x,\n        None => return 2,\n    }\n}\n', 'f', ['null', 'value', 'null'], ['a.is_none()', 'b > 10', 'a']],
    ];
    for (const [lang, file, source, name, kinds, tests] of cases) {
      const { facts } = await factsOf(lang, file, source, name);
      assert.deepStrictEqual(facts.guards.map((guard) => guard.kind), kinds, `${lang.name} kinds`);
      assert.deepStrictEqual(facts.guards.map((guard) => source.slice(guard.test[0], guard.test[1]).trim()), tests, `${lang.name} tests`);
    }
  },

  async 'every language marks the sites that show what is done to a value'() {
    const shown = (site) => `${site.kind}${site.target ? ` ${site.target}` : ''}${site.filter !== undefined ? ` filter=${site.filter} map=${site.map}` : ''}`;
    const cases = [
      [javascript, 's.ts', 'class S {\n  f(order, rows) {\n    const a = { ...order, id: order.id };\n    const b = rows.slice(0, 10);\n    const c = order!.total;\n    this.cache = a;\n    const d = this.items;\n    throw new Error(String(c));\n  }\n}\n', 'S.f',
        ['object', 'spread', 'write this.cache', 'member this.items', 'throw']],
      [python, 's.py', 'class S:\n    def f(self, rows, order):\n        page = rows[0:10]\n        merged = {**order, "id": 1}\n        kept = [r for r in rows if r]\n        names = [r.name for r in rows]\n        self.cache = page\n        x = self.items\n        raise ValueError(x)\n', 'S.f',
        ['slice', 'object', 'spread', 'comprehension filter=true map=false', 'comprehension filter=false map=true', 'write self.cache', 'member self.items', 'throw']],
      [csharp, 'S.cs', 'class S { object F(Order order, int[] rows) { var a = order with { Id = 1 }; var b = rows[1..3]; var c = order!.Total; this.Cache = a; var d = this.Items; var e = new { order.Id }; throw new Exception(); } }', 'S.F',
        ['spread', 'slice', 'write this.Cache', 'member this.Items', 'object', 'throw']],
      [rust, 's.rs', 'impl S {\n    fn f(&mut self, rows: Vec<i32>, order: Order) -> Result<(), E> {\n        let a = &rows[0..2];\n        let b = Order { id: 1, ..order };\n        self.cache = b;\n        let c = self.items;\n        let _ = save(a);\n        let d = load()?;\n        Ok(())\n    }\n}\n', 'S::f',
        ['slice', 'object', 'spread', 'write self.cache', 'member self.items', 'swallow', 'propagate']],
    ];
    for (const [lang, file, source, name, expected] of cases) {
      const { facts } = await factsOf(lang, file, source, name);
      assert.deepStrictEqual(facts.sites.map(shown).filter((text) => expected.includes(text)).sort(), [...expected].sort(), `${lang.name}: ${facts.sites.map(shown).join(', ')}`);
    }
    const { facts } = await factsOf(javascript, 'v.jsx', 'function V({ orders }) {\n  return <ul>{orders.map((o) => <li key={o.id}>{o.name}</li>)}</ul>;\n}\n', 'V');
    assert.strictEqual(facts.sites.filter((site) => site.kind === 'ui').length, 3, 'each expression put into markup is a ui site');
  },

  async 'line numbers of the consistency input point at the code, not at the blanks and comments in front of it'() {
    const source = 'function f(a) {\n  const x = 1;\n\n  // note\n  save(a, x);\n}\n';
    const part = fingerprint(javascript, 'l.js', source, new Map(), { consistency: true }).flow;
    const [save] = part.functions[0].calls;
    assert.ok(source.slice(save.call.pos, save.call.pos + 3).trim() === '', 'the JavaScript position starts in the blanks before the call');
    assert.strictEqual(part.lineAt(save.call.pos), 5);
    assert.strictEqual(part.lineAt(source.indexOf('const')), 2);
  },

  async 'javascript flows follow request data, store reads, held state and markup inside each function'() {
    const result = await fixtureFlows('js');
    const orders = 'js/server/routes/orders.js';
    holdsAll(flowsAt(result, orders, 'POST /api/orders'), [
      'external.body -> VALIDATE? > HANDLE -> call validateOrder#0',
      'callee insertOrder -> HANDLE > MAP > HANDLE -> call toOrderView#0',
      'callee toOrderView -> HANDLE -> response',
    ], 'POST /api/orders');
    assert.deepStrictEqual(flowsAt(result, orders, 'DELETE /api/orders/:p'), ['external.route -> PARSE > SWALLOW -> call deleteOrder#0'], 'the delete handler swallows the error of the call it makes');
    holdsAll(flowsAt(result, 'js/server/routes/invoices.js', 'GET /api/invoices'), ['store.read (many) -> HANDLE > PAGINATE > FILTER -> response'], 'GET /api/invoices');
    holdsAll(flowsAt(result, 'js/server/routes/invoices.js', 'POST /api/invoices'), ['external.body -> HANDLE -> store.write.create'], 'POST /api/invoices');
    const insert = functionAt(result, 'js/server/repos/orderRepo.js', 'insertOrder');
    holdsAll(insert.flows.map(flowText), ['param -> TRANSACTION -> store.write.create', 'callee transaction -> - -> return'], 'insertOrder');
    assert.ok(insert.summary.params[0].sinks.includes('store.write.create'), 'the summary says where the parameter goes');
    holdsAll(flowsAt(result, 'js/client/src/pages/OrderHistory.jsx', 'OrderHistory > (callback to useEffect)'), ['net.in -> PARSE -> held (external useState)'], 'OrderHistory effect');
    holdsAll(flowsAt(result, 'js/client/src/pages/OrderHistory.jsx', 'OrderHistory'), ['held (external useState) -> MAP -> ui'], 'OrderHistory');
    holdsAll(flowsAt(result, 'js/client/src/pages/OrdersPage.jsx', 'OrdersPage'), ['held (external useSelector) -> MAP -> ui'], 'OrdersPage');
    const roles = ['toOrderView', 'listOrders'].map((name) => functionAt(result, name === 'toOrderView' ? orders : 'js/server/repos/orderRepo.js', name).summary.role);
    assert.deepStrictEqual([...roles, functionAt(result, 'js/server/validators.js', 'validateOrder').summary.role], ['shape', 'access', 'guard']);
  },

  async 'python flows follow request data and store reads, and read a request body as request data, not a port'() {
    const result = await fixtureFlows('py');
    const routes = 'py/app/routers/orders.py';
    holdsAll(flowsAt(result, routes, 'POST /orders'), ['external.body (one) -> NULL_GUARD -> call insert_order#0'], 'POST /orders');
    holdsAll(flowsAt(result, routes, 'GET /orders'), ['callee list_orders -> NULL_GUARD -> call to_order_view#0', 'callee to_order_view -> MAP -> response'], 'GET /orders');
    assert.deepStrictEqual(flowsAt(result, routes, 'DELETE /orders/:p'), ['external.route -> SWALLOW -> call delete_order#0']);
    holdsAll(flowsAt(result, 'py/app/repos/orders.py', 'list_orders'), ['store.read (many) -> PAGINATE > FILTER -> return'], 'repo list_orders: LIMIT %s OFFSET %s paginates');
    holdsAll(flowsAt(result, 'py/app/repos/orders.py', 'insert_order'), ['param -> TRANSACTION -> store.write.create'], 'repo insert_order');
    const invoice = flowsAt(result, 'py/app/routers/invoices.py', 'POST /invoices');
    holdsAll(invoice, ['external.body -> - -> store.write.create'], 'POST /invoices');
    assert.ok(!invoice.some((text) => text.startsWith('port.read')), `await request.json() is request data: ${invoice.join(' | ')}`);
  },

  async 'csharp flows keep LINQ steps on store reads, transactions and swallowed errors on writes'() {
    const result = await fixtureFlows('cs');
    const file = 'cs/Shop.Api/Controllers/OrdersController.cs';
    holdsAll(flowsAt(result, file, 'GET /api/orders'), ['store.read (many) -> FILTER > SORT > PAGINATE > MAP -> response'], 'List');
    holdsAll(flowsAt(result, file, 'GET /api/orders/:p'), ['store.read -> NULL_GUARD -> call ToDto#0'], 'Get');
    holdsAll(flowsAt(result, file, 'POST /api/orders'), ['external.body (one) -> VALIDATE? > MAP > TRANSACTION -> store.write.create'], 'Create');
    holdsAll(flowsAt(result, file, 'PATCH /api/orders/:p'), ['external.body (one) -> NULL_GUARD > MAP -> call ToDto#0'], 'Update');
    holdsAll(flowsAt(result, file, 'DELETE /api/orders/:p'), ['store.read -> SWALLOW -> store.write.delete'], 'Delete');
    assert.strictEqual(functionAt(result, file, 'OrdersController.ToDto').summary.role, 'shape');
  },

  async 'rust flows keep ?, map_err, unwrap, expect and let _ as error policies'() {
    const result = await fixtureFlows('rs');
    const orders = 'rs/src/handlers/orders.rs';
    holdsAll(flowsAt(result, 'rs/src/handlers/invoices.rs', 'GET /api/invoices'), ['store.read (many) -> PROPAGATE > PAGINATE > FILTER -> response'], 'list_invoices');
    holdsAll(flowsAt(result, 'rs/src/handlers/invoices.rs', 'POST /api/invoices'), ['external.body (one) -> CRASH -> store.write.create'], 'create_invoice');
    holdsAll(flowsAt(result, orders, 'GET /api/orders/:p'), ['callee find_order -> CRASH > NULL_GUARD -> call from#0'], 'get_order');
    holdsAll(flowsAt(result, 'rs/src/handlers/customers.rs', 'GET /api/customers'), ['callee list_customers -> CONVERT > PROPAGATE > MAP -> response'], 'list_customers');
    assert.deepStrictEqual(flowsAt(result, orders, 'DELETE /api/orders/:p'), ['external.route -> SWALLOW -> call delete_order#1']);
    assert.ok(!flowsAt(result, orders, 'GET /api/orders').some((text) => text.includes('SWALLOW')), 'a default for a missing query value swallows no error');
    const insert = functionAt(result, 'rs/src/repo.rs', 'insert_order');
    holdsAll(insert.flows.map(flowText), ['param (one) -> TRANSACTION > PROPAGATE -> store.write.create'], 'repo insert_order');
    assert.ok(!insert.flows.some((flow) => flow.source.param === 0), 'the pool is no data');
  },

  async 'an operation done only under a test of a parameter is marked with it, and the summary lists it'() {
    const result = await sourceFlows([{ file: 'src/save.js', text: "const { pool } = require('./db');\n\nasync function save(order, validate) {\n  if (validate) validateOrder(order);\n  await pool.query('INSERT INTO orders (id, total) VALUES ($1, $2)', [order.id, order.total]);\n}\n\nfunction validateOrder(order) {\n  if (!order.id) throw new Error('id');\n  return order;\n}\n" }]);
    const save = functionAt(result, 'src/save.js', 'save');
    const write = save.flows.find((flow) => flow.sink.kind === 'store.write.create');
    assert.ok(write, `a store write: ${save.flows.map(flowText).join(' | ')}`);
    assert.deepStrictEqual(write.ops, [{ op: 'VALIDATE', confidence: 'heuristic', conditionalOnParam: 1, conditionTruthy: true }]);
    assert.deepStrictEqual(save.summary.params[0].conditional, [{ op: 'VALIDATE', param: 1 }]);
    assert.deepStrictEqual(save.summary.params[0].calls, [{ callee: 'validateOrder', argIndex: 0 }]);
    assert.strictEqual(functionAt(result, 'src/save.js', 'validateOrder').summary.role, 'guard');
  },

  async 'sources include environment reads and fields of a class, and writing a field keeps the value'() {
    const result = await sourceFlows([
      { file: 'src/store.js', text: 'class OrderStore {\n  remember(order) {\n    this.last = order;\n  }\n\n  show() {\n    return this.last;\n  }\n}\n\nfunction port() {\n  return Number(process.env.PORT);\n}\n' },
      { file: 'Cache.cs', text: 'class Order { public int Id { get; set; } }\nclass Cache {\n  private List<Order> _cache;\n  void Keep(List<Order> orders) { _cache = orders; }\n  List<Order> Get() { return _cache; }\n}\n' },
      { file: 'cache.rs', text: 'struct S {\n    cache: Vec<i32>,\n}\n\nimpl S {\n    fn keep(&mut self, rows: Vec<i32>) {\n        self.cache = rows;\n    }\n}\n' },
    ]);
    assert.deepStrictEqual(flowsAt(result, 'src/store.js', 'OrderStore.remember'), ['param -> - -> held (instance this.last)']);
    assert.deepStrictEqual(flowsAt(result, 'src/store.js', 'OrderStore.show'), ['held (instance this.last) -> - -> return']);
    assert.deepStrictEqual(flowsAt(result, 'src/store.js', 'port'), ['config -> PARSE -> return']);
    assert.deepStrictEqual(flowsAt(result, 'Cache.cs', 'Cache.Keep'), ['param (many) -> - -> held (instance _cache)']);
    assert.deepStrictEqual(flowsAt(result, 'Cache.cs', 'Cache.Get'), ['held (instance _cache) -> - -> return']);
    assert.deepStrictEqual(flowsAt(result, 'cache.rs', 'S::keep'), ['param (many) -> - -> held (instance self.cache)']);
    assert.strictEqual(functionAt(result, 'src/store.js', 'OrderStore.remember').summary.role, 'hold');
  },

  async 'every name a destructuring or tuple assignment binds is followed, and a presence check on a field is a null guard like one on a name'() {
    const js = "const express = require('express');\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\n"
      + "app.post('/a', async (req, res) => {\n  const { name, email } = req.body;\n  if (!email) {\n    return res.status(400).json({ error: 'email required' });\n  }\n  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [name, email]);\n  res.sendStatus(201);\n});\n\n"
      + "app.post('/b', async (req, res) => {\n  const { email, name } = req.body;\n  if (!email) {\n    return res.status(400).json({ error: 'email required' });\n  }\n  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [name, email]);\n  res.sendStatus(201);\n});\n\n"
      + "app.post('/d', async (req, res) => {\n  const user = req.body;\n  if (!user.email) {\n    return res.status(400).json({ error: 'email required' });\n  }\n  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [user.name, user.email]);\n  res.sendStatus(201);\n});\n";
    const py = 'from fastapi import FastAPI, HTTPException\nfrom pydantic import BaseModel\nfrom sqlalchemy.orm import Session\n\napp = FastAPI()\n\n\nclass UserIn(BaseModel):\n    name: str\n    email: str\n\n\n'
      + '@app.put("/users/{user_id}")\ndef update_user(user_id: int, payload: UserIn, session: Session):\n    name, email = payload.name, payload.email\n    if not email:\n        raise HTTPException(status_code=400)\n    session.execute("UPDATE users SET name = :n, email = :e WHERE id = :id", {"n": name, "e": email, "id": user_id})\n    session.commit()\n    return {"ok": True}\n\n\n'
      + '@app.post("/users")\ndef create_user(payload: UserIn, session: Session):\n    if not payload.email:\n        raise HTTPException(status_code=400)\n    session.execute("INSERT INTO users (name, email) VALUES (:n, :e)", {"n": payload.name, "e": payload.email})\n    session.commit()\n'
      + '    return {"ok": True}\n';
    const result = await sourceFlows([{ file: 'server.js', text: js }, { file: 'app/main.py', text: py }]);
    for (const route of ['POST /a', 'POST /b', 'POST /d']) assert.deepStrictEqual(flowsAt(result, 'server.js', route), ['external.body -> NULL_GUARD -> store.write.create'], route);
    holdsAll(flowsAt(result, 'app/main.py', 'PUT /users/:p'), ['external.body (one) -> NULL_GUARD > MAP -> store.write.update'], 'tuple assignment');
    holdsAll(flowsAt(result, 'app/main.py', 'POST /users'), ['external.body (one) -> NULL_GUARD > MAP -> store.write.create'], 'field presence check');
    const cases = [
      [javascript, 'k.js', 'function f(a, b) {\n  if (!a.email) return;\n  if (!b?.profile.name) throw new Error("x");\n  if (a.email.length > 3) return;\n}\n', 'f', ['null', 'null', 'value']],
      [python, 'k.py', 'def f(a, b):\n    if not a.email:\n        return\n    if b.profile.name is None:\n        raise ValueError()\n    if a.total > 10:\n        return\n', 'f', ['null', 'null', 'value']],
    ];
    for (const [lang, file, source, name, kinds] of cases) {
      const { facts } = await factsOf(lang, file, source, name);
      assert.deepStrictEqual(facts.guards.map((guard) => guard.kind), kinds, `${lang.name} kinds`);
    }
  },

  async 'a rust let-else, and a match whose None arm gives Err(...), guard the value they bind'() {
    const rs = 'use axum::{extract::{Path, State}, routing::get, Json, Router};\nuse sqlx::PgPool;\n\n#[derive(serde::Serialize, sqlx::FromRow)]\npub struct User {\n    pub id: i64,\n    pub name: String,\n}\n\npub enum AppError {\n    NotFound,\n    Db(sqlx::Error),\n}\n\n'
      + 'pub fn router() -> Router<PgPool> {\n    Router::new()\n        .route("/a/:id", get(get_a))\n        .route("/b/:id", get(get_b))\n        .route("/d/:id", get(get_d))\n}\n\n'
      + 'async fn get_a(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    let user = sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)?;\n    let Some(user) = user else {\n        return Err(AppError::NotFound);\n    };\n    Ok(Json(user))\n}\n\n'
      + 'async fn get_b(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    let user = sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)?;\n    if user.is_none() {\n        return Err(AppError::NotFound);\n    }\n    Ok(Json(user.unwrap()))\n}\n\n'
      + 'async fn get_d(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    let user = sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)?;\n    match user {\n        Some(user) => Ok(Json(user)),\n        None => Err(AppError::NotFound),\n    }\n}\n\n'
      + 'fn convert(result: Result<i64, sqlx::Error>) -> Result<i64, AppError> {\n    match result {\n        Ok(value) => Ok(value),\n        Err(e) => Err(AppError::Db(e)),\n    }\n}\n';
    const result = await sourceFlows([{ file: 'src/main.rs', text: rs }]);
    for (const route of ['GET /a/:p', 'GET /d/:p']) assert.deepStrictEqual(flowsAt(result, 'src/main.rs', route), ['store.read -> CONVERT > PROPAGATE > NULL_GUARD -> response'], route);
    assert.deepStrictEqual(flowsAt(result, 'src/main.rs', 'GET /b/:p'), ['store.read (one) -> CONVERT > PROPAGATE > NULL_GUARD -> response'], 'an unwrap of a value a null guard checked cannot crash');
    assert.ok(functionAt(result, 'src/main.rs', 'convert').flows.every((flow) => !flow.ops.some((item) => item.op === 'NULL_GUARD')), `an Err arm that builds another Err converts, it does not guard: ${flowsAt(result, 'src/main.rs', 'convert').join(' | ')}`);
    const { facts: guards } = await factsOf(rust, 'm.rs', 'fn f(role: Role) -> Result<i32, E> {\n    let Some(x) = find() else { return Err(E::N); };\n    match role {\n        Role::Admin => Ok(x),\n        _ => Err(E::Forbidden),\n    }\n}\n', 'f');
    assert.deepStrictEqual(guards.guards.map((guard) => [guard.kind, guard.exits]), [['null', 'return'], ['value', 'return']], 'let-else on Some is a null test; a match arm on another pattern is a value test');
  },

  async 'LIMIT, OFFSET and TOP in SQL and limit, offset, skip and take calls paginate'() {
    assert.deepStrictEqual(['SELECT * FROM users ORDER BY id LIMIT $1', 'SELECT id FROM users LIMIT 50 OFFSET 10', 'SELECT TOP 10 * FROM users', 'SELECT * FROM users ORDER BY id OFFSET @o ROWS FETCH NEXT 10 ROWS ONLY', 'SELECT * FROM users WHERE id = $1'].map((text) => sqlOf(text).paged), [true, true, true, true, false]);
    for (const lang of [javascript, python]) {
      for (const name of ['limit', 'offset', 'skip', 'take']) assert.strictEqual(callOp(call(name, ['query', name]), lang.vocab).op, 'PAGINATE', `${lang.name} ${name}`);
    }
    const js = "const express = require('express');\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\napp.get('/users', async (req, res) => {\n  const limit = parseInt(req.query.limit, 10) || 20;\n  const result = await pool.query('SELECT * FROM users ORDER BY id LIMIT $1', [limit]);\n  const users = result.rows.filter((u) => u.active).map((u) => ({ id: u.id, name: u.name }));\n  res.json(users);\n});\n";
    const py = 'from fastapi import FastAPI\nfrom sqlalchemy.orm import Session\n\nfrom .models import User\n\napp = FastAPI()\n\n\n@app.get("/users")\ndef list_users(limit: int, session: Session):\n    rows = session.query(User).filter(User.active == True).limit(limit).all()\n    return [{"id": r.id, "name": r.name} for r in rows]\n';
    const models = 'class User:\n    id: int\n    name: str\n    active: bool\n';
    const rs = 'use axum::{extract::State, routing::get, Json, Router};\nuse sqlx::PgPool;\n\n#[derive(sqlx::FromRow)]\npub struct Account {\n    pub id: i64,\n    pub name: String,\n}\n\npub fn router() -> Router<PgPool> {\n    Router::new().route("/accounts", get(all_accounts))\n}\n\n'
      + 'async fn all_accounts(State(pool): State<PgPool>) -> Result<Json<Vec<Account>>, AppError> {\n    let rows = sqlx::query_as::<_, Account>("SELECT id, name FROM accounts ORDER BY id LIMIT 50")\n        .fetch_all(&pool)\n        .await\n        .map_err(AppError::Db)?;\n    Ok(Json(rows))\n}\n';
    const result = await sourceFlows([{ file: 'server.js', text: js }, { file: 'app/main.py', text: py }, { file: 'app/models.py', text: models }, { file: 'src/main.rs', text: rs }]);
    holdsAll(flowsAt(result, 'server.js', 'GET /users'), ['store.read (many) -> PAGINATE > FILTER > MAP -> response'], 'JS LIMIT');
    holdsAll(flowsAt(result, 'app/main.py', 'GET /users'), ['store.read (many) -> FILTER > PAGINATE > MAP -> response'], 'Python limit()');
    holdsAll(flowsAt(result, 'src/main.rs', 'GET /accounts'), ['store.read (many) -> PAGINATE > CONVERT > PROPAGATE -> response'], 'Rust LIMIT');
  },

  async 'a presence check on several values joined by || or or is a null guard in every language, however it is spelled'() {
    const cases = [
      [javascript, 'm.js', 'function f(a, b) {\n  if (!a || !b) return;\n  if (a == null || b == null) throw new Error("x");\n  if (!(a && b)) return;\n  if (!a || a.total > 10) return;\n  if (!a || typeof b !== "string") return;\n}\n', 'f', ['null', 'null', 'null', 'value', 'type']],
      [python, 'm.py', 'def f(a, b):\n    if not a or not b:\n        return\n    if a is None or b is None:\n        raise ValueError()\n    if not (a and b):\n        return\n    if not a or a.total > 10:\n        return\n', 'f', ['null', 'null', 'null', 'value']],
      [csharp, 'M.cs', 'class A { void F(string a, string b) { if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return; if (a == null || b == null) return; if (a == null || a.Length > 3) return; } }', 'A.F', ['null', 'null', 'value']],
      [rust, 'm.rs', 'fn f(a: Option<i32>, b: Option<i32>) -> i32 {\n    if a.is_none() || b.is_none() {\n        return 0;\n    }\n    if a.is_none() || a.unwrap() > 10 {\n        return 1;\n    }\n    2\n}\n', 'f', ['null', 'value']],
    ];
    for (const [lang, file, source, name, kinds] of cases) {
      const { facts } = await factsOf(lang, file, source, name);
      assert.deepStrictEqual(facts.guards.map((guard) => guard.kind), kinds, `${lang.name} kinds`);
    }
    const js = "const express = require('express');\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\n"
      + "app.post('/a', async (req, res) => {\n  const { name, email } = req.body;\n  if (!name || !email) {\n    return res.status(400).json({ error: 'name and email required' });\n  }\n  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [name, email]);\n  res.sendStatus(201);\n});\n\n"
      + "app.post('/b', async (req, res) => {\n  const { name, email } = req.body;\n  if (name == null || email == null) {\n    return res.status(400).json({ error: 'name and email required' });\n  }\n  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [name, email]);\n  res.sendStatus(201);\n});\n";
    const py = 'from fastapi import FastAPI, HTTPException\nfrom pydantic import BaseModel\nfrom sqlalchemy.orm import Session\n\napp = FastAPI()\n\n\nclass UserIn(BaseModel):\n    name: str\n    email: str\n\n\n'
      + '@app.post("/a")\ndef create_a(payload: UserIn, session: Session):\n    if not payload.name or not payload.email:\n        raise HTTPException(status_code=400)\n    session.execute("INSERT INTO users (name, email) VALUES (:n, :e)", {"n": payload.name, "e": payload.email})\n    session.commit()\n    return {"ok": True}\n\n\n'
      + '@app.post("/b")\ndef create_b(payload: UserIn, session: Session):\n    if payload.name is None or payload.email is None:\n        raise HTTPException(status_code=400)\n    session.execute("INSERT INTO users (name, email) VALUES (:n, :e)", {"n": payload.name, "e": payload.email})\n    session.commit()\n    return {"ok": True}\n';
    const result = await sourceFlows([{ file: 'server.js', text: js }, { file: 'app/main.py', text: py }]);
    for (const route of ['POST /a', 'POST /b']) assert.deepStrictEqual(flowsAt(result, 'server.js', route), ['external.body -> NULL_GUARD -> store.write.create'], `JS ${route}`);
    for (const route of ['POST /a', 'POST /b']) holdsAll(flowsAt(result, 'app/main.py', route), ['external.body (one) -> NULL_GUARD > MAP -> store.write.create'], `Python ${route}`);
  },

  async 'a rust if let whose else gives Err(...) guards the value it binds'() {
    const rs = 'use axum::{extract::{Path, State}, routing::get, Json, Router};\nuse sqlx::PgPool;\n\n#[derive(serde::Serialize, sqlx::FromRow)]\npub struct User {\n    pub id: i64,\n    pub name: String,\n}\n\npub enum AppError {\n    NotFound,\n    Db(sqlx::Error),\n}\n\n'
      + 'pub fn router() -> Router<PgPool> {\n    Router::new().route("/a/:id", get(get_a))\n}\n\n'
      + 'async fn get_a(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    let user = sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)?;\n    if let Some(user) = user {\n        Ok(Json(user))\n    } else {\n        Err(AppError::NotFound)\n    }\n}\n';
    const result = await sourceFlows([{ file: 'src/main.rs', text: rs }]);
    assert.deepStrictEqual(flowsAt(result, 'src/main.rs', 'GET /a/:p'), ['store.read -> CONVERT > PROPAGATE > NULL_GUARD -> response']);
    const { facts } = await factsOf(rust, 'e.rs', 'fn f(a: Option<i32>, r: Result<i32, E>) -> Result<i32, E> {\n    if let Some(x) = a {\n        Ok(x)\n    } else {\n        Err(E::N)\n    }\n}\n', 'f');
    assert.deepStrictEqual(facts.guards.map((guard) => [guard.kind, guard.exits]), [['null', 'return']], 'the else of an if let on Some leaves by Err(...)');
    const { facts: other } = await factsOf(rust, 'e.rs', 'fn g(r: Result<i32, E>) -> Result<i32, E> {\n    if let Ok(x) = r {\n        Ok(x)\n    } else {\n        Err(E::N)\n    }\n}\n', 'g');
    assert.deepStrictEqual(other.guards.map((guard) => guard.exits), [null], 'the else of an if let on Ok converts the error and guards nothing');
  },

  async 'a guard whose test is a call result, like ?? throw, a let-else or a match on the call, guards that result'() {
    const cs = 'using System;\nusing System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Controllers\n{\n    public class User\n    {\n        public int Id { get; set; }\n        public string Name { get; set; }\n    }\n\n    public class NotFoundException : Exception\n    {\n    }\n\n'
      + '    public class AppDbContext : DbContext\n    {\n        public DbSet<User> Users { get; set; }\n    }\n\n    [ApiController]\n    [Route("api/users")]\n    public class UsersController : ControllerBase\n    {\n        private readonly AppDbContext _db;\n\n        public UsersController(AppDbContext db)\n        {\n            _db = db;\n        }\n\n'
      + '        [HttpGet("a/{id}")]\n        public async Task<IActionResult> GetA(int id)\n        {\n            var user = await _db.Users.FindAsync(id) ?? throw new NotFoundException();\n            return Ok(user);\n        }\n\n'
      + '        [HttpGet("b/{id}")]\n        public async Task<IActionResult> GetB(int id)\n        {\n            var user = await _db.Users.FindAsync(id);\n            if (user == null) throw new NotFoundException();\n            return Ok(user);\n        }\n    }\n}\n';
    const rs = 'use axum::{extract::{Path, State}, routing::get, Json, Router};\nuse sqlx::PgPool;\n\n#[derive(serde::Serialize, sqlx::FromRow)]\npub struct User {\n    pub id: i64,\n    pub name: String,\n}\n\npub enum AppError {\n    NotFound,\n    Db(sqlx::Error),\n}\n\n'
      + 'pub fn router() -> Router<PgPool> {\n    Router::new()\n        .route("/a/:id", get(get_a))\n        .route("/b/:id", get(get_b))\n}\n\n'
      + 'async fn get_a(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    let Some(user) = sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)? else {\n        return Err(AppError::NotFound);\n    };\n    Ok(Json(user))\n}\n\n'
      + 'async fn get_b(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<User>, AppError> {\n    match sqlx::query_as::<_, User>("SELECT id, name FROM users WHERE id = $1").bind(id).fetch_optional(&pool).await.map_err(AppError::Db)? {\n        Some(user) => Ok(Json(user)),\n        None => Err(AppError::NotFound),\n    }\n}\n';
    const csFlows = await sourceFlows([{ file: 'Api/UsersController.cs', text: cs }]);
    for (const route of ['GET /api/users/a/:p', 'GET /api/users/b/:p']) assert.deepStrictEqual(flowsAt(csFlows, 'Api/UsersController.cs', route), ['store.read -> NULL_GUARD -> response'], `C# ${route}`);
    const rsFlows = await sourceFlows([{ file: 'src/main.rs', text: rs }]);
    for (const route of ['GET /a/:p', 'GET /b/:p']) {
      const flows = functionAt(rsFlows, 'src/main.rs', route).flows.map((flow) => `${flow.source.kind} -> ${flow.ops.map((item) => item.op).join(' > ')} -> ${flow.sink.kind}`);
      assert.deepStrictEqual(flows, ['store.read -> CONVERT > PROPAGATE > NULL_GUARD -> response'], `Rust ${route}`);
    }
  },

  async 'LIMIT and OFFSET with a DB-API %s or %(name)s placeholder paginate'() {
    assert.deepStrictEqual(['SELECT id FROM users LIMIT %s OFFSET %s', 'SELECT id FROM users LIMIT %(n)s', 'SELECT id FROM users WHERE name LIKE %s'].map((text) => sqlOf(text).paged), [true, true, false]);
  },

  async 'a rust let-else, match or if let on a field of a request body, or on a tuple of fields, guards the value it binds'() {
    const head = [
      'use axum::{extract::State, routing::post, Json, Router};', 'use sqlx::PgPool;', '',
      '#[derive(serde::Serialize, sqlx::FromRow)]', 'struct User {', '    id: i64,', '    name: String,', '}', '',
      '#[derive(serde::Deserialize)]', 'struct NewUser {', '    name: Option<String>,', '    email: Option<String>,', '}', '',
      'enum AppError {', '    BadRequest,', '    Db(sqlx::Error),', '}', '',
      'fn router() -> Router<PgPool> {', '    Router::new()', '        .route("/d", post(create_d))', '        .route("/e", post(create_e))', '        .route("/f", post(create_f))',
      '        .route("/g", post(create_g))', '        .route("/h", post(create_h))', '        .route("/i", post(create_i))', '}', '',
    ];
    const insert = (bound) => [
      `    let user = sqlx::query_as::<_, User>("INSERT INTO users (email) VALUES ($1) RETURNING id, name").bind(${bound}).fetch_one(&pool).await.map_err(AppError::Db)?;`,
      '    Ok(Json(user))', '}', '',
    ];
    const handler = (name, body, bound) => [`async fn ${name}(State(pool): State<PgPool>, Json(body): Json<NewUser>) -> Result<Json<User>, AppError> {`, ...body, ...insert(bound)];
    const rs = [
      ...head,
      ...handler('create_d', ['    let (Some(name), Some(email)) = (body.name, body.email) else {', '        return Err(AppError::BadRequest);', '    };', '    let _ = name;'], 'email'),
      ...handler('create_e', ['    if body.name.is_none() || body.email.is_none() {', '        return Err(AppError::BadRequest);', '    }'], 'body.email'),
      ...handler('create_f', ['    let email = if let Some(email) = body.email { email } else { return Err(AppError::BadRequest) };'], 'email'),
      ...handler('create_g', ['    let Some(email) = body.email else {', '        return Err(AppError::BadRequest);', '    };'], 'email'),
      ...handler('create_h', ['    let email = match body.email {', '        Some(email) => email,', '        None => return Err(AppError::BadRequest),', '    };'], 'email'),
      ...handler('create_i', ['    let email = body.email.ok_or(AppError::BadRequest)?;'], 'email'),
    ].join('\n');
    const result = await sourceFlows([{ file: 'src/main.rs', text: rs }]);
    const guarded = (flow) => flow.source.kind === 'external.body' && flow.sink.kind === 'store.write.create' && flow.ops.some((item) => item.op === 'NULL_GUARD');
    for (const route of ['POST /d', 'POST /e', 'POST /f', 'POST /g', 'POST /h', 'POST /i']) {
      const flows = functionAt(result, 'src/main.rs', route).flows;
      assert.ok(flows.some(guarded) && flows.filter((flow) => flow.sink.kind === 'store.write.create').every(guarded), `${route}: ${flowsAt(result, 'src/main.rs', route).join(' | ')}`);
    }
    const { facts } = await factsOf(rust, 't.rs', 'fn f(a: Pair) -> Result<i32, E> {\n    let (Some(x), Some(y)) = (a.left, a.right) else { return Err(E::N); };\n    Ok(x + y)\n}\n', 'f');
    assert.deepStrictEqual(facts.guards.map((guard) => guard.kind), ['null'], 'a tuple of Some patterns is a null test');
  },

  async 'a presence check on an index read is a null guard, written in the test or through a variable'() {
    const js = [
      "const express = require('express');", "const { Pool } = require('pg');", '', 'const pool = new Pool();', 'const app = express();', '',
      "app.get('/c/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);", '  if (!rows[0]) {', '    return res.status(404).end();', '  }', '  res.json(rows[0]);', '});', '',
      "app.get('/d/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);", '  const user = rows[0];', '  if (!user) {', '    return res.status(404).end();', '  }', '  res.json(user);', '});', '',
      "app.get('/i/:id', async (req, res) => {", "  const result = await pool.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);", '  if (!result.rows[0]) {', '    return res.status(404).end();', '  }', '  res.json(result.rows[0]);', '});', '',
    ].join('\n');
    const py = [
      'from fastapi import FastAPI, HTTPException', 'from sqlalchemy.orm import Session', '', 'app = FastAPI()', '', '',
      '@app.get("/f/{user_id}")', 'def get_f(user_id: int, db: Session):', '    rows = db.execute("SELECT id, name FROM users WHERE id = :id", {"id": user_id}).fetchall()', '    if not rows[0]:', '        raise HTTPException(status_code=404)', '    return rows[0]', '',
    ].join('\n');
    const result = await sourceFlows([{ file: 'server.js', text: js }, { file: 'app/main.py', text: py }]);
    for (const route of ['GET /c/:p', 'GET /d/:p', 'GET /i/:p']) assert.deepStrictEqual(flowsAt(result, 'server.js', route), ['store.read -> NULL_GUARD -> response'], `JS ${route}`);
    const pyFlows = flowsAt(result, 'app/main.py', 'GET /f/:p').filter((text) => text.endsWith('-> response'));
    assert.ok(pyFlows.length && pyFlows.every((text) => text.includes('NULL_GUARD') && !text.includes('VALIDATE')), `Python: ${pyFlows.join(' | ')}`);
    const { facts } = await factsOf(csharp, 'I.cs', 'class A { void F(int[] rows, string[] names) { if (rows[0] == null) return; if (names?[0] == null) return; if (rows[0] > 3) return; } }', 'A.F');
    assert.deepStrictEqual(facts.guards.map((guard) => guard.kind), ['null', 'null', 'value'], 'C# index reads');
  },

  async 'a guard on a request part read straight from the request counts for every later read of that part'() {
    const js = [
      "const express = require('express');", "const { Pool } = require('pg');", '', 'const pool = new Pool();', 'const app = express();', '',
      "app.post('/a', async (req, res) => {", '  if (!req.body.email) {', "    return res.status(400).json({ error: 'email required' });", '  }', '  const { name, email } = req.body;', "  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [name, email]);", '  res.sendStatus(201);', '});', '',
      "app.post('/b', async (req, res) => {", '  if (!req.body.email) {', "    return res.status(400).json({ error: 'email required' });", '  }', "  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [req.body.name, req.body.email]);", '  res.sendStatus(201);', '});', '',
      "app.post('/e', async (req, res) => {", '  const body = req.body;', '  if (!body.email) {', "    return res.status(400).json({ error: 'email required' });", '  }', "  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [body.name, body.email]);", '  res.sendStatus(201);', '});', '',
      "app.post('/q', async (req, res) => {", '  if (!req.query.dryRun) {', '    return res.status(400).end();', '  }', "  await pool.query('INSERT INTO users (name, email) VALUES ($1, $2)', [req.body.name, req.body.email]);", '  res.sendStatus(201);', '});', '',
    ].join('\n');
    const result = await sourceFlows([{ file: 'server.js', text: js }]);
    for (const route of ['POST /a', 'POST /b', 'POST /e']) {
      const flows = flowsAt(result, 'server.js', route);
      assert.ok(flows.length && flows.every((text) => text === 'external.body -> NULL_GUARD -> store.write.create'), `${route}: ${flows.join(' | ')}`);
    }
    const other = flowsAt(result, 'server.js', 'POST /q').filter((text) => text.startsWith('external.body'));
    assert.ok(other.length && other.every((text) => text === 'external.body -> - -> store.write.create'), `a guard on another request part does not count for the body: ${other.join(' | ')}`);
  },

  async 'a field read through destructuring or tuple unpacking is mapped when it goes into an object or a constructor, like a field read'() {
    const js = [
      "const express = require('express');", "const { Pool } = require('pg');", "const { PrismaClient } = require('@prisma/client');", '', 'const pool = new Pool();', 'const prisma = new PrismaClient();', 'const app = express();', '',
      "app.post('/a', async (req, res) => {", '  const { name, email } = req.body;', '  const user = await prisma.user.create({ data: { name, email } });', '  res.status(201).json(user);', '});', '',
      "app.post('/b', async (req, res) => {", '  const user = await prisma.user.create({ data: { name: req.body.name, email: req.body.email } });', '  res.status(201).json(user);', '});', '',
      "app.get('/c/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name, password_hash FROM users WHERE id = $1', [req.params.id]);", '  const user = rows[0];', '  if (!user) return res.status(404).end();', '  res.json({ id: user.id, name: user.name });', '});', '',
      "app.get('/d/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name, password_hash FROM users WHERE id = $1', [req.params.id]);", '  const user = rows[0];', '  if (!user) return res.status(404).end();', '  const { id, name } = user;', '  res.json({ id, name });', '});', '',
    ].join('\n');
    const py = [
      'from fastapi import FastAPI, HTTPException', 'from pydantic import BaseModel', 'from sqlalchemy.orm import Session', '', 'app = FastAPI()', '', '',
      'class User:', '    id: int', '    name: str', '    email: str', '', '',
      'class UserIn(BaseModel):', '    name: str | None = None', '    email: str | None = None', '', '',
      '@app.post("/d")', 'def create_d(payload: UserIn, db: Session):', '    user = User(name=payload.name, email=payload.email)', '    db.add(user)', '    db.commit()', '    return user', '', '',
      '@app.post("/e")', 'def create_e(payload: UserIn, db: Session):', '    name, email = payload.name, payload.email', '    user = User(name=name, email=email)', '    db.add(user)', '    db.commit()', '    return user', '',
    ].join('\n');
    const result = await sourceFlows([{ file: 'server.js', text: js }, { file: 'app/main.py', text: py }]);
    for (const route of ['POST /a', 'POST /b']) {
      const flows = flowsAt(result, 'server.js', route).filter((text) => text.startsWith('external.body') && text.endsWith('-> port.write'));
      assert.ok(flows.length && flows.every((text) => text === 'external.body -> MAP -> port.write'), `JS ${route}: ${flowsAt(result, 'server.js', route).join(' | ')}`);
    }
    for (const route of ['GET /c/:p', 'GET /d/:p']) assert.deepStrictEqual(flowsAt(result, 'server.js', route), ['store.read -> NULL_GUARD > MAP -> response'], `JS ${route}`);
    for (const route of ['POST /d', 'POST /e']) {
      const flows = flowsAt(result, 'app/main.py', route).filter((text) => text.startsWith('external.body'));
      assert.ok(flows.length && flows.every((text) => text.includes('MAP')), `Python ${route}: ${flows.join(' | ')}`);
    }
  },

  async 'a returned choice whose one branch leaves without the tested value guards it in C# and JavaScript, like an if'() {
    const cs = [
      'using System.Threading.Tasks;', 'using Microsoft.AspNetCore.Mvc;', 'using Microsoft.EntityFrameworkCore;', '', 'namespace Api;', '',
      'public class User', '{', '    public int Id { get; set; }', '    public string Name { get; set; }', '}', '',
      'public class AppDbContext : DbContext', '{', '    public DbSet<User> Users { get; set; }', '}', '',
      '[ApiController]', '[Route("api/users")]', 'public class UsersController : ControllerBase', '{', '    private readonly AppDbContext _db;', '',
      '    public UsersController(AppDbContext db)', '    {', '        _db = db;', '    }', '',
      '    [HttpGet("a/{id}")]', '    public async Task<IActionResult> GetA(int id)', '    {', '        var user = await _db.Users.FindAsync(id);', '        return user is null ? NotFound() : Ok(user);', '    }', '',
      '    [HttpGet("b/{id}")]', '    public async Task<IActionResult> GetB(int id)', '    {', '        var user = await _db.Users.FindAsync(id);', '        return user != null ? Ok(user) : NotFound();', '    }', '',
      '    [HttpGet("d/{id}")]', '    public async Task<IActionResult> GetD(int id)', '    {', '        var user = await _db.Users.FindAsync(id);', '        if (user == null) return NotFound();', '        return Ok(user);', '    }', '}', '',
    ].join('\n');
    const js = [
      "const express = require('express');", "const { Pool } = require('pg');", '', 'const pool = new Pool();', 'const app = express();', '',
      "app.get('/b/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);", '  const user = rows[0];', '  return user ? res.json(user) : res.status(404).end();', '});', '',
      "app.get('/d/:id', async (req, res) => {", "  const { rows } = await pool.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);", '  const user = rows[0];', '  if (!user) {', '    return res.status(404).end();', '  }', '  res.json(user);', '});', '',
    ].join('\n');
    const result = await sourceFlows([{ file: 'Api/UsersController.cs', text: cs }, { file: 'server.js', text: js }]);
    for (const route of ['GET /api/users/a/:p', 'GET /api/users/b/:p', 'GET /api/users/d/:p']) assert.deepStrictEqual(flowsAt(result, 'Api/UsersController.cs', route), ['store.read -> NULL_GUARD -> response'], `C# ${route}`);
    for (const route of ['GET /b/:p', 'GET /d/:p']) assert.deepStrictEqual(flowsAt(result, 'server.js', route), ['store.read -> NULL_GUARD -> response'], `JS ${route}`);
    const choices = 'function f(a, b) {\n  return a ? a.y : a.x;\n}\nfunction g(a, b) {\n  const c = a ? b : 1;\n  return c;\n}\n';
    const shown = async (name) => (await factsOf(javascript, 'c.js', choices, name)).facts.guards.map((guard) => [guard.kind, guard.exits, guard.paramTruthy]);
    assert.deepStrictEqual(await shown('f'), [], 'a choice whose both branches read the tested value guards nothing');
    assert.deepStrictEqual(await shown('g'), [['null', null, true]], 'a choice that is not returned guards the uses in its branches, which go on');
    const { facts: csFacts } = await factsOf(csharp, 'C.cs', 'class A { object F(Order a) => a == null ? null : a.Total; }', 'A.F');
    assert.deepStrictEqual(csFacts.guards.map((guard) => [guard.kind, guard.exits, guard.paramTruthy]), [['null', 'return', false]], 'C# expression body: the way out runs when a is null');
  },

  async 'the parts of a condition that are each one value read whole are kept'() {
    const parts = (text) => valueRanges(text, 10).map(([start, end]) => text.slice(start - 10, end - 10).trim());
    assert.deepStrictEqual(parts('body.email'), ['body.email']);
    assert.deepStrictEqual(parts(' (body.name, body.email)'), ['body.name', 'body.email']);
    assert.deepStrictEqual(parts('(rows[0], x?.y, f(a), a + b)'), ['rows[0]', 'x?.y']);
    assert.deepStrictEqual(parts('a.is_none()'), []);
  },

  async 'dry-check --flows lists each flow with its place, source, cardinality, operations and sink'() {
    const dir = fixtureRepo('js');
    try {
      const text = spawnSync(process.execPath, [CLI, '--flows'], { cwd: dir, encoding: 'utf8' });
      assert.strictEqual(text.status, 0, text.stderr);
      assert.ok(text.stdout.startsWith('Data flows: '), text.stdout.slice(0, 200));
      assert.ok(text.stdout.includes('   server/routes/orders.js:64  external.route -> PARSE > SWALLOW -> call deleteOrder#0 (line 64)'), 'the delete flow is listed');
      assert.ok(text.stdout.includes('   server/routes/invoices.js:10  store.read (many) -> HANDLE > PAGINATE > FILTER -> response (line 12)'), 'cardinality is listed');
      const json = spawnSync(process.execPath, [CLI, '--flows', '--json'], { cwd: dir, encoding: 'utf8' });
      assert.strictEqual(json.status, 0, json.stderr);
      const flows = JSON.parse(json.stdout).functions.flatMap((fn) => fn.flows);
      assert.ok(flows.length > 20, `${flows.length} flows`);
      for (const flow of flows) assert.ok(flow.file && flow.source.kind && flow.sink.kind && Number.isInteger(flow.source.line) && Array.isArray(flow.ops), JSON.stringify(flow));
      assert.ok(flows.every((flow) => flow.ops.every((item) => OPS.includes(item.op))), 'every operation is canonical');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
};
