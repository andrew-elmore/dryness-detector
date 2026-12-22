const assert = require('assert');
const { fingerprint } = require('../src/core');
const { prepare, languageOf, isSourceFile } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');

const SMALL = { minGroup: 3, usualShare: 0.6, rareShare: 0.34 };
const JS_DB = { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" };

/**
 * The fingerprints of some source texts, with the consistency input.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<object[]>}
 */
async function partsOf(sources) {
  await prepare(sources.map((source) => source.file));
  return sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }));
}

/**
 * The flows of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options] flow options, like recognizers
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources, options = {}) {
  return buildFlows((await partsOf(sources)).map((part) => part.flow), options);
}

/**
 * Runs the consistency check on some source texts, with the duplication matches for drifted copies.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [settings] thresholds and rule levels
 * @returns {Promise<ReturnType<typeof analyzeConsistency>>}
 */
async function check(sources, settings = {}) {
  const parts = await partsOf(sources);
  const result = analyze({ units: parts.flatMap((part) => part.units), sequences: parts.flatMap((part) => part.sequences) }, { threshold: 0.8, minLines: 6 });
  return analyzeConsistency({ flows: buildFlows(parts.map((part) => part.flow), { recognizers: [] }), matches: result.matches, options: settings });
}

/**
 * Findings in short form: level, rule, what differs and function.
 * @param {object[]} list
 * @returns {string[]}
 */
function short(list) {
  return list.map((finding) => `${finding.level} ${finding.rule} ${[...finding.missing, ...finding.extra].join()} ${finding.function}`);
}

/**
 * The local flows of some flows in short form: function, source, operations and sink.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function localFlows(flows) {
  return flows.functions.flatMap((fn) => fn.flows.map((flow) => `${fn.name} ${flow.source.kind} ${flow.ops.map((op) => op.op).join('>') || '-'} ${flow.sink.kind}`));
}

/**
 * Express route files: count handlers spread over three files, each written by a function of its index.
 * @param {number} count
 * @param {(index: number) => string} body
 * @param {string} [head] lines put at the top of each route file
 * @returns {{file: string, text: string}[]}
 */
function routeFiles(count, body, head = '') {
  const files = ['a', 'b', 'c'].map((name) => ({ file: `server/routes/${name}.js`, lines: ["const express = require('express');", "const { pool } = require('../db');", head, '', 'const router = express.Router();', ''] }));
  for (let index = 0; index < count; index += 1) files[index % 3].lines.push(`router.post('/r${index}', async (req, res, next) => {`, body(index), '});', '');
  return [JS_DB, ...files.map(({ file, lines }) => ({ file, text: `${lines.join('\n')}module.exports = router;\n` }))];
}

