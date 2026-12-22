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
const { buildFlows } = require('../src/flow/flows');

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
 * A traced flow in short form: [unresolved] and [weak] marks, source and its place, operations, sink and its place,
 * and the functions it passes through.
 * @param {object} flow
 * @returns {string}
 */
function tracedText(flow) {
  const marks = `${flow.resolved ? '' : '[unresolved] '}${flow.weak ? '[weak] ' : ''}`;
  const end = (item) => `${item.kind}${item.callee ? ` ${item.callee}` : ''} ${item.file}:${item.line}`;
  return `${marks}${end(flow.source)} -> ${flow.ops.map((item) => item.op).join(' > ') || '-'} -> ${end(flow.sink)} via ${flow.via.map((hop) => hop.function).join(' > ')}`;
}

/**
 * Asserts that a list holds every expected item.
 * @param {string[]} list
 * @param {string[]} expected
 * @param {string} where
 */
function holdsAll(list, expected, where) {
  for (const item of expected) assert.ok(list.includes(item), `${where}: no flow "${item}"; flows:\n${list.join('\n')}`);
}

/**
 * The module facts of one source text.
 * @param {object} lang
 * @param {string} file
 * @param {string} text
 * @returns {Promise<object>}
 */
async function moduleFacts(lang, file, text) {
  await prepare([file]);
  return fingerprint(lang, file, text, new Map(), { consistency: true }).flow.module;
}

/**
 * Copies a fixture folder into a new git repo with one commit.
 * @param {string} folder
 * @returns {string} the repo folder
 */
