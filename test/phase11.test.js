const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, languageOf, sourceFiles } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const SCRATCH = process.env.DRY_CHECK_SCRATCH || os.tmpdir();

const CLIENT = [
  {
    file: 'client/src/api.js',
    text: [
      "import axios from 'axios';",
      '',
      "const API = '/api';",
      '',
      'export async function listOrders() {',
      '  const res = await axios.get(`${API}/orders`);',
      '  return res.data;',
      '}',
      '',
      'export async function createOrder(order) {',
      '  const res = await axios.post(`${API}/orders`, order);',
      '  return res.data;',
      '}',
      '',
    ].join('\n'),
  },
  {
    file: 'client/src/OrdersPage.jsx',
    text: [
      "import React, { useEffect, useState } from 'react';",
      "import { listOrders, createOrder } from './api';",
      '',
      'export default function OrdersPage() {',
      '  const [orders, setOrders] = useState([]);',
      "  const [name, setName] = useState('');",
      '  useEffect(() => {',
      '    listOrders().then((items) => setOrders(items));',
      '  }, []);',
      '  const add = async () => {',
      '    await createOrder({ name });',
      '  };',
      '  return (',
      '    <div>',
      '      <input value={name} onChange={(event) => setName(event.target.value)} />',
      '      <button onClick={add}>Add</button>',
      '      <ul>{orders.map((order) => <li key={order.id}>{order.name}</li>)}</ul>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
  },
];

const EXPRESS_ORDERS = [
  "const express = require('express');",
  "const { Pool } = require('pg');",
  '',
  'const pool = new Pool();',
  'const router = express.Router();',
  '',
  "router.get('/', async (req, res) => {",
  "  const { rows } = await pool.query('SELECT id, name FROM orders');",
  '  res.json(rows);',
  '});',
  '',
  "router.post('/', async (req, res) => {",
  "  const { rows } = await pool.query('INSERT INTO orders (name) VALUES ($1) RETURNING id, name', [req.body.name]);",
  '  res.status(201).json(rows[0]);',
  '});',
  '',
  'module.exports = router;',
  '',
].join('\n');

/**
 * An Express server whose orders router is mounted under /orders on an api router, which is mounted under /api; the
 * app file is given, so a test can mount the routers in other ways.
 * @param {string} app the text of server/app.js
 * @returns {{file: string, text: string}[]}
 */
function expressServer(app) {
  return [{ file: 'server/app.js', text: app }, { file: 'server/orders.js', text: EXPRESS_ORDERS }];
}

const SERVERS = {
  express: expressServer("const express = require('express');\nconst orders = require('./orders');\n\nconst app = express();\nconst api = express.Router();\napi.use('/orders', orders);\napp.use('/api', api);\napp.listen(3000);\n"),
  fastapi: [
    { file: 'app/__init__.py', text: '' },
    { file: 'app/routers/__init__.py', text: '' },
    { file: 'app/main.py', text: 'from fastapi import FastAPI\n\nfrom app.routers import orders\n\napp = FastAPI()\napp.include_router(orders.router, prefix="/api")\n' },
    { file: 'app/db.py', text: 'import asyncpg\n\npool = asyncpg.create_pool("postgresql://localhost/shop")\n' },
    {
      file: 'app/routers/orders.py',
      text: [
        'from fastapi import APIRouter',
        'from pydantic import BaseModel',
        '',
        'from app.db import pool',
        '',
        'router = APIRouter(prefix="/orders")',
        '',
        '',
        'class NewOrder(BaseModel):',
        '    name: str',
        '',
        '',
        '@router.get("")',
        'async def list_orders():',
        '    rows = await pool.fetch("SELECT id, name FROM orders")',
        '    return [dict(row) for row in rows]',
        '',
        '',
        '@router.post("")',
        'async def create_order(body: NewOrder):',
        '    row = await pool.fetchrow("INSERT INTO orders (name) VALUES ($1) RETURNING id, name", body.name)',
        '    return dict(row)',
        '',
      ].join('\n'),
    },
  ],
  aspnet: [
    {
      file: 'Shop.Api/Controllers/OrdersController.cs',
      text: [
        'using System.Collections.Generic;',
        'using System.Threading.Tasks;',
        'using Microsoft.AspNetCore.Mvc;',
        'using Microsoft.EntityFrameworkCore;',
        'using Shop.Api.Data;',
        '',
        'namespace Shop.Api.Controllers;',
        '',
        '[ApiController]',
        '[Route("api/[controller]")]',
        'public class OrdersController : ControllerBase',
        '{',
        '    private readonly ShopDb _db;',
        '',
        '    public OrdersController(ShopDb db)',
        '    {',
        '        _db = db;',
        '    }',
        '',
        '    [HttpGet]',
        '    public async Task<ActionResult<List<Order>>> List()',
        '    {',
        '        var rows = await _db.Orders.ToListAsync();',
        '        return Ok(rows);',
        '    }',
        '',
        '    [HttpPost]',
        '    public async Task<ActionResult<Order>> Create([FromBody] NewOrder body)',
        '    {',
        '        var order = new Order { Name = body.Name };',
        '        _db.Orders.Add(order);',
        '        await _db.SaveChangesAsync();',
        '        return Ok(order);',
        '    }',
        '}',
        '',
      ].join('\n'),
    },
    {
      file: 'Shop.Api/Data/ShopDb.cs',
      text: 'using Microsoft.EntityFrameworkCore;\n\nnamespace Shop.Api.Data;\n\npublic class ShopDb : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n\npublic class Order\n{\n    public int Id { get; set; }\n    public string Name { get; set; }\n}\n\npublic class NewOrder\n{\n    public string Name { get; set; }\n}\n',
    },
  ],
  axum: [
    {
      file: 'src/main.rs',
      text: [
        'mod routes;',
        '',
        'use axum::Router;',
        'use sqlx::PgPool;',
        '',
        '#[tokio::main]',
        'async fn main() {',
        '    let pool = PgPool::connect("postgres://localhost/shop").await.expect("no database");',
        '    let app = Router::new().nest("/api", routes::orders()).with_state(pool);',
        '    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.expect("no port");',
        '    axum::serve(listener, app).await.expect("server stopped");',
        '}',
        '',
      ].join('\n'),
    },
    {
      file: 'src/routes.rs',
      text: [
        'use axum::extract::State;',
        'use axum::routing::get;',
        'use axum::{Json, Router};',
        'use sqlx::PgPool;',
        '',
        '#[derive(serde::Serialize, sqlx::FromRow)]',
        'pub struct Order {',
        '    pub id: i64,',
        '    pub name: String,',
        '}',
        '',
        '#[derive(serde::Deserialize)]',
        'pub struct NewOrder {',
        '    pub name: String,',
        '}',
        '',
        'pub fn orders() -> Router<PgPool> {',
        '    Router::new().route("/orders", get(list_orders).post(create_order))',
        '}',
        '',
        'pub async fn list_orders(State(pool): State<PgPool>) -> Json<Vec<Order>> {',
        '    let rows = sqlx::query_as::<_, Order>("SELECT id, name FROM orders").fetch_all(&pool).await.expect("query failed");',
        '    Json(rows)',
        '}',
        '',
        'pub async fn create_order(State(pool): State<PgPool>, Json(body): Json<NewOrder>) -> Json<Order> {',
        '    let row = sqlx::query_as::<_, Order>("INSERT INTO orders (name) VALUES ($1) RETURNING id, name").bind(body.name).fetch_one(&pool).await.expect("insert failed");',
        '    Json(row)',
        '}',
        '',
      ].join('\n'),
    },
  ],
  actix: [
    {
      file: 'src/main.rs',
      text: [
        'use actix_web::{get, post, web, App, HttpResponse, HttpServer, Responder};',
        'use sqlx::PgPool;',
        '',
        '#[derive(serde::Serialize, sqlx::FromRow)]',
        'pub struct Order {',
        '    pub id: i64,',
        '    pub name: String,',
        '}',
        '',
        '#[derive(serde::Deserialize)]',
        'pub struct NewOrder {',
        '    pub name: String,',
        '}',
        '',
        '#[get("/orders")]',
        'async fn list_orders(pool: web::Data<PgPool>) -> impl Responder {',
        '    let rows = sqlx::query_as::<_, Order>("SELECT id, name FROM orders").fetch_all(pool.get_ref()).await.expect("query failed");',
        '    HttpResponse::Ok().json(rows)',
        '}',
        '',
        '#[post("/orders")]',
        'async fn create_order(pool: web::Data<PgPool>, body: web::Json<NewOrder>) -> impl Responder {',
        '    let row = sqlx::query_as::<_, Order>("INSERT INTO orders (name) VALUES ($1) RETURNING id, name").bind(&body.name).fetch_one(pool.get_ref()).await.expect("insert failed");',
        '    HttpResponse::Ok().json(row)',
        '}',
        '',
        '#[actix_web::main]',
        'async fn main() -> std::io::Result<()> {',
        '    let pool = PgPool::connect("postgres://localhost/shop").await.expect("no database");',
        '    HttpServer::new(move || App::new().app_data(web::Data::new(pool.clone())).service(web::scope("/api").service(list_orders).service(create_order)))',
        '        .bind(("0.0.0.0", 8080))?',
        '        .run()',
        '        .await',
        '}',
        '',
      ].join('\n'),
    },
  ],
};

/**
 * Every file under a folder, as paths relative to it with forward slashes.
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? listFiles(path.join(dir, entry.name)).map((file) => `${entry.name}/${file}`) : [entry.name]));
}

/**
 * The source files of a fixture folder the check reads.
 * @param {string} name
 * @returns {{file: string, text: string}[]}
 */
function fixtureSources(name) {
  const dir = path.join(FIXTURES, name);
  return sourceFiles(listFiles(dir), false).map((file) => ({ file, text: fs.readFileSync(path.join(dir, file), 'utf8') }));
}

/**
 * The flows of some source texts, with the given flow options.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options]
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources, options = {}) {
  await prepare(sources.map((source) => source.file));
  const parts = sources.filter(({ file }) => languageOf(file)).map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow);
  return buildFlows(parts, options);
}

/**
 * The entry functions of some flows in short form: verb, route and function.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function entryTexts(flows) {
  return flows.functions.filter((fn) => fn.entry).map((fn) => `${fn.entry.verb || 'ANY'} ${fn.entry.path} ${fn.name}`).sort();
}

/**
 * The cross-stack flows of some flows in short form, each once: which way, verb, route, source and sink kind, and the
 * functions it passes through.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function crossTexts(flows) {
  return [...new Set(flows.crossStack.map((flow) => `${flow.direction} ${flow.verb} ${flow.endpoint} ${flow.source.kind} -> ${flow.sink.kind} | ${flow.via.map((hop) => hop.function).join(' / ')}`))].sort();
}

/**
 * Runs dry-check in a folder.
 * @param {string} dir
 * @param {string[]} args
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function run(dir, args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
}

/**
 * A git repo in a scratch folder holding some files on branch "fixture"; removed after the body runs.
 * @param {{file: string, text: string}[]} sources
 * @param {(dir: string) => void} body
 */
function withRepo(sources, body) {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'dry-check-phase11-'));
  try {
    for (const { file, text } of sources) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    const git = (args) => execFileSync('git', ['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
    git(['init', '-q', '-b', 'fixture']);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fixture']);
    body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = {
  async 'routes are put under the literal prefixes they are mounted under, in the phase-0 fixtures of every language'() {
    for (const name of ['js', 'py', 'cs', 'rs']) {
      const entries = entryTexts(await flowsOf(fixtureSources(name)));
      assert.ok(entries.length >= 8, `${name}: ${entries.join('\n')}`);
      assert.deepStrictEqual(entries.filter((text) => !text.split(' ')[1].startsWith('/api/')), [], `${name}: every route is under /api`);
    }
    const js = entryTexts(await flowsOf(fixtureSources('js')));
    assert.ok(js.includes('POST /api/orders (callback to router.post)'), "app.use('/api', orders) puts /api in front of router.post('/orders', ...) in routes/orders.js");
    const py = entryTexts(await flowsOf(fixtureSources('py')));
    assert.ok(py.includes('GET /api/orders/:p get_order'), 'APIRouter(prefix="/api") puts /api in front of @router.get("/orders/{order_id}")');
    assert.deepStrictEqual(entryTexts(await flowsOf(fixtureSources('py'), { recognizers: [] })).filter((text) => text.includes('/api/')), [], 'the prefix keyword is read by the http-server recognizer, so with recognizers off the routes stay as written');
  },

  async 'routes are put under literal prefixes for Express nested routers, FastAPI, ASP.NET [controller], axum nest and actix scope'() {
    for (const [name, server] of Object.entries(SERVERS)) {
      const entries = entryTexts(await flowsOf(server)).map((text) => text.split(' ').slice(0, 2).join(' '));
      assert.deepStrictEqual(entries, ['GET /api/orders', 'POST /api/orders'], name);
    }
  },

  async 'routes a function builds are mounted through its result, a variable that holds it, or the function handed by name'() {
    const app = (mounts) => [{ file: 'server/app.js', text: `const express = require('express');\nconst fastify = require('fastify')();\nconst { Pool } = require('pg');\n\nconst pool = new Pool();\nconst app = express();\n\nfunction makeRouter() {\n  const router = express.Router();\n  router.get('/made', async (req, res) => {\n    const { rows } = await pool.query('SELECT id FROM made');\n    res.json(rows);\n  });\n  return router;\n}\n\nasync function plugin(instance) {\n  instance.get('/plugged', async () => {\n    const { rows } = await pool.query('SELECT id FROM plugged');\n    return rows;\n  });\n}\n\n${mounts}\napp.listen(3000);\n` }];
    const routes = async (mounts) => entryTexts(await flowsOf(app(mounts))).map((text) => text.split(' ').slice(0, 2).join(' '));
    assert.deepStrictEqual(await routes("app.use('/api', makeRouter());\nfastify.register(plugin, { prefix: '/v1' });"), ['GET /api/made', 'GET /v1/plugged'], 'a result handed straight to the mount, and a plugin given a prefix option');
    assert.deepStrictEqual(await routes("const made = makeRouter();\napp.use('/api', made);"), ['GET /api/made', 'GET /plugged'], 'a result held in a variable that is mounted');
    assert.deepStrictEqual(await routes("const made = makeRouter();\napp.use('/api', made);\napp.use('/direct', makeRouter());"), ['GET /made', 'GET /plugged'], 'routes served at two paths keep the path as written');
  },

  async 'an Express router mounted with an inline require, alone, as a field of the module or through a routes index that requires its routers inline, is put under its prefix and joined'() {
    const inline = expressServer("const express = require('express');\n\nconst app = express();\napp.use(express.json());\napp.use('/api/orders', require('./orders'));\napp.listen(3000);\n");
    const aggregated = [
      { file: 'server/app.js', text: "const express = require('express');\n\nconst app = express();\napp.use('/api', require('./routes'));\napp.listen(3000);\n" },
      { file: 'server/routes/index.js', text: "const express = require('express');\n\nconst router = express.Router();\nrouter.use('/orders', require('./orders'));\n\nmodule.exports = router;\n" },
      { file: 'server/routes/orders.js', text: EXPRESS_ORDERS },
    ];
    const member = [
      { file: 'server/app.js', text: "const express = require('express');\n\nconst app = express();\napp.use('/api/orders', require('./orders').router);\napp.listen(3000);\n" },
      { file: 'server/orders.js', text: EXPRESS_ORDERS.replace('module.exports = router;', 'module.exports = { router };') },
    ];
    for (const [name, server] of Object.entries({ inline, aggregated, member })) {
      const flows = await flowsOf([...server, ...CLIENT]);
      assert.deepStrictEqual(entryTexts(flows).map((text) => text.split(' ').slice(0, 2).join(' ')), ['GET /api/orders', 'POST /api/orders'], name);
      const short = flows.crossStack.map((flow) => `${flow.direction} ${flow.verb} ${flow.endpoint} ${flow.source.kind} -> ${flow.sink.kind}`);
      assert.ok(short.includes('out POST /api/orders held -> store.write.create'), `${name}: ${short.join('\n')}`);
      assert.ok(short.includes('in GET /api/orders store.read -> held'), `${name}: ${short.join('\n')}`);
    }
  },

  async 'a request made in a function nested in a component, like a submit handler that sends the component state, joins the route'() {
    const server = expressServer("const express = require('express');\nconst orders = require('./orders');\n\nconst app = express();\napp.use('/api/orders', orders);\napp.listen(3000);\n");
    const component = (handler) => ({
      file: 'client/src/OrderForm.jsx',
      text: `import axios from 'axios';\nimport { useState } from 'react';\n\nexport function OrderForm() {\n  const [name, setName] = useState('');\n${handler}\n  return (\n    <form onSubmit={submit}>\n      <input value={name} onChange={(event) => setName(event.target.value)} />\n    </form>\n  );\n}\n`,
    });
    const handlers = {
      arrow: "  const submit = async (event) => {\n    event.preventDefault();\n    await axios.post('/api/orders', { name });\n  };",
      declared: "  async function submit(event) {\n    event.preventDefault();\n    await fetch('/api/orders', { method: 'POST', body: JSON.stringify({ name }) });\n  }",
    };
    for (const [name, handler] of Object.entries(handlers)) {
      const flows = await flowsOf([...server, component(handler)]);
      const request = flows.portCalls.find((call) => call.class === 'http');
      assert.strictEqual(request.key, 'client/src/OrderForm.jsx::OrderForm > submit', `${name}: the request belongs to the nested handler`);
      assert.deepStrictEqual(crossTexts(flows), ['out POST /api/orders held -> store.write.create | OrderForm / (callback to router.post)'], name);
    }
  },

  async 'an axum router held in a let and nested under a prefix, as in the Router::nest docs, is put under it and joined'() {
    const main = SERVERS.axum[0].text.replace('mod routes;\n\n', '').replace('use axum::Router;\n', 'use axum::routing::get;\nuse axum::Router;\n').replace('    let app = Router::new().nest("/api", routes::orders()).with_state(pool);', '    let api = Router::new().route("/orders", get(list_orders).post(create_order)).route("/orders/{id}", get(get_order));\n    let app = Router::new().nest("/api", api).with_state(pool);');
    const handlers = SERVERS.axum[1].text.replace(/pub fn orders\(\)[^}]*\}\n\n/, '').replace('use axum::extract::State;', 'use axum::extract::{Path, State};').replace('use axum::routing::get;\n', '');
    const getOrder = '\npub async fn get_order(State(pool): State<PgPool>, Path(id): Path<i64>) -> Json<Order> {\n    let row = sqlx::query_as::<_, Order>("SELECT id, name FROM orders WHERE id = $1").bind(id).fetch_one(&pool).await.expect("query failed");\n    Json(row)\n}\n';
    const server = [{ file: 'src/main.rs', text: `mod routes;\n\nuse routes::{create_order, get_order, list_orders};\n${main}` }, { file: 'src/routes.rs', text: handlers + getOrder }];
    const flows = await flowsOf([...server, ...CLIENT]);
    assert.deepStrictEqual(entryTexts(flows), ['GET /api/orders list_orders', 'GET /api/orders/:p get_order', 'POST /api/orders create_order']);
    const short = flows.crossStack.map((flow) => `${flow.direction} ${flow.verb} ${flow.endpoint} ${flow.source.kind} -> ${flow.sink.kind}`);
    assert.ok(short.includes('out POST /api/orders held -> store.write.create'), short.join('\n'));
    assert.ok(short.includes('in GET /api/orders store.read -> held'), short.join('\n'));
  },

  async 'the JS fixture client is joined to its server, so a flow runs from the screen through the API to the store and back'() {
    const flows = await flowsOf(fixtureSources('js'));
    const request = flows.portCalls.find((call) => call.key === 'client/src/api/client.js::request');
    assert.deepStrictEqual([request.endpoint, request.template, request.method], [null, '/api{0}', null], "the shared helper's URL is BASE with the path its callers hand it, so its own endpoint waits for them");
    const cross = crossTexts(flows);
    for (const expected of [
      'out POST /api/customers held -> store.write.create | NewCustomerForm / create / (callback to router.post) / validateCustomer / (callback to router.post) / insertCustomer',
      'in GET /api/orders store.read -> held | listOrders / (callback to router.get) / request / list / loadOrders / OrdersPage > (callback to useEffect)',
      'in GET /api/orders store.read -> held | listOrders / (callback to router.get) / OrderHistory > (callback to useEffect)',
      'in GET /api/customers store.read -> held | listCustomers / (callback to router.get) / request / list / loadCustomers / CustomersPage > (callback to useEffect)',
      'in POST /api/orders store.read -> return | transaction / insertOrder / (callback to router.post) / toOrderView / (callback to router.post) / request / create / createOrder',
      'in GET /api/orders/:p store.read -> return | findOrder / (callback to router.get) / toOrderView / (callback to router.get) / request / get',
    ]) assert.ok(cross.includes(expected), `${expected}\nnot in\n${cross.join('\n')}`);
    const helped = flows.traced.filter((flow) => flow.source.kind === 'net.in' && flow.via[0].function === 'request' && flow.via.length > 1);
    assert.deepStrictEqual(helped.map((flow) => `${flow.via[1].function} ${flow.identity.join(',')}`).sort(), [
      'create endpoint:/api/customers',
      'create endpoint:/api/orders',
      'get endpoint:/api/customers/:p',
      'get endpoint:/api/orders/:p',
      'list endpoint:/api/customers',
      'list endpoint:/api/invoices',
      'list endpoint:/api/orders',
      'remove endpoint:/api/orders/:p',
    ], 'a flow through the shared helper carries the endpoint key of the route it joins, as the direct fetch in OrderHistory does');
    const check = analyzeConsistency({ flows, options: { minGroup: 3, usualShare: 0.6 } });
    const routes = check.review.filter((finding) => finding.rule === 'same-data-different-route').map((finding) => `${finding.function} ${finding.data.identity}`);
    assert.deepStrictEqual(routes, ['OrderHistory > (callback to useEffect) endpoint:/api/orders'], 'with the helper flows keyed, the direct fetch of GET /api/orders is the one read that does not go through request');
    assert.ok(cross.every((text) => /^(in|out) (GET|POST) \/api\/(orders|customers|invoices)(\/:p)? /.test(text)), cross.join('\n'));
    const out = flows.crossStack.find((flow) => flow.direction === 'out');
    assert.deepStrictEqual([out.entry.verb, out.entry.path, out.source.file, out.sink.file], ['POST', '/api/customers', 'client/src/pages/NewCustomerForm.jsx', 'server/repos/customerRepo.js'], 'the method comes from the options object the caller hands the helper');
  },

  async 'a JS client is joined to a server in every language, in both directions'() {
    for (const [name, server] of Object.entries(SERVERS)) {
      const flows = await flowsOf([...server, ...CLIENT]);
      const short = [...new Set(flows.crossStack.map((flow) => `${flow.direction} ${flow.verb} ${flow.endpoint} ${flow.source.kind} -> ${flow.sink.kind}`))];
      assert.ok(short.includes('out POST /api/orders held -> store.write.create'), `${name}: ${short.join('\n')}`);
      assert.ok(short.includes('in GET /api/orders store.read -> held'), `${name}: ${short.join('\n')}`);
      for (const flow of flows.crossStack) {
        const files = flow.via.map((hop) => hop.file);
        const client = files.filter((file) => file.startsWith('client/'));
        assert.ok(client.length && client.length < files.length, `${name}: one path holds both sides: ${files.join(' / ')}`);
        assert.ok(flow.direction === 'out' ? files[0].startsWith('client/') : files[files.length - 1].startsWith('client/'), `${name}: out starts at the client and in ends there`);
        assert.strictEqual(flow.entry.path, '/api/orders', name);
      }
    }
  },

  async 'a client in any language is joined: a Python script against the Express server, with the host cut off its URL'() {
    const script = { file: 'tools/sync.py', text: 'import sys\n\nimport requests\n\nBASE = "http://localhost:3000/api"\n\n\ndef fetch_orders():\n    rows = requests.get(f"{BASE}/orders").json()\n    return [row["name"] for row in rows]\n\n\ndef send_order():\n    name = sys.argv[1]\n    requests.post(f"{BASE}/orders", json={"name": name})\n' };
    const flows = await flowsOf([...SERVERS.express, script]);
    assert.deepStrictEqual(crossTexts(flows), [
      'in GET /api/orders store.read -> return | (callback to router.get) / fetch_orders',
      'out POST /api/orders external.cli -> store.write.create | send_order / (callback to router.post)',
    ]);
  },

  async 'a prefix that is not literal, or mounts that give different prefixes, put nothing in front and join nothing'() {
    const dynamic = expressServer("const express = require('express');\nconst orders = require('./orders');\n\nconst app = express();\napp.use(process.env.PREFIX, orders);\napp.listen(3000);\n");
    const flows = await flowsOf([...dynamic, ...CLIENT]);
    assert.deepStrictEqual(entryTexts(flows).map((text) => text.split(' ').slice(0, 2).join(' ')), ['GET /', 'POST /']);
    assert.deepStrictEqual(flows.crossStack, []);
    const twice = expressServer("const express = require('express');\nconst orders = require('./orders');\n\nconst app = express();\napp.use('/api/orders', orders);\napp.use('/v2/orders', orders);\napp.listen(3000);\n");
    const both = await flowsOf([...twice, ...CLIENT]);
    assert.deepStrictEqual(entryTexts(both).map((text) => text.split(' ').slice(0, 2).join(' ')), ['GET /', 'POST /'], 'a router served at two paths has no one path');
    assert.deepStrictEqual(both.crossStack, []);
    const unknownBase = CLIENT.map((source) => ({ ...source, text: source.text.replace("const API = '/api';", 'const API = process.env.API_URL;') }));
    const noBase = await flowsOf([...SERVERS.express, ...unknownBase]);
    assert.deepStrictEqual(noBase.crossStack, [], 'a client URL whose prefix is not literal names /orders, which no route is');
  },

  async 'nothing is joined when the codebase serves no route or makes no request'() {
    assert.deepStrictEqual((await flowsOf(CLIENT)).crossStack, []);
    assert.deepStrictEqual((await flowsOf(SERVERS.express)).crossStack, []);
  },

  'the --flows listing shows the cross-stack flows, and its JSON holds them'() {
    withRepo([...SERVERS.express, ...CLIENT], (dir) => {
      const text = run(dir, ['--flows']);
      assert.strictEqual(text.status, 0, text.stderr);
      assert.ok(text.stdout.includes('Cross-stack flows: 2.'), text.stdout);
      assert.match(text.stdout, /^ {3}POST \/api\/orders \(out\): held.* client\/src\/OrdersPage\.jsx:\d+ -> .+ -> store\.write\.create server\/orders\.js:\d+$/m);
      assert.match(text.stdout, /^ {3}GET \/api\/orders \(in\): store\.read server\/orders\.js:\d+ -> .+ -> held.* client\/src\/OrdersPage\.jsx:\d+$/m);
      const json = run(dir, ['--flows', '--json']);
      const parsed = JSON.parse(json.stdout);
      assert.deepStrictEqual(parsed.crossStack.map((flow) => `${flow.direction} ${flow.verb} ${flow.endpoint}`).sort(), ['in GET /api/orders', 'out POST /api/orders']);
    });
    withRepo(SERVERS.express, (dir) => {
      const text = run(dir, ['--flows']);
      assert.ok(!text.stdout.includes('Cross-stack flows'), 'no section when nothing is joined');
    });
  },
};