module.exports = {
  async 'a Python module-level name declared with a type and no value is read without error'() {
    const flows = await flowsOf([{ file: 'hooks/post_gen.py', text: 'from pathlib import Path\n\npath: Path\nfor path in Path(".").glob("**/*.sh"):\n    data = path.read_bytes()\n    path.write_bytes(data)\n' }]);
    assert.ok(Array.isArray(flows.functions));
  },

  async 'Rust Some and Ok wrap a value and are no ports, and a root of the same name in two languages is two ports'() {
    const flows = await flowsOf([
      { file: 'src/db.rs', text: 'use url::Url;\n\npub fn pool(timeout: u64) -> Option<u64> {\n    let url = Url::parse("https://db.example.com/app").expect("url");\n    let wait = Some(timeout);\n    Some(url.port().unwrap_or(5432) as u64 + wait.unwrap())\n}\n\npub fn home() -> Option<String> {\n    Some("https://example.com/home".to_string())\n}\n' },
      { file: 'src/files.rs', text: 'use std::path::Path;\n\npub fn exists(name: &str) -> bool {\n    Path::new(name).exists()\n}\n' },
      { file: 'script/backup.py', text: 'from pathlib import Path\n\n\ndef here():\n    return Path.cwd()\n' },
    ]);
    const ports = flows.portCalls.map((call) => `${call.file} ${call.name} ${call.port} ${call.class}`);
    assert.ok(!flows.portCalls.some((call) => call.file === 'src/db.rs'), `Some, Ok and parsing a URL are no port calls: ${ports.join('\n')}`);
    assert.ok(flows.portCalls.some((call) => call.file === 'script/backup.py' && call.port === 'Path' && call.class === 'file'), ports.join('\n'));
    assert.ok(!flows.portCalls.some((call) => call.file === 'src/files.rs'), `the Python pathlib call does not make Rust Path a port: ${ports.join('\n')}`);
  },

  async 'parsing or serializing in memory with a qualified call is no port call'() {
    const flows = await flowsOf([
      { file: 'src/model.rs', text: 'pub struct Crate {\n    pub id: i64,\n    pub name: String,\n}\n\npub fn read(text: &str) -> Vec<Crate> {\n    let rows: Vec<Crate> = serde_json::from_str::<Vec<Crate>>(text).unwrap();\n    rows.into_iter().collect()\n}\n' },
      { file: 'src/parse.js', text: 'export function load(text) {\n  const data = JSON.parse(text);\n  return data.items;\n}\n' },
    ]);
    assert.deepStrictEqual(flows.portCalls.map((call) => `${call.file} ${call.name}`), []);
  },

  async 'a TypeScript or C# non-null assertion is no crash, and a Rust unwrap_or on an Option is no swallowed error'() {
    const flows = await flowsOf([
      { file: 'src/a.ts', text: "import { pool } from './db';\n\nexport async function first(id: string) {\n  const result = await pool.query('SELECT id FROM orders WHERE id = $1', [id]);\n  const row = result.rows[0]!;\n  return { id: row.id };\n}\n" },
      { file: 'src/db.ts', text: "import { Pool } from 'pg';\n\nexport const pool = new Pool();\n" },
      { file: 'src/page.rs', text: 'pub struct Page {\n    pub limit: Option<i64>,\n}\n\npub fn limit(page: Page) -> i64 {\n    let limit = page.limit.unwrap_or(20);\n    limit * 2\n}\n' },
    ]);
    const ops = localFlows(flows).join('\n');
    assert.ok(!ops.includes('CRASH') && !ops.includes('SWALLOW'), ops);
  },

  async 'test-support code is skipped like tests: Rust testing modules and crates, and JavaScript testing folders'() {
    const skipped = ['crates/app_test_db/src/lib.rs', 'crates/crates_io_test_utils/src/builders/krate.rs', 'crates/index/src/testing.rs', 'crates/index/src/testing/mod.rs', 'src/testing/mocks/handlers.ts'];
    const kept = ['crates/app_db/src/lib.rs', 'crates/latest/src/lib.rs', 'src/contest/score.rs', 'src/lib/testimonials.ts'];
    for (const file of skipped) assert.strictEqual(isSourceFile(file, false), false, file);
    for (const file of skipped) assert.strictEqual(isSourceFile(file, true), true, `${file} with --include-tests`);
    for (const file of kept) assert.strictEqual(isSourceFile(file, false), true, file);
  },

  async 'a call that is handed a function to run later sends no response'() {
    const flows = await flowsOf([{ file: 'app/views.py', text: 'from fastapi import APIRouter, BackgroundTasks\n\nfrom app.flows import send_report\n\nrouter = APIRouter()\n\n\n@router.post("/reports")\ndef create_report(report_in: dict, background_tasks: BackgroundTasks):\n    background_tasks.add_task(send_report, report_in=report_in)\n' }, { file: 'app/flows.py', text: 'def send_report(report_in):\n    print(report_in)\n' }], { recognizers: [] });
    assert.ok(!localFlows(flows).some((text) => text.startsWith('create_report') && text.endsWith(' response')), localFlows(flows).join('\n'));
  },

  async 'a try around a call into the codebase handles the errors of what the call gives back'() {
    const flows = await flowsOf([
      JS_DB,
      { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function listOrders() {\n  const result = await pool.query('SELECT id FROM orders');\n  return result.rows;\n}\n\nmodule.exports = { listOrders };\n" },
      { file: 'server/routes.js', text: "const express = require('express');\nconst { listOrders } = require('./repo');\n\nconst router = express.Router();\n\nrouter.get('/orders', async (req, res) => {\n  try {\n    const rows = await listOrders();\n    res.json(rows.map((row) => ({ id: row.id })));\n  } catch (error) {\n    res.status(500).end();\n  }\n});\n\nmodule.exports = router;\n" },
    ]);
    const traced = flows.traced.filter((flow) => flow.source.kind === 'store.read' && flow.sink.kind === 'response');
    assert.ok(traced.length && traced.every((flow) => flow.ops.some((op) => op.op === 'HANDLE')), traced.map((flow) => flow.ops.map((op) => op.op).join('>')).join('\n'));
  },

  async 'drifted-copy compares only what each copy does itself, and names one finding per copy and step'() {
    const reader = (name, table) => `async function ${name}(id) {\n  const result = await pool.query('SELECT id, total, note FROM ${table} WHERE id = $1', [id]);\n  const row = result.rows[0];\n  if (!row) return null;\n  const total = row.total;\n  const note = row.note;\n  return row;\n}\n`;
    const callers = { file: 'server/routes.js', text: "const express = require('express');\nconst { getOrder, getInvoice } = require('./readers');\n\nconst router = express.Router();\n\nrouter.get('/orders/:id', async (req, res) => {\n  const row = await getOrder(req.params.id);\n  res.json({ id: row.id, total: row.total });\n});\n\nrouter.get('/invoices/:id', async (req, res) => {\n  const row = await getInvoice(req.params.id);\n  res.json(row);\n});\n\nmodule.exports = router;\n" };
    const readers = { file: 'server/readers.js', text: `const { pool } = require('./db');\n\n${reader('getOrder', 'orders')}\n${reader('getInvoice', 'invoices')}\nmodule.exports = { getOrder, getInvoice };\n` };
    const identical = await check([JS_DB, readers, callers]);
    assert.deepStrictEqual(short([...identical.findings, ...identical.review]).filter((text) => text.includes('drifted-copy')), [], 'the MAP one caller does is not put down to the copy it calls');
    const create = (name, table, validated) => `async function ${name}(req, res) {\n  const body = req.body;\n${validated ? "  if (typeof body.amount !== 'number') throw new Error('amount');\n" : ''}  const row = { customer: body.customer, amount: body.amount, note: body.note, due: body.due };\n  const result = await pool.query('INSERT INTO ${table} (customer, amount, note, due) VALUES ($1, $2, $3, $4) RETURNING id', [row.customer, row.amount, row.note, row.due]);\n  const saved = result.rows[0];\n  res.status(201).json({ id: saved.id, customer: row.customer, amount: row.amount });\n}\n`;
    const app = { file: 'server/app.js', text: `const express = require('express');\nconst { pool } = require('./db');\n\nconst app = express();\n\n${create('createInvoice', 'invoices', true)}\n${create('createOrder', 'orders', true)}\n${create('createCreditNote', 'credit_notes', false)}\napp.post('/invoices', createInvoice);\napp.post('/orders', createOrder);\napp.post('/credit-notes', createCreditNote);\n\nmodule.exports = app;\n` };
    const three = await check([JS_DB, app]);
    const drifted = [...three.findings, ...three.review].filter((finding) => finding.rule === 'drifted-copy');
    assert.deepStrictEqual(short(drifted), ['gate drifted-copy VALIDATE createCreditNote']);
    assert.ok(drifted[0].text.includes('1 other near-copy of createCreditNote also differs from it in this step; this finding stands for all of them.'), drifted[0].text.join('\n'));
  },

  async 'edge-handling does not list a function that handles errors where the others on the port show no handling'() {
    const sources = routeFiles(9, (index) => (index === 4
      ? "  try {\n    const result = await pool.query('SELECT id FROM t4');\n    res.json(result.rows.map((row) => ({ id: row.id })));\n  } catch (error) {\n    next(error);\n  }"
      : `  const result = await pool.query('SELECT id FROM t${index}');\n  res.json(result.rows.map((row) => ({ id: row.id })));`));
    const result = await check(sources);
    assert.deepStrictEqual(short([...result.findings, ...result.review]).filter((text) => text.includes('edge-handling')), []);
  },

  async 'calibrated levels: edge-handling and a missing MAP are for review, a swallowed error gates, and the config file can make the others gate'() {
    const sources = routeFiles(10, (index) => (index === 2
      ? "  try {\n    const result = await pool.query('SELECT id, total FROM t2');\n    res.json(result.rows.filter((row) => row.total));\n  } catch (error) {\n  }"
      : `  try {\n    const result = await pool.query('SELECT id, total FROM t${index}');\n    res.json(result.rows.filter((row) => row.total).map((row) => ({ id: row.id, total: row.total })));\n  } catch (error) {\n    next(error);\n  }`));
    const plain = await check(sources);
    assert.deepStrictEqual(short(plain.findings), ['gate extra-step SWALLOW (callback to router.post)']);
    for (const expected of ['review edge-handling SWALLOW (callback to router.post)', 'review missing-step MAP (callback to router.post)']) assert.ok(short(plain.review).includes(expected), `${expected}: ${short(plain.review).join(' | ')}`);
    const gated = await check(sources, { rules: { 'missing-step:MAP': 'gate', 'edge-handling:SWALLOW': 'gate' } });
    assert.deepStrictEqual(short(gated.findings).sort(), ['gate edge-handling SWALLOW (callback to router.post)', 'gate extra-step SWALLOW (callback to router.post)', 'gate missing-step MAP (callback to router.post)']);
  },

  async 'calibrated levels: missing validation gates only for outside input on the main path of the data'() {
    const held = routeFiles(9, (index) => `  const body = this.last;\n${index === 5 ? '' : "  if (!body.total) throw new Error('total');\n"}  await pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n  res.status(201).end();`);
    const external = routeFiles(9, (index) => `${index === 5 ? '' : "  if (typeof req.body.total !== 'number') throw new Error('total');\n"}  await pool.query('INSERT INTO orders (total) VALUES ($1)', [req.body.total]);\n  res.status(201).end();`);
    const outside = await check(external);
    assert.deepStrictEqual(short(outside.findings), ['gate missing-step VALIDATE (callback to router.post)']);
    const inside = await check(held);
    assert.ok(!inside.findings.some((finding) => finding.rule === 'missing-step'), short(inside.findings).join('\n'));
  },

  async 'http-server: a React use() call, a router mounted with no path and a guard that does not check the caller are not global authorization'() {
    const startups = {
      react: [{ file: 'src/App.tsx', text: "import { use } from 'react';\nimport express from 'express';\nexport function App() {\n  const auth = use(AuthContext);\n  return auth.user;\n}\n" }],
      routes: [{ file: 'src/app.js', text: "const express = require('express');\nconst authRoutes = require('./authRoutes');\nconst app = express();\napp.use(authRoutes);\nmodule.exports = app;\n" }],
      throttle: [{ file: 'src/main.ts', text: "import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  app.useGlobalGuards(new ThrottlerGuard());\n}\n" }],
      roles: [{ file: 'src/main.ts', text: "import { NestFactory } from '@nestjs/core';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  app.useGlobalGuards(new RolesGuard());\n}\n" }],
    };
    const assumed = {};
    for (const [name, sources] of Object.entries(startups)) assumed[name] = (await flowsOf(sources)).recognizers.assumed;
    assert.deepStrictEqual(assumed, { react: {}, routes: {}, throttle: {}, roles: { AUTHORIZE: ['external'] } });
  },

  async 'http-server: a FastAPI dependency written in the Annotated form is no request body'() {
    const flows = await flowsOf([{ file: 'app/main.py', text: 'from typing import Annotated\n\nfrom fastapi import Depends, FastAPI\n\nfrom app.models import User, OrderIn\n\napp = FastAPI()\n\n\n@app.post("/orders")\ndef create_order(order: OrderIn, user: Annotated[User, Depends(get_current_user)]):\n    return {"total": order.total, "by": user.id}\n' }, { file: 'app/models.py', text: 'class User:\n    id: int\n\n\nclass OrderIn:\n    total: int\n' }]);
    const sources = flows.functions.filter((fn) => fn.entry).flatMap((fn) => fn.flows.map((flow) => `${flow.source.kind}:${flow.source.param}`));
    assert.ok(sources.includes('external.body:0') && !sources.includes('external.body:1'), sources.join('\n'));
  },

  async 'field-vocabulary no longer reads a field named key as an id'() {
    const record = (name, field) => `pub struct ${name} {\n    pub ${field}: String,\n    pub label: String,\n}\n`;
    const files = [...['Order', 'Customer', 'Invoice', 'Supplier', 'Product', 'Shipment'].map((name) => ({ file: `src/${name.toLowerCase()}.rs`, text: record(name, 'id') })), { file: 'src/key.rs', text: record('PublicKey', 'key') }];
    const result = await check(files, SMALL);
    assert.deepStrictEqual([...result.findings, ...result.review].filter((finding) => finding.rule === 'field-vocabulary'), []);
  },
};