function fixtureRepo(folder) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-trace-'));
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
  async 'each language reads a module path as the file of the codebase it names'() {
    const js = new Set(['web/src/lib/db.ts', 'web/src/repos/index.ts', 'server/db.js', 'server/repos/orderRepo.js']);
    assert.deepStrictEqual([
      javascript.resolveModule('server/routes/orders.js', '../repos/orderRepo', js),
      javascript.resolveModule('web/src/routes.ts', '@/lib/db', js),
      javascript.resolveModule('web/src/routes.ts', '~/repos', js),
      javascript.resolveModule('server/app.js', 'express', js),
    ], ['server/repos/orderRepo.js', 'web/src/lib/db.ts', 'web/src/repos/index.ts', null], 'JavaScript: relative, alias under a nested src folder, index file, package');
    const py = new Set(['app/db.py', 'svc/app/repos/__init__.py', 'svc/app/repos/orders.py', 'a/x.py', 'b/x.py']);
    assert.deepStrictEqual(['app.db', 'app.repos', 'app.repos.orders', 'x', 'requests'].map((module) => python.resolveModule('svc/app/main.py', module, py)), ['app/db.py', 'svc/app/repos/__init__.py', 'svc/app/repos/orders.py', null, null], 'Python: from the root, a package, under a package root, ambiguous, outside');
    const rs = new Set(['shop/src/main.rs', 'shop/src/repo.rs', 'shop/src/handlers/mod.rs', 'shop/src/handlers/orders.rs', 'shop/src/handlers/checks.rs']);
    assert.deepStrictEqual([
      rust.resolveModule('shop/src/handlers/orders.rs', 'crate::repo', rs),
      rust.resolveModule('shop/src/handlers/orders.rs', 'super::checks', rs),
      rust.resolveModule('shop/src/handlers/orders.rs', 'self', rs),
      rust.resolveModule('shop/src/main.rs', 'handlers::orders', rs),
      rust.resolveModule('shop/src/handlers/orders.rs', 'crate', rs),
      rust.resolveModule('shop/src/main.rs', 'sqlx::query', rs),
      rust.resolveModule('shop/src/main.rs', 'super::x', rs),
    ], ['shop/src/repo.rs', 'shop/src/handlers/checks.rs', 'shop/src/handlers/orders.rs', 'shop/src/handlers/orders.rs', 'shop/src/main.rs', null, null], 'Rust: crate, super, self, a mod the file declares, the crate root, another crate, above the root');
    assert.strictEqual(csharp.resolveModule('A.cs', 'Api.Data', new Set(['Api/Data.cs'])), null, 'C# reaches types through namespaces, not files');
  },

  async 'module facts give javascript imports and exports, csharp namespaces and usings, rust mods and python imports inside functions'() {
    const js = await moduleFacts(javascript, 'm.js', "import a, { b as c } from './x';\nimport * as ns from './y';\nconst d = require('./z');\nconst { e } = require('./w');\nexport * from './v';\nexport { f as g } from './u';\nexport function h() {}\nexport const api = { list() {}, get: (id) => id, h };\nmodule.exports.k = function () {};\nmodule.exports = { h, m: () => 1 };\n");
    assert.deepStrictEqual(js.imports.map((item) => `${item.name}<${item.module}#${item.member}${item.commonjs ? ' cjs' : ''}`), ['a<./x#default', 'c<./x#b', 'ns<./y#*', 'd<./z#* cjs', 'e<./w#e cjs']);
    assert.deepStrictEqual(js.stars, ['./v']);
    assert.deepStrictEqual(js.exports.map((item) => (item.module ? `${item.name}<${item.module}#${item.member}` : `${item.name}=${item.local}`)), ['g<./u#f', 'h=h', 'api=api', 'k=module.exports.k', 'h=h', 'm=module.exports.m']);
    assert.deepStrictEqual(js.decls.map((item) => `${item.name}${item.start === undefined ? '' : '()'}`), ['h()', 'api', 'module.exports.k()', 'module.exports.m()']);
    assert.deepStrictEqual(js.members.map((item) => `${item.owner}.${item.name}${item.local ? `=${item.local}` : '()'}`), ['api.list()', 'api.get()', 'api.h=h']);
    const cs = await moduleFacts(csharp, 'N.cs', 'using System;\nglobal using Microsoft.EntityFrameworkCore;\nusing static Api.Validation.Validators;\nusing Db = Dapper.SqlMapper;\nnamespace Api { namespace Data { class X {} } }\n');
    assert.deepStrictEqual(cs, { namespaces: ['Api', 'Api.Data'], usings: ['System', 'Microsoft.EntityFrameworkCore'], statics: ['Api.Validation.Validators'], globalUsings: ['Microsoft.EntityFrameworkCore'] }, 'a global using is a using of the file and of every file of its project');
    assert.deepStrictEqual(await moduleFacts(rust, 'src/main.rs', 'mod handlers;\npub mod repo;\nmod inline {\n    fn f() {}\n}\n#[cfg(test)]\nmod tests {}\nfn main() {}\n'), { mods: ['handlers', 'repo', 'inline'] });
    assert.deepStrictEqual(await moduleFacts(python, 'app/m.py', 'import os\n\ndef run():\n    from .jobs.scheduled import daily as d\n    import app.sig.flows\n    d()\n'), { imports: [{ name: 'd', module: 'app.jobs.scheduled', member: 'daily' }, { name: 'app.sig.flows', module: 'app.sig.flows', member: null }] }, 'Python names only the imports written inside functions; the top-level ones are bindings');
  },

  async 'javascript module resolution lives in javascript.js'() {
    for (const name of ['resolveModule', 'resolveExport', 'resolveLocal', 'functionOf', 'moduleTable', 'imports']) assert.strictEqual(typeof javascript[name], 'function', name);
  },

  async 'javascript traces request bodies and store reads across routes, validators and repositories'() {
    const result = await fixtureFlows('js');
    const traced = result.traced.map(tracedText);
    holdsAll(traced, [
      'external.body js/server/routes/orders.js:41 -> VALIDATE > HANDLE > TYPE_CHECK > HANDLE > TRANSACTION -> store.write.create js/server/repos/orderRepo.js:27 via (callback to router.post) > validateOrder > (callback to router.post) > insertOrder',
      'store.read js/server/repos/orderRepo.js:8 -> PAGINATE > FILTER > HANDLE > MAP -> response js/server/routes/orders.js:20 via listOrders > (callback to router.get)',
      'external.route js/server/routes/orders.js:64 -> PARSE > SWALLOW -> store.write.delete js/server/repos/orderRepo.js:50 via (callback to router.delete) > deleteOrder',
      'net.in js/client/src/api/client.js:10 -> NULL_GUARD > VALIDATE > PARSE -> held js/client/src/pages/OrdersPage.jsx:13 via request > list > loadOrders > OrdersPage > (callback to useEffect)',
    ], 'js fixture');
    assert.deepStrictEqual([result.resolution.share, result.resolution.unresolved], [1, 0], JSON.stringify(result.resolution));
    assert.ok(result.traced.every((flow) => flow.via.length >= 1 && flow.via.every((hop) => hop.file && Number.isInteger(hop.line) && Array.isArray(hop.ops))), 'every hop has its function, file, line and operations');
  },

  async 'typescript links module-level instances, renamed re-exports, aliases, interfaces with one implementer and components'() {
    const result = await sourceFlows([
      { file: 'web/src/lib/db.ts', text: "import { Pool } from 'pg';\n\nexport const pool = new Pool();\n" },
      { file: 'web/src/repos/orderRepo.ts', text: "import { pool } from '@/lib/db';\nimport { Order, OrderRepo } from './types';\n\nexport class SqlOrderRepo implements OrderRepo {\n  async save(order: Order): Promise<void> {\n    await pool.query('INSERT INTO orders (id, total) VALUES ($1, $2)', [order.id, order.total]);\n  }\n}\n" },
      { file: 'web/src/repos/types.ts', text: 'export interface Order {\n  id: number;\n  total: number;\n}\n\nexport interface OrderRepo {\n  save(order: Order): Promise<void>;\n}\n' },
      { file: 'web/src/repos/index.ts', text: "export * from './orderRepo';\nexport { checkOrder as validate } from './check';\n" },
      { file: 'web/src/repos/check.ts', text: "import { Order } from './types';\n\nexport function checkOrder(order: Order): Order {\n  if (!order.id) throw new Error('id');\n  return order;\n}\n" },
      { file: 'web/src/services/orders.ts', text: "import { OrderRepo, Order } from '../repos/types';\nimport * as repos from '../repos';\n\nexport class OrderService {\n  constructor(private repo: OrderRepo) {}\n\n  async place(order: Order): Promise<void> {\n    const checked = repos.validate(order);\n    await this.repo.save(checked);\n  }\n}\n" },
      { file: 'web/src/routes.ts', text: "import express from 'express';\nimport { OrderService } from './services/orders';\nimport { SqlOrderRepo } from '@/repos';\n\nconst app = express();\nconst service = new OrderService(new SqlOrderRepo());\n\napp.post('/orders', async (req, res) => {\n  await service.place(req.body);\n  res.sendStatus(201);\n});\n" },
      { file: 'web/src/ui/OrderList.jsx', text: 'export function OrderList({ orders, title }) {\n  return <ul title={title}>{orders.map((o) => <li key={o.id}>{o.total}</li>)}</ul>;\n}\n' },
      { file: 'web/src/ui/Page.jsx', text: "import { useSelector } from 'react-redux';\nimport { OrderList } from './OrderList';\n\nexport default function Page() {\n  const orders = useSelector((state) => state.orders.items);\n  return <OrderList orders={orders} title=\"Orders\" />;\n}\n" },
    ]);
    assert.deepStrictEqual(result.traced.map(tracedText).sort(), [
      'external.body web/src/routes.ts:9 -> VALIDATE > NULL_GUARD -> store.write.create web/src/repos/orderRepo.ts:6 via (callback to app.post) > OrderService.place > checkOrder > OrderService.place > SqlOrderRepo.save',
      'held web/src/ui/Page.jsx:5 -> MAP -> ui web/src/ui/OrderList.jsx:2 via Page > OrderList',
    ]);
    const list = result.functions.find((fn) => fn.name === 'OrderList');
    assert.deepStrictEqual([...new Set(list.flows.map((flow) => `${flow.source.param}.${flow.source.field}`))].sort(), ['0.orders', '0.title'], 'a destructured parameter gives one source per field');
  },

  async 'python traces through imported modules, typed fields set in __init__, module-level instances and super()'() {
    const fixture = await fixtureFlows('py');
    holdsAll(fixture.traced.map(tracedText), [
      'external.body py/app/routers/orders.py:40 -> NULL_GUARD > TRANSACTION -> store.write.create py/app/repos/orders.py:21 via create_order > insert_order',
      'store.read py/app/repos/orders.py:6 -> PAGINATE > FILTER > NULL_GUARD > MAP -> response py/app/routers/orders.py:26 via list_orders > list_orders > to_order_view > list_orders',
      'external.route py/app/routers/orders.py:60 -> SWALLOW > TRANSACTION -> store.write.delete py/app/repos/orders.py:45 via delete_order > delete_order',
    ], 'py fixture');
    const result = await sourceFlows([
      { file: 'svc/app/db.py', text: 'import psycopg\n\nconn = psycopg.connect()\n' },
      { file: 'svc/app/repos/base.py', text: 'class BaseRepo:\n    def __init__(self, conn):\n        self.conn = conn\n' },
      { file: 'svc/app/repos/orders.py', text: 'from .base import BaseRepo\n\n\nclass OrderRepo(BaseRepo):\n    def __init__(self, conn):\n        super().__init__(conn)\n\n    def save(self, order, *, audit=False):\n        self.conn.execute("INSERT INTO orders (id, total) VALUES (%s, %s)", (order.id, order.total))\n' },
      { file: 'svc/app/services.py', text: 'from app.repos.orders import OrderRepo\n\n\nclass OrderService:\n    def __init__(self, repo: OrderRepo):\n        self.repo = repo\n\n    def place(self, order):\n        if order is None:\n            raise ValueError("order")\n        self.repo.save(order=order)\n' },
      { file: 'svc/app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app import services\nfrom app.repos.orders import OrderRepo\nfrom app.db import conn\n\napp = FastAPI()\nservice = services.OrderService(OrderRepo(conn))\n\n\nclass OrderIn(BaseModel):\n    id: int\n    total: float\n\n\n@app.post("/orders")\ndef create(body: OrderIn):\n    service.place(body)\n    return {"ok": True}\n' },
    ]);
    assert.deepStrictEqual(result.traced.map(tracedText).filter((text) => text.startsWith('external.body')), ['external.body svc/app/main.py:18 -> NULL_GUARD -> store.write.create svc/app/repos/orders.py:9 via create > OrderService.place > OrderRepo.save']);
    const init = result.functions.find((fn) => fn.name === 'OrderRepo.__init__');
    assert.deepStrictEqual(init.flows.map((flow) => `${flow.sink.kind} ${flow.sink.callee}`), ['call __init__'], 'super().__init__ goes to the base class');
  },

  async 'csharp follows constructor-injected interfaces to their one implementation and static calls through namespaces'() {
    const shared = [
      { file: 'Api/Data/IOrderRepository.cs', text: 'using System.Threading.Tasks;\nusing Api.Models;\n\nnamespace Api.Data;\n\npublic interface IOrderRepository\n{\n    Task Add(Order order);\n}\n' },
      { file: 'Api/Data/OrderRepository.cs', text: 'using System.Threading.Tasks;\nusing Api.Models;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Data;\n\npublic class OrderRepository : IOrderRepository\n{\n    private readonly ShopDbContext _db;\n\n    public OrderRepository(ShopDbContext db)\n    {\n        _db = db;\n    }\n\n    public async Task Add(Order order)\n    {\n        _db.Orders.Add(order);\n        await _db.SaveChangesAsync();\n    }\n}\n\npublic class ShopDbContext : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n' },
      { file: 'Api/Models/Order.cs', text: 'namespace Api.Models;\n\npublic class Order\n{\n    public int Id { get; set; }\n    public decimal Total { get; set; }\n}\n' },
      { file: 'Api/Validation/Validators.cs', text: 'using Api.Models;\n\nnamespace Api.Validation;\n\npublic static class Validators\n{\n    public static Order Check(Order order)\n    {\n        if (order == null) throw new System.ArgumentNullException();\n        return order;\n    }\n}\n' },
      { file: 'Legacy/Validators.cs', text: 'namespace Legacy.Validation;\n\npublic static class Validators\n{\n    public static object Check(object order)\n    {\n        return order;\n    }\n}\n' },
      { file: 'Api/Controllers/OrdersController.cs', text: 'using System.Threading.Tasks;\nusing Api.Data;\nusing Api.Models;\nusing Api.Validation;\nusing Microsoft.AspNetCore.Mvc;\n\nnamespace Api.Controllers;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly IOrderRepository _repo;\n\n    public OrdersController(IOrderRepository repo)\n    {\n        _repo = repo;\n    }\n\n    [HttpPost]\n    public async Task<IActionResult> Create([FromBody] Order order)\n    {\n        var checkedOrder = Validators.Check(order);\n        await _repo.Add(checkedOrder);\n        return Ok();\n    }\n}\n' },
    ];
    const result = await sourceFlows(shared);
    assert.deepStrictEqual(result.traced.map(tracedText), ['external.body Api/Controllers/OrdersController.cs:21 -> VALIDATE > NULL_GUARD -> store.write.create Api/Data/OrderRepository.cs:18 via OrdersController.Create > Validators.Check > OrdersController.Create > OrderRepository.Add']);
    const second = { file: 'Api/Data/CachedOrderRepository.cs', text: 'using System.Threading.Tasks;\nusing Api.Models;\n\nnamespace Api.Data;\n\npublic class CachedOrderRepository : IOrderRepository\n{\n    public Task Add(Order order)\n    {\n        return Task.CompletedTask;\n    }\n}\n' };
    const ambiguous = await sourceFlows([...shared, second]);
    assert.deepStrictEqual(ambiguous.traced.map(tracedText), ['[unresolved] external.body Api/Controllers/OrdersController.cs:21 -> VALIDATE > NULL_GUARD -> call Add Api/Controllers/OrdersController.cs:24 via OrdersController.Create > Validators.Check > OrdersController.Create'], 'two implementations: the call is unresolved, never guessed');
    assert.deepStrictEqual([ambiguous.resolution.calls, ambiguous.resolution.strong, ambiguous.resolution.unresolved], [2, 1, 1]);
    const fixture = await fixtureFlows('cs');
    holdsAll(fixture.traced.map(tracedText), ['store.read cs/Shop.Api/Controllers/OrdersController.cs:43 -> NULL_GUARD > MAP -> response cs/Shop.Api/Controllers/OrdersController.cs:48 via OrdersController.Get > OrdersController.ToDto > OrdersController.Get'], 'cs fixture');
  },

  async 'rust follows use paths, mod declarations, super, impl types and a trait object with one impl'() {
    const fixture = await fixtureFlows('rs');
    holdsAll(fixture.traced.map(tracedText), [
      'external.body rs/src/handlers/orders.rs:31 -> VALIDATE > CONVERT > PROPAGATE > TRANSACTION > PROPAGATE -> store.write.create rs/src/repo.rs:22 via create_order > insert_order',
      'store.read rs/src/repo.rs:14 -> PROPAGATE > CRASH > NULL_GUARD > MAP -> response rs/src/handlers/orders.rs:28 via find_order > get_order > <OrderView as From>::from > get_order',
    ], 'rs fixture');
    const result = await sourceFlows([
      { file: 'shop/src/main.rs', text: 'mod handlers;\nmod repo;\nmod models;\n\nuse axum::{routing::post, Router};\n\nfn app() -> Router {\n    Router::new().route("/orders", post(handlers::orders::create_order))\n}\n' },
      { file: 'shop/src/models.rs', text: '#[derive(serde::Deserialize)]\npub struct NewOrder {\n    pub id: i64,\n    pub total: f64,\n}\n' },
      { file: 'shop/src/repo.rs', text: 'use async_trait::async_trait;\nuse sqlx::PgPool;\n\nuse crate::models::NewOrder;\n\n#[async_trait]\npub trait OrderRepo {\n    async fn save(&self, order: &NewOrder) -> Result<(), sqlx::Error>;\n}\n\npub struct PgOrderRepo {\n    pub pool: PgPool,\n}\n\n#[async_trait]\nimpl OrderRepo for PgOrderRepo {\n    async fn save(&self, order: &NewOrder) -> Result<(), sqlx::Error> {\n        sqlx::query("INSERT INTO orders (id, total) VALUES ($1, $2)").bind(order.id).bind(order.total).execute(&self.pool).await?;\n        Ok(())\n    }\n}\n' },
      { file: 'shop/src/handlers/mod.rs', text: 'pub mod orders;\npub mod checks;\n' },
      { file: 'shop/src/handlers/checks.rs', text: 'use crate::models::NewOrder;\n\npub fn check(order: NewOrder) -> Result<NewOrder, String> {\n    if order.total < 0.0 {\n        return Err("total".to_string());\n    }\n    Ok(order)\n}\n' },
      { file: 'shop/src/handlers/orders.rs', text: 'use std::sync::Arc;\n\nuse axum::{extract::State, Json};\n\nuse super::checks;\nuse crate::models::NewOrder;\nuse crate::repo::OrderRepo;\n\npub async fn create_order(State(repo): State<Arc<dyn OrderRepo>>, Json(body): Json<NewOrder>) -> Result<(), String> {\n    let order = checks::check(body)?;\n    repo.save(&order).await.map_err(|e| e.to_string())?;\n    Ok(())\n}\n' },
    ]);
    assert.deepStrictEqual(result.traced.map(tracedText), ['external.body shop/src/handlers/orders.rs:9 -> VALIDATE > PROPAGATE > VALIDATE > PROPAGATE > CONVERT > PROPAGATE -> store.write.create shop/src/repo.rs:18 via create_order > check > create_order > <PgOrderRepo as OrderRepo>::save']);
  },

  async 'a path longer than the depth limit, or one into a cycle of calls, ends unresolved'() {
    const chain = Array.from({ length: 10 }, (_, index) => `function f${index}(order) {\n  return ${index === 9 ? "pool.query('INSERT INTO orders (id) VALUES ($1)', [order.id])" : `f${index + 1}(order)`};\n}\n`).join('\n');
    const deep = await sourceFlows([{ file: 'server.js', text: `const express = require('express');\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\n${chain}\napp.post('/orders', async (req, res) => {\n  await f0(req.body);\n  res.sendStatus(201);\n});\n` }]);
    const body = deep.traced.filter((flow) => flow.source.kind === 'external.body');
    assert.strictEqual(body.length, 1, body.map(tracedText).join('\n'));
    assert.deepStrictEqual([body[0].resolved, body[0].via.length, body[0].via[0].function, body[0].via[7].function], [false, 8, '(callback to app.post)', 'f6']);
    const cycle = await sourceFlows([{ file: 'server.js', text: "const express = require('express');\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\nfunction a(order, n) {\n  if (n > 0) return b(order, n - 1);\n  return pool.query('INSERT INTO orders (id) VALUES ($1)', [order.id]);\n}\n\nfunction b(order, n) {\n  return a(order, n);\n}\n\napp.post('/orders', async (req, res) => {\n  await a(req.body, 3);\n  res.sendStatus(201);\n});\n" }]);
    assert.deepStrictEqual(cycle.traced.filter((flow) => flow.source.kind === 'external.body').map(tracedText).sort(), [
      '[unresolved] external.body server.js:17 -> - -> call b server.js:8 via (callback to app.post) > a',
      'external.body server.js:17 -> - -> store.write.create server.js:9 via (callback to app.post) > a',
    ]);
  },

  async 'a plain script reaches a function another script declares by name and arguments, as a weak link, and two such functions leave it unresolved'() {
    const caller = { file: 'scripts/draft.js', text: "async function sendDraft() {\n  const response = await fetch('/api/draft');\n  const order = await response.json();\n  saveOrder(order);\n}\n" };
    const saver = { file: 'scripts/save.js', text: "function saveOrder(order) {\n  return fetch('/api/orders', { method: 'POST', body: JSON.stringify(order) });\n}\n" };
    const weak = await sourceFlows([caller, saver]);
    assert.deepStrictEqual(weak.traced.map(tracedText), ['[weak] net.in scripts/draft.js:2 -> PARSE > SERIALIZE -> net.out scripts/save.js:2 via sendDraft > saveOrder']);
    assert.deepStrictEqual([weak.resolution.weak, weak.resolution.share], [1, 1]);
    const other = { file: 'scripts/other.js', text: "function saveOrder(order) {\n  return fetch('/api/orders/archive', { method: 'POST', body: JSON.stringify(order) });\n}\n" };
    const twice = await sourceFlows([caller, saver, other]);
    assert.deepStrictEqual(twice.traced.filter((flow) => flow.source.file === 'scripts/draft.js').map(tracedText), ['[unresolved] net.in scripts/draft.js:2 -> PARSE -> call saveOrder scripts/draft.js:4 via sendDraft']);
    const module = await sourceFlows([{ file: 'src/draft.js', text: `import { x } from './x';\n${caller.text}` }, saver]);
    assert.ok(!module.traced.some((flow) => flow.weak), 'a module reaches no function it does not import');
  },

  async 'a method called on a value whose type cannot be told links weakly to the one method its name and number of arguments fit, in python, javascript and rust'() {
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app import services\nfrom app.repo import OrderRepo\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    email: str\n\n\n@app.post("/orders")\ndef create(body: OrderIn):\n    return services.place(OrderRepo(), body)\n' },
      { file: 'app/services.py', text: 'def place(repo, data):\n    if not data.email:\n        raise ValueError("email")\n    return repo.save(data)\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("shop.db")\n\n    def save(self, data):\n        self.conn.execute("INSERT INTO orders (email) VALUES (?)", (data.email,))\n        return data\n' },
    ]);
    assert.deepStrictEqual(py.traced.map(tracedText).sort(), [
      '[weak] external.body app/main.py:15 -> NULL_GUARD -> response app/main.py:16 via create > place > OrderRepo.save > place > create',
      '[weak] external.body app/main.py:15 -> NULL_GUARD -> store.write.create app/repo.py:9 via create > place > OrderRepo.save',
    ], 'Python: an untyped parameter');
    assert.deepStrictEqual(py.functions.find((fn) => fn.name === 'place').flows.map((flow) => `${flow.source.kind} -> ${flow.sink.kind} ${flow.sink.callee || ''}`).sort(), ['callee -> return ', 'param -> call save', 'param -> call save'], 'repo.save is a call into the codebase, not a store port');
    const rs = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod store;\nmod service;\n\nuse axum::{extract::State, routing::post, Json, Router};\nuse std::sync::Arc;\nuse crate::service::Service;\nuse crate::store::{NewItem, PgStore};\n\nasync fn create(State(svc): State<Arc<Service<PgStore>>>, Json(body): Json<NewItem>) -> Json<NewItem> {\n    let saved = svc.add(body);\n    Json(saved)\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/a", post(create));\n}\n' },
      { file: 'svc/src/service.rs', text: 'use crate::store::{NewItem, Store};\n\npub struct Service<S: Store> {\n    store: S,\n}\n\nimpl<S: Store> Service<S> {\n    pub fn add(&self, item: NewItem) -> NewItem {\n        if item.name.is_empty() {\n            panic!("name");\n        }\n        self.store.put(item)\n    }\n}\n' },
      { file: 'svc/src/store.rs', text: 'use sqlx::PgPool;\n\npub struct NewItem {\n    pub name: String,\n}\n\npub trait Store {\n    fn put(&self, item: NewItem) -> NewItem;\n}\n\npub struct PgStore {\n    pool: PgPool,\n}\n\nimpl Store for PgStore {\n    fn put(&self, item: NewItem) -> NewItem {\n        sqlx::query("INSERT INTO items (name) VALUES ($1)").bind(&item.name).execute(&self.pool);\n        item\n    }\n}\n' },
    ]);
    holdsAll(rs.traced.map(tracedText), ['[weak] external.body svc/src/main.rs:9 -> VALIDATE -> store.write.create svc/src/store.rs:17 via create > Service::add > <PgStore as Store>::put'], 'Rust: a field typed by a generic parameter');
    const js = await sourceFlows([
      { file: 'src/routes.ts', text: "import express from 'express';\nimport { makeService } from './factory';\nimport { OrderRepo } from './repo';\n\nconst router = express.Router();\nconst service = makeService(new OrderRepo());\n\nrouter.post('/orders', async (req, res) => {\n  const out = await service.create(req.body);\n  res.json(out);\n});\nexport default router;\n" },
      { file: 'src/factory.ts', text: "import { OrderRepo } from './repo';\nexport function makeService(repo: OrderRepo) {\n  return {\n    create: async (body: any) => repo.insert(body),\n  };\n}\n" },
      { file: 'src/repo.ts', text: "import { Pool } from 'pg';\nconst pool = new Pool();\nexport class OrderRepo {\n  async insert(body: any) {\n    const r = await pool.query('INSERT INTO orders (email) VALUES ($1) RETURNING *', [body.email]);\n    return r.rows[0];\n  }\n}\n" },
    ]);
    holdsAll(js.traced.map(tracedText), ['[weak] external.body src/routes.ts:9 -> - -> store.write.create src/repo.ts:5 via (callback to router.post) > makeService > create > OrderRepo.insert'], 'JavaScript: an object a factory builds');
    assert.deepStrictEqual([py.resolution.weak, rs.resolution.weak, js.resolution.weak], [1, 1, 1]);
  },

  async 'a method call that several methods fit by name is unresolved and lowers the share of linked calls'() {
    const result = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app import services\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    email: str\n\n\n\n@app.post("/orders")\ndef create(body: OrderIn, repo):\n    return services.place(repo, body)\n' },
      { file: 'app/services.py', text: 'def place(repo, data):\n    if not data.email:\n        raise ValueError("email")\n    return repo.save(data)\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("shop.db")\n\n    def save(self, data):\n        self.conn.execute("INSERT INTO orders (email) VALUES (?)", (data.email,))\n        return data\n' },
      { file: 'app/audit.py', text: 'class AuditRepo:\n    def save(self, entry):\n        print(entry)\n' },
    ]);
    assert.deepStrictEqual(result.traced.map(tracedText).filter((text) => text.includes('external.body')), ['[unresolved] external.body app/main.py:15 -> NULL_GUARD -> call save app/services.py:4 via create > place'], 'never guessed');
    assert.deepStrictEqual([result.resolution.calls, result.resolution.strong, result.resolution.unresolved, result.resolution.share], [2, 1, 1, 0.5]);
  },

  async 'built-in method names, typed receivers, the calling method itself and calls with SQL are not linked by name'() {
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom sqlalchemy.orm import Session\n\nfrom app.cache import Cache\n\napp = FastAPI()\n\n\n@app.post("/orders")\ndef create(data: dict, session: Session):\n    conn = make()\n    check(data)\n    conn.execute("INSERT INTO orders (email) VALUES (?)", (data["email"],))\n    session.save(data)\n    return data\n\n\ndef check(data):\n    if not data.get("email"):\n        raise ValueError("email")\n\n\ndef make():\n    return Cache()\n' },
      { file: 'app/cache.py', text: 'class Cache:\n    def get(self, key):\n        return key\n\n    def execute(self, sql, params):\n        return sql\n\n    def save(self, item):\n        return item\n' },
      { file: 'app/users.py', text: 'import aiosql\n\nqueries = aiosql.from_path("sql", "asyncpg")\n\n\nclass UsersRepo:\n    async def get_user(self, conn, user_id):\n        return await queries.get_user(conn, user_id)\n' },
    ]);
    const calls = py.functions.flatMap((fn) => fn.flows).filter((flow) => flow.sink.kind === 'call' || flow.source.kind === 'callee').map((flow) => flow.sink.callee || flow.source.callee);
    assert.deepStrictEqual(calls, ['check'], 'data.get, conn.execute with SQL, session.save on an imported type and queries.get_user inside get_user stay outside the codebase');
    holdsAll(py.traced.map(tracedText), ['external.query app/main.py:10 -> VALIDATE -> store.write.create app/main.py:13 via create', 'port.read app/users.py:8 -> - -> return app/users.py:8 via UsersRepo.get_user'], 'Python');
    const cs = await sourceFlows([
      { file: 'Api/Mail.cs', text: 'namespace Api;\n\npublic class Mailer\n{\n    public void Send(object message)\n    {\n    }\n}\n' },
      { file: 'Api/OrdersController.cs', text: 'using System.Net.Http;\nusing Microsoft.AspNetCore.Mvc;\n\nnamespace Api;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly HttpClient _http;\n\n    public OrdersController(HttpClient http)\n    {\n        _http = http;\n    }\n\n    [HttpPost]\n    public IActionResult Create([FromBody] Order order)\n    {\n        _http.Send(order);\n        return Ok();\n    }\n}\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n' },
    ]);
    assert.deepStrictEqual(cs.traced.map(tracedText), ['external.body Api/OrdersController.cs:18 -> - -> net.out Api/OrdersController.cs:20 via OrdersController.Create'], 'C#: a field of a type from a namespace');
    const js = await sourceFlows([
      { file: 'src/mail.js', text: 'export class Mailer {\n  send(message) {\n    return message;\n  }\n}\n' },
      { file: 'src/server.js', text: "import express from 'express';\n\nconst app = express();\n\napp.post('/orders', (req, res) => {\n  res.send(req.body);\n});\n" },
    ]);
    assert.deepStrictEqual(js.traced.map(tracedText), ['external.body src/server.js:6 -> - -> response src/server.js:6 via (callback to app.post)'], 'JavaScript: a call that sends the response stays a response');
  },

  async 'a method called on what a constructor, a factory or a query gives back, or through fields and properties, links in every language'() {
    const js = await sourceFlows([
      { file: 'src/routes.js', text: "import express from 'express';\nimport { OrderService } from './service';\nimport { getService } from './factory';\n\nconst router = express.Router();\n\nrouter.post('/a', async (req, res) => {\n  const out = await new OrderService().create(req.body);\n  res.json(out);\n});\n\nrouter.post('/c', async (req, res) => {\n  const out = await getService().create(req.body);\n  res.json(out);\n});\n\nexport default router;\n" },
      { file: 'src/service.js', text: "import { pool } from './db';\n\nexport class OrderService {\n  async create(body) {\n    if (!body.email) throw new Error('email');\n    const r = await pool.query('INSERT INTO orders (email) VALUES ($1) RETURNING *', [body.email]);\n    return r.rows[0];\n  }\n}\n" },
      { file: 'src/factory.js', text: "import { OrderService } from './service';\n\nexport function getService() {\n  return new OrderService();\n}\n" },
      { file: 'src/db.js', text: "import { Pool } from 'pg';\n\nexport const pool = new Pool();\n" },
    ]);
    assert.deepStrictEqual(js.traced.map(tracedText).sort(), [
      '[weak] external.body src/routes.js:13 -> NULL_GUARD -> store.write.create src/service.js:6 via (callback to router.post) > OrderService.create',
      'external.body src/routes.js:8 -> NULL_GUARD -> store.write.create src/service.js:6 via (callback to router.post) > OrderService.create',
    ], 'JavaScript: a new object is of its class, and a factory result with no return type links by name');
    const rs = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod service;\nmod models;\n\nuse axum::{extract::State, routing::post, Json, Router};\nuse sqlx::PgPool;\nuse crate::models::NewItem;\nuse crate::service::ItemService;\n\nasync fn create(State(pool): State<PgPool>, Json(body): Json<NewItem>) -> Result<(), String> {\n    ItemService::new(pool).add(body).await.map_err(|e| e.to_string())?;\n    Ok(())\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/a", post(create));\n}\n' },
      { file: 'svc/src/models.rs', text: 'pub struct NewItem {\n    pub name: String,\n}\n' },
      { file: 'svc/src/service.rs', text: 'use sqlx::PgPool;\nuse crate::models::NewItem;\n\npub struct ItemService {\n    pool: PgPool,\n}\n\nimpl ItemService {\n    pub fn new(pool: PgPool) -> Self {\n        Self { pool }\n    }\n\n    pub async fn add(&self, item: NewItem) -> Result<(), sqlx::Error> {\n        if item.name.is_empty() {\n            panic!("name");\n        }\n        sqlx::query("INSERT INTO items (name) VALUES ($1)").bind(&item.name).execute(&self.pool).await?;\n        Ok(())\n    }\n}\n' },
    ]);
    assert.deepStrictEqual(rs.traced.map(tracedText), ['external.body svc/src/main.rs:9 -> CONVERT > PROPAGATE > VALIDATE > PROPAGATE -> store.write.create svc/src/service.rs:17 via create > ItemService::add'], 'Rust: Type::new(..) makes a value of the type');
    const cs = await sourceFlows([
      { file: 'Api/OrdersController.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\nusing Api.Data;\n\nnamespace Api;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly ShopDb _db;\n    private readonly IUnitOfWork _uow;\n\n    public OrdersController(ShopDb db, IUnitOfWork uow)\n    {\n        _db = db;\n        _uow = uow;\n    }\n\n    [HttpPost("a")]\n    public async Task<IActionResult> CreateA([FromBody] Order order)\n    {\n        await new OrderService(_db).Create(order);\n        return Ok();\n    }\n\n    [HttpPost("b")]\n    public async Task<IActionResult> CreateB([FromBody] Order order)\n    {\n        await _uow.Orders.Save(order);\n        return Ok();\n    }\n}\n' },
      { file: 'Api/Data/Store.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Data;\n\npublic interface IUnitOfWork\n{\n    IOrderRepository Orders { get; }\n}\n\npublic interface IOrderRepository\n{\n    Task Save(Order order);\n}\n\npublic class OrderRepository : IOrderRepository\n{\n    private readonly ShopDb _db;\n\n    public OrderRepository(ShopDb db)\n    {\n        _db = db;\n    }\n\n    public async Task Save(Order order)\n    {\n        _db.Orders.Add(order);\n        await _db.SaveChangesAsync();\n    }\n}\n\npublic class OrderService\n{\n    private readonly ShopDb _db;\n\n    public OrderService(ShopDb db)\n    {\n        _db = db;\n    }\n\n    public async Task Create(Order order)\n    {\n        if (order == null) throw new System.ArgumentNullException();\n        _db.Orders.Add(order);\n        await _db.SaveChangesAsync();\n    }\n}\n\npublic class ShopDb : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n' },
    ]);
    holdsAll(cs.traced.map(tracedText), [
      'external.body Api/OrdersController.cs:21 -> NULL_GUARD -> store.write.create Api/Data/Store.cs:44 via OrdersController.CreateA > OrderService.Create',
      'external.body Api/OrdersController.cs:28 -> - -> store.write.create Api/Data/Store.cs:27 via OrdersController.CreateB > OrderRepository.Save',
    ], 'C#: a new object is of its class, and a property of an interface leads to its one implementation');
    assert.ok(!cs.traced.some((flow) => flow.sink.kind === 'port.write'), 'neither call is a port on a type the codebase declares');
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app.uow import UnitOfWork\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    email: str\n\n\n@app.post("/orders")\ndef create(body: OrderIn):\n    uow = UnitOfWork()\n    uow.orders.add_order(body)\n    uow.commit()\n    return {"ok": True}\n' },
      { file: 'app/uow.py', text: 'import sqlite3\n\nfrom app.repo import OrderRepo\n\n\nclass UnitOfWork:\n    def __init__(self):\n        self.conn = sqlite3.connect("shop.db")\n        self.orders = OrderRepo(self.conn)\n\n    def commit(self):\n        self.conn.commit()\n' },
      { file: 'app/repo.py', text: 'class OrderRepo:\n    def __init__(self, conn):\n        self.conn = conn\n\n    def add_order(self, data):\n        self.conn.execute("INSERT INTO orders (email) VALUES (?)", (data.email,))\n' },
    ]);
    assert.deepStrictEqual(py.traced.map(tracedText), ['external.body app/main.py:14 -> - -> store.write.create app/repo.py:6 via create > OrderRepo.add_order'], 'Python: a field set in __init__ to a new object, read from a local variable');
    const chain = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod error;\nmod models;\n\nuse axum::{extract::State, routing::get, Json, Router};\nuse sqlx::PgPool;\nuse crate::error::ResultExt;\nuse crate::models::{Article, ArticleFromQuery};\n\nasync fn first(State(db): State<PgPool>) -> Result<Json<Article>, String> {\n    let article = sqlx::query_as!(ArticleFromQuery, "select title from article limit 1")\n        .fetch_one(&db)\n        .await\n        .map_err(|e| e.to_string())?\n        .into_article();\n    Ok(Json(article))\n}\n\nasync fn checked(State(db): State<PgPool>) -> Result<Json<Article>, String> {\n    let article = sqlx::query_as!(ArticleFromQuery, "select title from article limit 1")\n        .fetch_one(&db)\n        .await\n        .on_constraint("article_title_key", |_| "taken".to_string())?;\n    Ok(Json(article.into_article()))\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/first", get(first)).route("/checked", get(checked));\n}\n' },
      { file: 'svc/src/models.rs', text: 'pub struct Article {\n    pub title: String,\n}\n\npub struct ArticleFromQuery {\n    pub title: String,\n}\n\nimpl ArticleFromQuery {\n    pub fn into_article(self) -> Article {\n        Article { title: self.title }\n    }\n}\n' },
      { file: 'svc/src/error.rs', text: 'pub trait ResultExt<T> {\n    fn on_constraint(self, name: &str, f: impl FnOnce(String) -> String) -> Result<T, String>;\n}\n\nimpl<T, E: ToString> ResultExt<T> for Result<T, E> {\n    fn on_constraint(self, name: &str, f: impl FnOnce(String) -> String) -> Result<T, String> {\n        self.map_err(|e| if e.to_string().contains(name) { f(e.to_string()) } else { e.to_string() })\n    }\n}\n' },
      { file: 'svc/src/auth.rs', text: 'pub struct NewUser {\n    pub id: i64,\n}\n\npub struct AuthUser {\n    pub user_id: i64,\n}\n\nimpl AuthUser {\n    pub fn to_jwt(&self) -> String {\n        format!("{}", self.user_id)\n    }\n}\n\npub async fn login(axum::Json(body): axum::Json<NewUser>) -> String {\n    AuthUser { user_id: body.id }.to_jwt()\n}\n' },
    ]);
    const calls = chain.functions.flatMap((fn) => fn.flows).filter((flow) => flow.sink.kind === 'call' || flow.source.kind === 'callee').map((flow) => `${flow.function} ${flow.sink.callee || flow.source.callee}`);
    assert.deepStrictEqual([...new Set(calls)].sort(), ['checked into_article', 'checked on_constraint', 'first into_article', 'login to_jwt'], 'Rust: methods called on what a query macro gives back, on a Result through a trait the codebase implements, on a local holding such a value, and on a struct literal');
    assert.deepStrictEqual([chain.resolution.strong, chain.resolution.weak, chain.resolution.unresolved], [1, 3, 0], JSON.stringify(chain.resolution));
  },

  async 'calls into the codebase that no type rule links count in the share of linked calls, and flows that pass into them are not resolved'() {
    const factory = await sourceFlows([
      { file: 'Api/OrdersController.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\nusing Api.Data;\n\nnamespace Api;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly IServiceFactory _factory;\n    private readonly IOrderMapper _mapper;\n\n    public OrdersController(IServiceFactory factory, IOrderMapper mapper)\n    {\n        _factory = factory;\n        _mapper = mapper;\n    }\n\n    [HttpPost("b")]\n    public async Task<IActionResult> CreateB([FromBody] Order order)\n    {\n        await _factory.Orders().Create(order);\n        return Ok();\n    }\n\n    [HttpPost("v")]\n    public IActionResult View([FromBody] Order order)\n    {\n        return Ok(_mapper.ToView(order));\n    }\n}\n' },
      { file: 'Api/Data/OrderService.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Data;\n\npublic interface IServiceFactory\n{\n    OrderService Orders();\n}\n\npublic interface IOrderMapper\n{\n    OrderView ToView(Order order);\n}\n\npublic class OrderService\n{\n    private readonly ShopDb _db;\n\n    public OrderService(ShopDb db)\n    {\n        _db = db;\n    }\n\n    public async Task Create(Order order)\n    {\n        _db.Orders.Add(order);\n        await _db.SaveChangesAsync();\n    }\n}\n\npublic class ShopDb : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n\npublic class OrderView\n{\n    public int Id { get; set; }\n}\n' },
    ]);
    holdsAll(factory.traced.map(tracedText), [
      '[weak] external.body Api/OrdersController.cs:21 -> - -> store.write.create Api/Data/OrderService.cs:27 via OrdersController.CreateB > OrderService.Create',
      '[unresolved] external.body Api/OrdersController.cs:28 -> - -> call ToView Api/OrdersController.cs:30 via OrdersController.View',
    ], 'C#: an interface method no class implements is unresolved, and what it gives back links by name');
    assert.ok(!factory.traced.some((flow) => flow.sink.kind.startsWith('port')), 'a call on an interface the codebase declares is no port');
    assert.deepStrictEqual([factory.resolution.calls, factory.resolution.strong, factory.resolution.weak, factory.resolution.unresolved, factory.resolution.share], [3, 0, 1, 2, 0.3333], JSON.stringify(factory.resolution));
    const rs = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod error;\nmod models;\n\nuse axum::{extract::State, http::StatusCode, response::IntoResponse, routing::get, Json, Router};\nuse sqlx::PgPool;\nuse crate::models::{Article, ArticleFromQuery};\n\nasync fn first(State(db): State<PgPool>) -> Result<Json<Article>, String> {\n    let article = sqlx::query_as!(ArticleFromQuery, "select title from article limit 1")\n        .fetch_one(&db)\n        .await\n        .map_err(|e| e.to_string())?\n        .into_article();\n    Ok(Json(article))\n}\n\nasync fn echo(Json(body): Json<Article>) -> axum::response::Response {\n    (StatusCode::OK, Json(body)).into_response()\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/first", get(first)).route("/echo", axum::routing::post(echo));\n}\n' },
      { file: 'svc/src/models.rs', text: 'pub struct Article {\n    pub title: String,\n}\n\npub struct ArticleFromQuery {\n    pub title: String,\n}\n\nimpl ArticleFromQuery {\n    pub fn into_article(self) -> Article {\n        Article { title: self.title }\n    }\n}\n' },
      { file: 'svc/src/error.rs', text: 'use axum::response::{IntoResponse, Response};\n\npub struct Error;\n\nimpl IntoResponse for Error {\n    fn into_response(self) -> Response {\n        "error".into_response()\n    }\n}\n' },
    ]);
    holdsAll(rs.traced.map(tracedText), [
      '[unresolved] [weak] store.read svc/src/main.rs:9 -> PAGINATE > CONVERT > PROPAGATE -> call into_article svc/src/main.rs:9 via first',
      '[unresolved] external.body svc/src/main.rs:17 -> - -> call into_response svc/src/main.rs:18 via echo',
    ], 'Rust: a store read that passes into a codebase method is no longer a resolved flow straight to the response, and a tuple\'s method the codebase also names is unresolved');
    assert.ok(!rs.traced.some((flow) => flow.resolved && flow.source.kind === 'store.read' && flow.sink.kind === 'response'), rs.traced.map(tracedText).join('\n'));
    assert.deepStrictEqual([rs.resolution.calls, rs.resolution.weak, rs.resolution.unresolved, rs.resolution.share], [2, 1, 1, 0.5], JSON.stringify(rs.resolution));
  },

  async 'javascript links a method of an object a module exports, as itself or by name, built with new, to its class'() {
    const facts = await moduleFacts(javascript, 'r.js', 'class OrderRepo {}\nexports.audit = new AuditLog();\nmodule.exports = new OrderRepo();\n');
    assert.deepStrictEqual(facts.decls.map((item) => `${item.name}:${item.type}`), ['OrderRepo:undefined', 'exports.audit:AuditLog', 'module.exports:OrderRepo']);
    const cjs = await sourceFlows([
      { file: 'src/routes/orders.js', text: "const express = require('express');\nconst orderRepo = require('../repos/orderRepo');\nconst orderService = require('../services/orderService');\nconst { audit } = require('../audit');\n\nconst router = express.Router();\n\nrouter.post('/a', async (req, res) => {\n  const order = await orderRepo.save(req.body);\n  res.json(order);\n});\n\nrouter.post('/b', async (req, res) => {\n  const order = await orderService.create(req.body);\n  audit.record(req.body);\n  res.json(order);\n});\n\nmodule.exports = router;\n" },
      { file: 'src/repos/orderRepo.js', text: "const db = require('../db');\n\nclass OrderRepo {\n  async save(order) {\n    return db.query('INSERT INTO orders (name) VALUES ($1)', [order.name]);\n  }\n}\n\nmodule.exports = new OrderRepo();\n" },
      { file: 'src/services/orderService.js', text: "const orderRepo = require('../repos/orderRepo');\n\nmodule.exports = {\n  async create(order) {\n    if (!order) throw new Error('order');\n    return orderRepo.save(order);\n  },\n};\n" },
      { file: 'src/audit.js', text: "const db = require('./db');\n\nclass AuditLog {\n  record(entry) {\n    return db.query('INSERT INTO audit (entry) VALUES ($1)', [entry.name]);\n  }\n}\n\nexports.audit = new AuditLog();\n" },
      { file: 'src/db.js', text: "const { Pool } = require('pg');\n\nmodule.exports = new Pool();\n" },
    ]);
    assert.deepStrictEqual(cjs.traced.map(tracedText).sort(), [
      'external.body src/routes/orders.js:14 -> NULL_GUARD -> store.write.create src/repos/orderRepo.js:5 via (callback to router.post) > create > OrderRepo.save',
      'external.body src/routes/orders.js:15 -> - -> store.write.create src/audit.js:5 via (callback to router.post) > AuditLog.record',
      'external.body src/routes/orders.js:9 -> - -> store.write.create src/repos/orderRepo.js:5 via (callback to router.post) > OrderRepo.save',
    ], 'CommonJS: module.exports = new OrderRepo() and exports.audit = new AuditLog()');
    assert.deepStrictEqual([cjs.resolution.unresolved, cjs.resolution.weak, cjs.resolution.share], [0, 0, 1], JSON.stringify(cjs.resolution));
    const esm = await sourceFlows([
      { file: 'src/routes.ts', text: "import express from 'express';\nimport orderRepo from './orderRepo';\n\nconst router = express.Router();\n\nrouter.post('/a', async (req, res) => {\n  res.json(await orderRepo.save(req.body));\n});\n\nexport default router;\n" },
      { file: 'src/orderRepo.ts', text: "import { Pool } from 'pg';\n\nconst pool = new Pool();\n\nclass OrderRepo {\n  async save(order: any) {\n    return pool.query('INSERT INTO orders (name) VALUES ($1)', [order.name]);\n  }\n}\n\nexport default new OrderRepo();\n" },
    ]);
    assert.deepStrictEqual(esm.traced.map(tracedText), ['external.body src/routes.ts:7 -> - -> store.write.create src/orderRepo.ts:7 via (callback to router.post) > OrderRepo.save'], 'ES modules: export default new OrderRepo() links strongly');
  },

  async 'a method named like a built-in one links through the type the callers hand a parameter or a field, or through a generic parameter'() {
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app.services import place, remove_order, OrderService\nfrom app.repo import OrderRepo\n\napp = FastAPI()\nrepo = OrderRepo()\n\n\nclass OrderIn(BaseModel):\n    name: str\n\n\n@app.post("/orders")\ndef create(body: OrderIn):\n    return place(repo, body)\n\n\n@app.delete("/orders/{order_id}")\ndef delete(order_id: int):\n    remove_order(repo, order_id)\n    return {"ok": True}\n\n\n@app.put("/orders")\ndef change(body: OrderIn):\n    service = OrderService(OrderRepo())\n    service.change(body)\n    return {"ok": True}\n' },
      { file: 'app/services.py', text: 'def place(repo, data):\n    return repo.add(data)\n\n\ndef remove_order(repo, order_id):\n    repo.remove(order_id)\n\n\nclass OrderService:\n    def __init__(self, repo):\n        self.repo = repo\n\n    def change(self, data):\n        self.repo.update(data)\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("db.sqlite")\n\n    def add(self, data):\n        self.conn.execute("INSERT INTO orders (name) VALUES (?)", (data.name,))\n        return data\n\n    def remove(self, order_id):\n        self.conn.execute("DELETE FROM orders WHERE id = ?", (order_id,))\n\n    def update(self, data):\n        self.conn.execute("UPDATE orders SET name = ? WHERE id = 1", (data.name,))\n' },
    ]);
    assert.deepStrictEqual(py.traced.map(tracedText).sort(), [
      '[weak] external.body app/main.py:16 -> - -> response app/main.py:17 via create > place > OrderRepo.add > place > create',
      '[weak] external.body app/main.py:16 -> - -> store.write.create app/repo.py:9 via create > place > OrderRepo.add',
      '[weak] external.body app/main.py:27 -> - -> store.write.update app/repo.py:16 via change > OrderService.change > OrderRepo.update',
      '[weak] external.route app/main.py:21 -> - -> store.write.delete app/repo.py:13 via delete > remove_order > OrderRepo.remove',
    ], 'Python: repo.add, repo.remove and self.repo.update on values the callers hand');
    assert.ok(!py.functions.some((fn) => fn.flows.some((flow) => flow.source.kind.startsWith('store') && fn.file === 'app/services.py')), 'no call in services.py is read as a store port');
    assert.deepStrictEqual([py.resolution.weak, py.resolution.unresolved, py.resolution.share], [3, 0, 1], JSON.stringify(py.resolution));
    const js = await sourceFlows([
      { file: 'src/routes.js', text: "import express from 'express';\nimport { place } from './services';\nimport { OrderRepo } from './repo';\n\nconst router = express.Router();\nconst repo = new OrderRepo();\n\nrouter.post('/orders', async (req, res) => {\n  res.json(await place(repo, req.body));\n});\n\nexport default router;\n" },
      { file: 'src/services.js', text: 'export function place(repo, data) {\n  return repo.add(data);\n}\n' },
      { file: 'src/repo.js', text: "import { Pool } from 'pg';\n\nconst pool = new Pool();\n\nexport class OrderRepo {\n  async add(order) {\n    return pool.query('INSERT INTO orders (name) VALUES ($1)', [order.name]);\n  }\n}\n" },
    ]);
    assert.deepStrictEqual(js.traced.map(tracedText), ['[weak] external.body src/routes.js:9 -> - -> store.write.create src/repo.js:7 via (callback to router.post) > place > OrderRepo.add'], 'JavaScript: repo.add on a parameter the caller hands a module-level instance');
    const rs = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod store;\nmod service;\n\nuse axum::{extract::State, routing::post, Json, Router};\nuse std::sync::Arc;\nuse crate::service::Service;\nuse crate::store::{NewItem, PgStore};\n\nasync fn create(State(svc): State<Arc<Service<PgStore>>>, Json(body): Json<NewItem>) -> Json<NewItem> {\n    Json(svc.add(body))\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/a", post(create));\n}\n' },
      { file: 'svc/src/service.rs', text: 'use std::collections::HashMap;\nuse crate::store::{NewItem, Store};\n\npub struct Service<S: Store> {\n    store: S,\n    seen: HashMap<String, i64>,\n}\n\nimpl<S: Store> Service<S> {\n    pub fn add(&self, item: NewItem) -> NewItem {\n        self.seen.get(&item.name);\n        self.store.insert(item)\n    }\n}\n' },
      { file: 'svc/src/store.rs', text: 'use sqlx::PgPool;\n\npub struct NewItem {\n    pub name: String,\n}\n\npub trait Store {\n    fn insert(&self, item: NewItem) -> NewItem;\n    fn get(&self, name: &String) -> i64;\n}\n\npub struct PgStore {\n    pool: PgPool,\n}\n\nimpl Store for PgStore {\n    fn insert(&self, item: NewItem) -> NewItem {\n        sqlx::query("INSERT INTO items (name) VALUES ($1)").bind(&item.name).execute(&self.pool);\n        item\n    }\n\n    fn get(&self, name: &String) -> i64 {\n        1\n    }\n}\n' },
    ]);
    holdsAll(rs.traced.map(tracedText), ['[weak] external.body svc/src/main.rs:9 -> - -> store.write.create svc/src/store.rs:18 via create > Service::add > <PgStore as Store>::insert'], 'Rust: self.store.insert on a field typed by a generic parameter');
    const calls = rs.functions.flatMap((fn) => fn.flows).filter((flow) => flow.sink.kind === 'call').map((flow) => flow.sink.callee);
    assert.ok(!calls.includes('get'), 'self.seen.get on a HashMap stays outside the codebase');
  },

  async 'a call named like a function of the codebase that no rule links is unresolved, counts in the share and ends the flows that pass into it'() {
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app.services import place\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    name: str\n\n\n@app.post("/orders")\ndef create(body: OrderIn, repo):\n    return place(repo, body)\n' },
      { file: 'app/services.py', text: 'def place(repo, data):\n    return repo.add(data)\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("db.sqlite")\n\n    def add(self, data):\n        self.conn.execute("INSERT INTO orders (name) VALUES (?)", (data.name,))\n        return data\n' },
    ]);
    assert.deepStrictEqual(py.traced.map(tracedText).filter((text) => text.includes('external.body')), ['[unresolved] external.body app/main.py:14 -> - -> call add app/services.py:2 via create > place'], 'Python: repo.add on a value no caller tells');
    assert.ok(!py.traced.some((flow) => flow.source.kind.startsWith('store') || flow.source.kind.startsWith('port')), py.traced.map(tracedText).join('\n'));
    assert.deepStrictEqual([py.resolution.calls, py.resolution.strong, py.resolution.unresolved, py.resolution.share], [2, 1, 1, 0.5], JSON.stringify(py.resolution));
    const js = await sourceFlows([
      { file: 'src/routes.js', text: "import express from 'express';\nimport { show } from './services';\n\nconst router = express.Router();\n\nrouter.get('/orders/:id', async (req, res) => {\n  res.json(await show(req.app.locals.repo, req.params.id));\n});\n\nexport default router;\n" },
      { file: 'src/services.js', text: 'export function show(repo, id) {\n  return repo.get(id);\n}\n' },
      { file: 'src/repo.js', text: "import { Pool } from 'pg';\n\nconst pool = new Pool();\n\nexport function query(text) {\n  return text;\n}\n\nexport class OrderRepo {\n  async get(id) {\n    const r = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);\n    return r.rows[0];\n  }\n}\n" },
    ]);
    assert.deepStrictEqual(js.traced.map(tracedText).filter((text) => text.includes('external.route')), ['[unresolved] external.route src/routes.js:7 -> - -> call get src/services.js:2 via (callback to router.get) > show'], 'JavaScript: repo.get on a value no caller tells');
    assert.ok(js.traced.some((flow) => flow.source.kind === 'store.read' && flow.source.file === 'src/repo.js'), 'pool.query on a package object stays a port, though the codebase has a function named query');
    assert.deepStrictEqual([js.resolution.calls, js.resolution.strong, js.resolution.unresolved, js.resolution.share], [2, 1, 1, 0.5], JSON.stringify(js.resolution));
  },

  async 'a call that leaves out optional arguments, or hands several to a variadic parameter, links in every language'() {
    const ts = await sourceFlows([
      { file: 'src/app.ts', text: "import express from 'express';\nimport { makeService } from './service';\n\nconst app = express();\nconst service = makeService();\n\napp.post('/a', async (req, res) => {\n  const order = await service.createOrder(req.body);\n  res.json(order);\n});\n\napp.post('/b', async (req, res) => {\n  const order = await service.createDraft(req.body);\n  res.json(order);\n});\n\nexport default app;\n" },
      { file: 'src/service.ts', text: "import { pool } from './db';\n\nexport function makeService() {\n  return {\n    async createOrder(data: { name: string }, options?: { tx?: unknown }) {\n      if (!data.name) throw new Error('name');\n      const { rows } = await pool.query('INSERT INTO orders (name) VALUES ($1) RETURNING *', [data.name]);\n      return rows[0];\n    },\n    async createDraft(data: { name: string }, options = {}) {\n      const { rows } = await pool.query('INSERT INTO drafts (name) VALUES ($1) RETURNING *', [data.name]);\n      return rows[0];\n    },\n  };\n}\n" },
      { file: 'src/db.ts', text: "import { Pool } from 'pg';\nexport const pool = new Pool();\n" },
    ]);
    assert.deepStrictEqual(ts.traced.map(tracedText).sort(), [
      '[weak] external.body src/app.ts:13 -> - -> store.write.create src/service.ts:11 via (callback to app.post) > makeService > createDraft',
      '[weak] external.body src/app.ts:8 -> NULL_GUARD -> store.write.create src/service.ts:7 via (callback to app.post) > makeService > createOrder',
    ], 'TypeScript: an optional parameter written with ? may be left out, like one with a default');
    assert.deepStrictEqual([ts.resolution.weak, ts.resolution.unresolved, ts.resolution.share], [2, 0, 1], JSON.stringify(ts.resolution));
    const js = await sourceFlows([
      { file: 'app.js', text: "const express = require('express');\nconst makeService = require('./service');\nconst repo = require('./repo');\n\nconst app = express();\nconst service = makeService(repo);\n\napp.post('/a', async (req, res) => {\n  const order = await service.createOrder(req.body);\n  res.json(order);\n});\n\napp.post('/b', async (req, res) => {\n  const order = await service.saveDraft(req.body);\n  res.json(order);\n});\n\nmodule.exports = app;\n" },
      { file: 'service.js', text: "module.exports = function makeService(repo) {\n  return {\n    async createOrder(data, options) {\n      const opts = options || {};\n      if (!data.name) throw new Error('name');\n      return repo.insertOrder(data, opts.tx);\n    },\n    async saveDraft(...parts) {\n      return repo.insertOrder(parts[0]);\n    },\n  };\n};\n" },
      { file: 'repo.js', text: "const db = require('./db');\n\nasync function insertOrder(data, tx) {\n  const client = tx || db;\n  const { rows } = await client.query('INSERT INTO orders (name) VALUES ($1) RETURNING *', [data.name]);\n  return rows[0];\n}\n\nmodule.exports = { insertOrder };\n" },
      { file: 'db.js', text: "const { Pool } = require('pg');\nmodule.exports = new Pool();\n" },
    ]);
    assert.ok(!js.functions.some((fn) => fn.file !== 'repo.js' && fn.flows.some((flow) => /^(store|port)/.test(flow.source.kind) || /^store/.test(flow.sink.kind))), js.functions.flatMap((fn) => fn.flows.map((flow) => `${fn.name}: ${flow.source.kind} -> ${flow.sink.kind}`)).join('\n'));
    assert.deepStrictEqual(js.traced.map(tracedText).sort(), [
      '[unresolved] [weak] external.body app.js:14 -> - -> call insertOrder service.js:9 via (callback to app.post) > makeService > saveDraft',
      '[unresolved] [weak] external.body app.js:9 -> NULL_GUARD -> call insertOrder service.js:6 via (callback to app.post) > makeService > createOrder',
    ], 'JavaScript: a parameter with no default may be left out, so service.createOrder links and repo.insertOrder(parts[0]) is no store port');
    assert.deepStrictEqual([js.resolution.weak, js.resolution.unresolved], [2, 2], JSON.stringify(js.resolution));
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\n\nfrom app.services import place, place_many, place_fields\n\napp = FastAPI()\n\n\n@app.post("/a")\ndef a(body: dict):\n    return place(body)\n\n\n@app.post("/b")\ndef b(body: dict):\n    return place_many(body)\n\n\n@app.post("/c")\ndef c(body: dict):\n    return place_fields(body)\n' },
      { file: 'app/services.py', text: 'from app.wiring import get_repo\n\n\ndef place(data):\n    repo = get_repo()\n    return repo.store_order(data)\n\n\ndef place_many(data):\n    repo = get_repo()\n    return repo.store_all(None, data)\n\n\ndef place_fields(data):\n    repo = get_repo()\n    return repo.store_fields(None, row=data)\n' },
      { file: 'app/wiring.py', text: 'from app.repo import OrderRepo\n\n\ndef get_repo():\n    return OrderRepo()\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("db.sqlite")\n\n    def store_order(self, data, **kwargs):\n        self.conn.execute("INSERT INTO orders (name) VALUES (?)", (data["name"],))\n        return data\n\n    def store_all(self, *items):\n        for item in items:\n            self.conn.execute("INSERT INTO orders (name) VALUES (?)", (item["name"],))\n        return items\n\n    def store_fields(self, key, **fields):\n        self.conn.execute("INSERT INTO orders (name) VALUES (?)", (fields["row"],))\n        return key\n' },
    ]);
    holdsAll(py.traced.map(tracedText), [
      '[weak] external.query app/main.py:9 -> - -> store.write.create app/repo.py:9 via a > place > OrderRepo.store_order',
      '[weak] external.query app/main.py:14 -> - -> store.write.create app/repo.py:14 via b > place_many > OrderRepo.store_all',
      '[weak] external.query app/main.py:19 -> - -> store.write.create app/repo.py:18 via c > place_fields > OrderRepo.store_fields',
    ], 'Python: **kwargs takes no argument or a keyword no other parameter has, and *items takes two, the second handed to it by place_many');
    assert.ok(!py.traced.some((flow) => flow.source.kind.startsWith('store')), py.traced.map(tracedText).join('\n'));
    assert.deepStrictEqual([py.resolution.unresolved, py.resolution.share], [0, 1], JSON.stringify(py.resolution));
    const cs = await sourceFlows([
      { file: 'Api/Models/Order.cs', text: 'namespace Api.Models;\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n' },
      { file: 'Api/Data/OrderStore.cs', text: 'using Api.Models;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Data;\n\npublic class ShopDbContext : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n\npublic static class OrderStore\n{\n    public static void Save(ShopDbContext db, Order order)\n    {\n    }\n\n    public static void Save(ShopDbContext db, Order order, string reason, params string[] tags)\n    {\n        if (order == null) throw new System.ArgumentNullException();\n        db.Orders.Add(order);\n    }\n}\n' },
      { file: 'Api/Controllers/OrdersController.cs', text: 'using Api.Data;\nusing Api.Models;\nusing Microsoft.AspNetCore.Mvc;\n\nnamespace Api.Controllers;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly ShopDbContext _db;\n\n    public OrdersController(ShopDbContext db)\n    {\n        _db = db;\n    }\n\n    [HttpPost]\n    public IActionResult Create([FromBody] Order order)\n    {\n        OrderStore.Save(_db, order, "create", "web", "api");\n        return Ok();\n    }\n}\n' },
    ]);
    holdsAll(cs.traced.map(tracedText), ['external.body Api/Controllers/OrdersController.cs:19 -> NULL_GUARD -> store.write.create Api/Data/OrderStore.cs:20 via OrdersController.Create > OrderStore.Save'], 'C#: the overload with a params array takes five arguments');
    assert.deepStrictEqual([cs.resolution.strong, cs.resolution.unresolved], [1, 0], JSON.stringify(cs.resolution));
  },

  async 'the argument count picks among same-named functions by their required, optional and variadic parameters in every language'() {
    const py = await sourceFlows([
      { file: 'app/main.py', text: 'from fastapi import FastAPI\n\nfrom app.services import place\n\napp = FastAPI()\n\n\n@app.post("/a")\ndef a(body: dict):\n    return place(body)\n' },
      { file: 'app/services.py', text: 'from app.wiring import get_repo\n\n\ndef place(data):\n    repo = get_repo()\n    return repo.store_order(data)\n' },
      { file: 'app/wiring.py', text: 'from app.repo import OrderRepo\n\n\ndef get_repo():\n    return OrderRepo()\n' },
      { file: 'app/repo.py', text: 'import sqlite3\n\n\nclass OrderRepo:\n    def __init__(self):\n        self.conn = sqlite3.connect("db.sqlite")\n\n    def store_order(self, data, /, *, tx=None):\n        self.conn.execute("INSERT INTO orders (name) VALUES (?)", (data["name"],))\n        return data\n' },
      { file: 'app/audit.py', text: 'class AuditRepo:\n    def store_order(self, data, note, *, level):\n        print(data, note, level)\n' },
    ]);
    holdsAll(py.traced.map(tracedText), ['[weak] external.query app/main.py:9 -> - -> store.write.create app/repo.py:9 via a > place > OrderRepo.store_order'], 'Python: a keyword-only parameter with a default may be left out, one with no default may not, and / and * are no parameters');
    assert.deepStrictEqual([py.resolution.weak, py.resolution.unresolved], [1, 0], JSON.stringify(py.resolution));
    const cs = await sourceFlows([
      { file: 'Api/Models/Order.cs', text: 'namespace Api.Models;\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n' },
      { file: 'Api/Data/OrderStore.cs', text: 'using Api.Models;\nusing Microsoft.EntityFrameworkCore;\n\nnamespace Api.Data;\n\npublic class ShopDbContext : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n\npublic static class OrderStore\n{\n    public static void Save(ShopDbContext db, Order order, string reason = "web", bool audit = false)\n    {\n        if (order == null) throw new System.ArgumentNullException();\n        db.Orders.Add(order);\n    }\n\n    public static void Save(ShopDbContext db, int id, string a, string b)\n    {\n    }\n}\n' },
      { file: 'Api/Controllers/OrdersController.cs', text: 'using Api.Data;\nusing Api.Models;\nusing Microsoft.AspNetCore.Mvc;\n\nnamespace Api.Controllers;\n\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase\n{\n    private readonly ShopDbContext _db;\n\n    public OrdersController(ShopDbContext db)\n    {\n        _db = db;\n    }\n\n    [HttpPost]\n    public IActionResult Create([FromBody] Order order)\n    {\n        OrderStore.Save(_db, order);\n        return Ok();\n    }\n}\n' },
    ]);
    holdsAll(cs.traced.map(tracedText), ['external.body Api/Controllers/OrdersController.cs:19 -> NULL_GUARD -> store.write.create Api/Data/OrderStore.cs:16 via OrdersController.Create > OrderStore.Save'], 'C#: the overload whose optional parameters are left out takes two arguments');
    assert.deepStrictEqual([cs.resolution.strong, cs.resolution.unresolved], [1, 0], JSON.stringify(cs.resolution));
    const rs = await sourceFlows([
      { file: 'svc/src/main.rs', text: 'mod store;\nmod service;\n\nuse axum::{extract::State, routing::post, Json, Router};\nuse std::sync::Arc;\nuse crate::service::Service;\nuse crate::store::{NewItem, PgStore};\n\nasync fn create(State(svc): State<Arc<Service<PgStore>>>, Json(body): Json<NewItem>) -> Json<NewItem> {\n    let saved = svc.add(body);\n    Json(saved)\n}\n\nfn main() {\n    let _app: Router = Router::new().route("/a", post(create));\n}\n' },
      { file: 'svc/src/service.rs', text: 'use crate::store::{NewItem, Store};\n\npub struct Service<S: Store> {\n    store: S,\n}\n\nimpl<S: Store> Service<S> {\n    pub fn add(&self, item: NewItem) -> NewItem {\n        self.store.put(item)\n    }\n}\n' },
      { file: 'svc/src/store.rs', text: 'use sqlx::PgPool;\n\npub struct NewItem {\n    pub name: String,\n}\n\npub trait Store {\n    fn put(&self, item: NewItem) -> NewItem;\n}\n\npub struct PgStore {\n    pool: PgPool,\n}\n\nimpl Store for PgStore {\n    fn put(&self, item: NewItem) -> NewItem {\n        sqlx::query("INSERT INTO items (name) VALUES ($1)").bind(&item.name).execute(&self.pool);\n        item\n    }\n}\n\npub struct Audit;\n\nimpl Audit {\n    pub fn put(&self, item: NewItem, note: &str) -> NewItem {\n        println!("{}", note);\n        item\n    }\n}\n' },
    ]);
    holdsAll(rs.traced.map(tracedText), ['[weak] external.body svc/src/main.rs:9 -> - -> store.write.create svc/src/store.rs:17 via create > Service::add > <PgStore as Store>::put'], 'Rust: every parameter is required, so Audit::put does not fit one argument');
    assert.deepStrictEqual([rs.resolution.weak, rs.resolution.unresolved], [1, 0], JSON.stringify(rs.resolution));
  },

  async 'dry-check --flows lists traced flows with the functions they pass through and the share of linked calls'() {
    const dir = fixtureRepo('js');
    try {
      const text = spawnSync(process.execPath, [CLI, '--flows'], { cwd: dir, encoding: 'utf8' });
      assert.strictEqual(text.status, 0, text.stderr);
      assert.ok(/Traced flows: \d+, \d+ resolved\. Calls that carry data: \d+, 100% linked \(\d+ strong, 0 weak, 0 unresolved\)\./.test(text.stdout), text.stdout.slice(text.stdout.indexOf('Traced flows')).slice(0, 300));
      assert.ok(text.stdout.includes('   external.route server/routes/orders.js:64 -> PARSE > SWALLOW -> store.write.delete server/repos/orderRepo.js:50\n      via (callback to router.delete) (server/routes/orders.js:64) > deleteOrder (server/repos/orderRepo.js:49)'), 'the delete flow is listed with its via chain');
      const json = JSON.parse(spawnSync(process.execPath, [CLI, '--flows', '--json'], { cwd: dir, encoding: 'utf8' }).stdout);
      assert.ok(json.traced.length > 20 && json.resolution.calls > 0, JSON.stringify(json.resolution));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const ambiguous = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-trace-'));
    try {
      const sources = {
        'app/main.py': 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\nfrom app import services\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    email: str\n\n\n@app.post("/orders")\ndef create(body: OrderIn, repo):\n    return services.place(repo, body)\n',
        'app/services.py': 'def place(repo, data):\n    return repo.save(data)\n',
        'app/repo.py': 'class OrderRepo:\n    def save(self, data):\n        return data\n',
        'app/audit.py': 'class AuditRepo:\n    def save(self, entry):\n        return entry\n',
      };
      for (const [file, text] of Object.entries(sources)) {
        fs.mkdirSync(path.dirname(path.join(ambiguous, file)), { recursive: true });
        fs.writeFileSync(path.join(ambiguous, file), text);
      }
      const git = (args) => execFileSync('git', args, { cwd: ambiguous, stdio: 'ignore' });
      git(['init', '-q', '-b', 'fixture']);
      git(['add', '-A']);
      git(['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'fixture']);
      const text = spawnSync(process.execPath, [CLI, '--flows'], { cwd: ambiguous, encoding: 'utf8' });
      assert.ok(text.stdout.includes('Calls that carry data: 2, 50% linked (1 strong, 0 weak, 1 unresolved).'), text.stdout.slice(text.stdout.indexOf('Traced flows')).slice(0, 300));
    } finally {
      fs.rmSync(ambiguous, { recursive: true, force: true });
    }
  },
};
