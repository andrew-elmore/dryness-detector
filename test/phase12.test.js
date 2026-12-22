const assert = require('assert');
const { fingerprint } = require('../src/core');
const { prepare, languageOf, isSourceFile } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');
const { buildIdentities } = require('../src/flow/identity');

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
    const kept = ['crates/app_db/src/lib.rs', 'crates/latest/src/lib.rs', 'src/contest/score.rs', 'src/lib/testimonials.ts', 'src/ab_test/lib.rs', 'src/speed_test/run.rs', 'src/features/testing/plan.ts'];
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

  async 'round 1: flows are grouped by the side they run on, told from routes and markup, and a component is never compared with a handler'() {
    const page = (name, i) => ({ file: `client/src/pages/${name}.jsx`, text: `import { useEffect, useState } from 'react';\n\nexport function ${name}() {\n  const [rows, setRows] = useState([]);\n  useEffect(() => {\n    fetch('/api/r${i}').then((res) => res.json()).then((body) => setRows(body.items));\n  }, []);\n  return <ul>{rows.map((row) => <li key={row.id}>{row.total}</li>)}</ul>;\n}\n` });
    const sources = [...routeFiles(6, (index) => `  const result = await pool.query('SELECT id, total FROM t${index}');\n  res.json(result.rows.map((row) => ({ id: row.id, total: row.total })));`), page('Orders', 0), page('Invoices', 1), page('Credits', 2)];
    const flows = await flowsOf(sources, { recognizers: [] });
    const sides = Object.fromEntries(flows.functions.filter((fn) => fn.entry || /^[A-Z]\w+$/.test(fn.name)).map((fn) => [fn.name === '(callback to router.post)' ? `${fn.file}:${fn.line}` : fn.name, fn.side]));
    assert.ok(Object.entries(sides).every(([name, side]) => side === (/^[A-Z]/.test(name) ? 'client' : 'server')), JSON.stringify(sides));
    const result = analyzeConsistency({ flows, options: SMALL });
    assert.ok(result.groups.every((group) => group.side === 'client' || group.side === 'server'), result.groups.map((group) => `${group.key} ${group.side}`).join('\n'));
  },

  async 'round 1: a declared type that is no data record, like a framework context, gives a flow no identity, and a value type read from several tables joins none of them'() {
    const flows = await flowsOf([{ file: 'src/ctx.ts', text: "export interface Ctx {\n  transaction: Transaction;\n  logger: Logger;\n  save(): void;\n}\n\nexport async function audit(ctx: Ctx) {\n  return ctx.logger;\n}\n" }], { recognizers: [] });
    assert.ok(flows.traced.every((flow) => !flow.identity.includes('type:Ctx')), flows.traced.map((flow) => flow.identity.join()).join('\n'));
    const identities = buildIdentities({ declarations: [], portCalls: [{ tables: ['versions'], entities: ['Label'], endpoint: null }, { tables: ['crates'], entities: ['Label'], endpoint: null }], routes: [] });
    assert.ok(!identities.same('store:versions', 'store:crates'), 'a type paired with two tables is no table of its own');
  },

  async 'round 1: flows that end only in an error or a log, or at a port no call shows, are not grouped'() {
    const sources = routeFiles(9, (index) => `  console.log(req.body.note${index});\n  await pool.query('INSERT INTO t${index} (note) VALUES ($1)', [req.body.note]);\n  res.status(201).end();`);
    const result = await check(sources, SMALL);
    assert.ok(result.groups.length && !result.groups.some((group) => /-> (log|error|port\.)/.test(group.key) || group.key.startsWith('port.')), result.groups.map((group) => group.key).join('\n'));
  },

  async 'round 1: a Rust Err arm that gives back an Err and a port result the function returns as it is pass the failure on'() {
    const flows = await flowsOf([{ file: 'src/repo.rs', text: 'use sqlx::PgPool;\n\npub struct Order {\n    pub id: i64,\n    pub total: i64,\n}\n\npub async fn remove(pool: &PgPool, id: i64) -> Result<u64, sqlx::Error> {\n    sqlx::query("DELETE FROM orders WHERE id = $1").bind(id).execute(pool).await\n}\n\npub async fn total(pool: &PgPool, id: i64) -> Result<i64, AppError> {\n    let row = match sqlx::query_as::<_, Order>("SELECT id, total FROM orders WHERE id = $1").bind(id).fetch_one(pool).await {\n        Ok(row) => row,\n        Err(error) => {\n            tracing::error!("lookup failed: {error}");\n            return Err(AppError::from(error));\n        }\n    };\n    Ok(row.total)\n}\n' }], { recognizers: [] });
    const ops = (name, sink) => localFlows(flows).filter((text) => text.startsWith(`${name} `) && text.endsWith(sink));
    assert.ok(ops('remove', 'store.write.delete').every((text) => text.includes('PROPAGATE')) && ops('remove', 'store.write.delete').length, localFlows(flows).join('\n'));
    assert.ok(ops('total', 'return').some((text) => text.includes('PROPAGATE')), localFlows(flows).join('\n'));
  },

  async 'round 1: projection is asked only of data that leaves the process, and an aggregate counts as projection'() {
    const toReturn = [JS_DB, ...['a', 'b', 'c'].map((name, k) => ({ file: `server/readers/${name}.js`, text: `const { pool } = require('../db');\n\n${[k, k + 3, k + 6].map((i) => `async function read${i}() {\n  const result = await pool.query('SELECT id, total FROM t${i}');\n  return ${i === 4 ? 'result.rows' : 'result.rows.map((row) => ({ id: row.id }))'};\n}\n`).join('\n')}\nmodule.exports = { ${[k, k + 3, k + 6].map((i) => `read${i}`).join(', ')} };\n` }))];
    const inside = await check(toReturn, SMALL);
    assert.ok(![...inside.findings, ...inside.review].some((finding) => finding.rule === 'missing-step'), short([...inside.findings, ...inside.review]).join('\n'));
    const responses = routeFiles(9, (index) => `  const result = await pool.query('SELECT id, total FROM t${index}');\n  res.json(${index === 4 ? '{ total: result.rows.reduce((sum, row) => sum + row.total, 0) }' : 'result.rows.map((row) => ({ id: row.id, total: row.total }))'});`);
    const summed = await check(responses, SMALL);
    assert.ok(![...summed.findings, ...summed.review].some((finding) => finding.rule === 'missing-step' && finding.missing[0] === 'MAP'), short([...summed.findings, ...summed.review]).join('\n'));
  },

  async 'round 1: layer-skip compares only where work starts, so a script nothing loads that reads the store itself is no layer skipped'() {
    const repo = { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function saveOrder(body) {\n  return pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n}\n\nmodule.exports = { saveOrder };\n" };
    const script = { file: 'scripts/backfill.js', text: "const { pool } = require('../server/db');\n\nasync function backfill(body) {\n  await pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n}\n\nbackfill({ total: 1 });\n" };
    const sources = [...routeFiles(8, () => "  await repo.saveOrder(req.body);\n  res.status(201).end();", "const repo = require('../repo');"), repo, script];
    const result = await check(sources, { rules: { 'layer-skip': 'gate' } });
    assert.deepStrictEqual(short([...result.findings, ...result.review]).filter((text) => text.includes('layer-skip')), []);
    const flows = await flowsOf(sources, { recognizers: [] });
    assert.deepStrictEqual(flows.functions.filter((fn) => fn.name === 'backfill').map((fn) => fn.script), [true]);
  },

  async 'round 1: one crash or swallowed error counts as rare in a group of six to nine flows'() {
    const sources = routeFiles(9, (index) => (index === 2
      ? "  try {\n    const result = await pool.query('SELECT id, total FROM t2');\n    res.json(result.rows.map((row) => ({ id: row.id, total: row.total })));\n  } catch (error) {\n  }"
      : `  try {\n    const result = await pool.query('SELECT id, total FROM t${index}');\n    res.json(result.rows.map((row) => ({ id: row.id, total: row.total })));\n  } catch (error) {\n    next(error);\n  }`));
    const result = await check(sources);
    assert.deepStrictEqual(short(result.findings).filter((text) => text.includes('extra-step')), ['gate extra-step SWALLOW (callback to router.post)'], 'one of nine is rare');
  },

  async 'round 1: a swallow around a later call is put on that call, not on the port the flow starts at'() {
    const flows = await flowsOf([JS_DB, { file: 'server/sync.js', text: "const { pool } = require('./db');\nconst { notify } = require('./notify');\n\nasync function sync() {\n  const result = await pool.query('SELECT id FROM orders');\n  try {\n    await notify(result.rows);\n  } catch (error) {\n  }\n}\n\nmodule.exports = { sync };\n" }, { file: 'server/notify.js', text: "async function notify(rows) {\n  console.log(rows);\n}\n\nmodule.exports = { notify };\n" }], { recognizers: [] });
    const swallow = flows.functions.find((fn) => fn.name === 'sync').flows.flatMap((flow) => flow.ops).find((op) => op.op === 'SWALLOW');
    assert.deepStrictEqual(swallow && swallow.edge, 'sink');
  },

  async 'round 1: in-memory values, text methods, TypeScript type names and hook-like calls are no ports, and a project alias reaches its file'() {
    const flows = await flowsOf([
      { file: 'src/cache.rs', text: 'use std::collections::HashMap;\n\npub fn index(names: Vec<String>) -> HashMap<usize, String> {\n    let mut found: HashMap<usize, String> = HashMap::new();\n    for (i, name) in names.into_iter().enumerate() {\n        found.insert(i, name);\n    }\n    found\n}\n' },
      { file: 'src/env.ts', text: "import { env } from './config';\n\nexport function secure() {\n  return env.URL.startsWith('https://');\n}\n" },
      { file: 'src/ctx.tsx', text: "import { createContext, useContext } from 'react';\n\nexport interface OrderContext {\n  id: string;\n  total: number;\n}\n\nconst OrderContext = createContext<OrderContext | null>(null);\n\nexport function useOrder() {\n  const order = useContext(OrderContext);\n  return order ? order.total : 0;\n}\n\nexport function useTotal() {\n  const store = useStore();\n  return store.total;\n}\n" },
    ], { recognizers: [] });
    assert.deepStrictEqual(flows.portCalls.map((call) => `${call.file} ${call.name} ${call.port}`), []);
    assert.strictEqual(languageOf('app/x.ts').resolveModule('app/components/X.tsx', '~/hooks/useOrder', new Set(['app/hooks/useOrder.ts', 'app/components/X.tsx'])), 'app/hooks/useOrder.ts');
    assert.strictEqual(languageOf('app/x.ts').resolveModule('app/components/X.tsx', '@nestjs/common', new Set(['src/common.ts'])), null);
  },

  async 'field-vocabulary no longer reads a field named key as an id'() {
    const record = (name, field) => `pub struct ${name} {\n    pub ${field}: String,\n    pub label: String,\n}\n`;
    const files = [...['Order', 'Customer', 'Invoice', 'Supplier', 'Product', 'Shipment'].map((name) => ({ file: `src/${name.toLowerCase()}.rs`, text: record(name, 'id') })), { file: 'src/key.rs', text: record('PublicKey', 'key') }];
    const result = await check(files, SMALL);
    assert.deepStrictEqual([...result.findings, ...result.review].filter((finding) => finding.rule === 'field-vocabulary'), []);
  },
  async 'round 2: a transaction run through a function passed by name is a transaction scope in JavaScript, Python and Rust'() {
    const flows = await flowsOf([
      { file: 'src/db.ts', text: 'export const sequelize = { transaction: async (run: unknown) => run };\n' },
      { file: 'src/save.ts', text: 'export async function save(transaction: unknown, data: string) {\n  console.log(transaction, data);\n}\n' },
      { file: 'src/a.ts', text: "import { sequelize } from './db';\nimport { save } from './save';\n\nexport async function one(data: string) {\n  const run = (transaction: unknown) => save(transaction, data);\n  await sequelize.transaction(run);\n}\n" },
      { file: 'svc/__init__.py', text: '' },
      { file: 'svc/save.py', text: 'def save(session, name):\n    print(session, name)\n' },
      { file: 'svc/a.py', text: 'from svc.save import save\n\n\ndef one(session, name):\n    def run(s):\n        save(s, name)\n    session.transaction(run)\n' },
      { file: 'src/lib.rs', text: 'pub fn one(conn: &mut PgConnection, name: String) -> QueryResult<usize> {\n    let run = |c: &mut PgConnection| save(c, name.clone());\n    conn.transaction(run)\n}\n\npub fn save(conn: &mut PgConnection, name: String) -> QueryResult<usize> {\n    Ok(1)\n}\n' },
    ], { recognizers: [] });
    assert.strictEqual(localFlows(flows).filter((text) => text === 'one param TRANSACTION call').length, 3, localFlows(flows).join('\n'));
  },

  async 'round 2: a function reached only by its name handed to a call is no root, yet stays in the layer work starts in'() {
    const flows = await flowsOf([
      { file: 'src/api.js', text: "import axios from 'axios';\n\nexport default axios.create({ baseURL: '/api' });\n" },
      { file: 'src/store/index.js', text: "import tags from './tags';\n\nexport default { modules: { tags } };\n" },
      { file: 'src/store/tags.js', text: "import api from '../api';\n\nexport default {\n  actions: {\n    async fetchTypes() {\n      const res = await api.get('/types');\n      return res.data;\n    },\n    async load({ dispatch }) {\n      const types = await dispatch('tags/fetchTypes');\n      return types;\n    },\n  },\n};\n" },
    ], { recognizers: [] });
    const facts = (name) => flows.functions.filter((fn) => fn.name === name).map((fn) => [fn.root, fn.dispatched]);
    assert.deepStrictEqual([facts('fetchTypes'), facts('load')], [[[false, true]], [[true, false]]]);
  },

  async 'round 2: null guards written as a block, a choice, one test of several, a check of the field the value was put in, or a guard call are read'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer\n\n\nclass Order(Base):\n    id = Column(Integer, primary_key=True)\n    total = Column(Integer)\n' },
      { file: 'app/read.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Order\n\n\ndef block(session: Session):\n    order = session.query(Order).first()\n    if order:\n        return order.total\n\n\ndef choice(session: Session):\n    order = session.query(Order).first()\n    return order.total if order else 0\n\n\ndef both(session: Session, total):\n    order = session.query(Order).first()\n    if order and order.total > total:\n        return order.total\n\n\ndef kept(session: Session, box):\n    order = session.query(Order).first()\n    box.order = order\n    if box.order:\n        return order.total\n\n\ndef unchecked(session: Session):\n    order = session.query(Order).first()\n    return order.total\n' },
      { file: 'Api/OrderService.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.EntityFrameworkCore;\n\npublic class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class ShopDb : DbContext { public DbSet<Order> Orders { get; set; } }\npublic class OrderService\n{\n  private readonly ShopDb _db;\n  public OrderService(ShopDb db) { _db = db; }\n  public async Task<decimal> Total(int id)\n  {\n    var order = await _db.Orders.FirstOrDefaultAsync(o => o.Id == id);\n    Guard.Against.Null(order, nameof(order));\n    return order.Total;\n  }\n}\n' },
    ], { recognizers: [] });
    const reads = localFlows(flows).filter((text) => text.includes(' store.read '));
    assert.deepStrictEqual(reads.sort(), ['OrderService.Total store.read NULL_GUARD return', 'block store.read NULL_GUARD return', 'both store.read NULL_GUARD return', 'choice store.read NULL_GUARD return', 'kept store.read NULL_GUARD return', 'unchecked store.read - return']);
    const marked = (name) => flows.functions.find((fn) => fn.name === name).flows.map((flow) => [Boolean(flow.reads), Boolean(flow.nested)]);
    assert.deepStrictEqual([marked('unchecked'), marked('kept')], [[[true, false]], [[false, false]]], 'a read with no guard before it is marked, a guarded one is not');
  },

  async 'round 2: edge-handling compares a read where it is taken, a null guard left out there is reported once, and a record only put into another value or a script nothing loads is not asked'() {
    const handler = (i) => `@router.get("/r${i}/{order_id}")\ndef read_${i}(order_id: int, session: Session):\n    order = get_order(session, order_id)\n${{ 4: '    return {"total": order.total}\n', 7: '    box = Box()\n    box.order = order\n    return {"box": box}\n' }[i] || '    if not order:\n        raise ValueError("missing")\n    return {"total": order.total}\n'}`;
    const files = [0, 1, 2].map((k) => ({ file: `app/routes/r${k}.py`, text: `from fastapi import APIRouter\nfrom sqlalchemy.orm import Session\n\nfrom app.repo import get_order\n\nrouter = APIRouter()\n\n\n${[0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => i % 3 === k).map(handler).join('\n\n')}` }));
    const sources = [
      { file: 'app/__init__.py', text: '' },
      { file: 'app/routes/__init__.py', text: 'from app.routes import r0, r1, r2\n' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer\n\n\nclass Order(Base):\n    id = Column(Integer, primary_key=True)\n    total = Column(Integer)\n\n\nclass Box:\n    order = None\n' },
      { file: 'app/repo.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Order\n\n\ndef get_order(session: Session, order_id: int) -> Order | None:\n    return session.query(Order).filter(Order.id == order_id).first()\n' },
      { file: 'app/scripts/report.py', text: 'import logging\n\nfrom app.repo import get_order\n\n\ndef report(session, order_id):\n    order = get_order(session, order_id)\n    logging.info(order.total)\n' },
      ...files,
    ];
    const result = await check(sources);
    assert.deepStrictEqual(short(result.findings), []);
    assert.deepStrictEqual(short(result.review.filter((finding) => finding.missing)).filter((text) => text.includes('NULL_GUARD')), ['review edge-handling NULL_GUARD read_4'], 'missing-step does not report the read edge-handling reports');
    const gated = await check(sources, { rules: { 'edge-handling:NULL_GUARD': 'gate' } });
    assert.deepStrictEqual(short(gated.findings), ['gate edge-handling NULL_GUARD read_4']);
  },

  async 'round 2: a Rust match on a name a let binds from a call handles what that call gives back'() {
    const flows = await flowsOf([{ file: 'src/main.rs', text: 'use sqlx::PgPool;\n\npub async fn remove(pool: &PgPool, id: i64) -> Result<(), String> {\n    let r = sqlx::query("DELETE FROM things WHERE id = $1").bind(id).execute(pool).await;\n    match r {\n        Ok(_) => Ok(()),\n        Err(e) => Err(e.to_string()),\n    }\n}\n\nfn main() {}\n' }], { recognizers: [] });
    assert.deepStrictEqual(localFlows(flows).filter((text) => text.startsWith('remove ')), ['remove param PROPAGATE store.write.delete']);
  },

  async 'round 2: field-vocabulary leaves out a field some record keeps beside the usual name and a timestamp-like name of another value or type'() {
    const record = (name, fields) => `export interface ${name} {\n${fields.map((field) => `  ${field};`).join('\n')}\n}\n`;
    const names = ['Order', 'Customer', 'Invoice', 'Supplier', 'Product', 'Shipment'];
    const files = [
      ...names.map((name) => ({ file: `src/${name.toLowerCase()}.ts`, text: record(name, ['id: string', 'updatedAt: string']) })),
      { file: 'src/event.ts', text: record('Event', ['id: string', 'uuid: string', 'updatedAt: string']) },
      { file: 'src/eventBase.ts', text: record('EventBase', ['uuid: string', 'updatedAt: string']) },
      { file: 'src/diff.ts', text: record('ExtendedChange', ['id: string', 'modified: Change[]']) },
      { file: 'src/comment.ts', text: record('CommentProps', ['id: string', 'previousCommentUpdatedAt: string']) },
    ];
    const result = await check(files, SMALL);
    assert.deepStrictEqual([...result.findings, ...result.review].filter((finding) => finding.rule === 'field-vocabulary').map((finding) => finding.function), []);
  },

  async 'round 3: the key of a one-record read comes from outside only when a request or a caller outside the codebase can send it'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer, String\n\n\nclass Thing(Base):\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n' },
      { file: 'app/service.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Thing\n\n\ndef get(session: Session, thing_id: int) -> Thing | None:\n    return session.query(Thing).filter(Thing.id == thing_id).first()\n\n\ndef exists(session: Session, thing_id: int):\n    return session.query(Thing).filter(Thing.id == thing_id).count() > 0\n' },
      { file: 'app/flows.py', text: 'from app import service\n\n\ndef refresh(session, thing_id):\n    thing = service.get(session, thing_id)\n    return thing.name\n\n\ndef checked(session, thing_id):\n    found = service.exists(session, thing_id)\n    if found:\n        thing = service.get(session, thing_id)\n        return thing.name\n\n\ndef reread(session, thing_id):\n    thing = service.get(session, thing_id)\n    note(session, thing_id)\n    return thing.name\n\n\ndef note(session, thing_id):\n    thing = service.get(session, thing_id)\n    return thing.name\n' },
      { file: 'app/views.py', text: 'from fastapi import APIRouter, BackgroundTasks\nfrom sqlalchemy.orm import Session\n\nfrom app import flows, service\n\nrouter = APIRouter()\n\n\n@router.get("/things/{thing_id}")\ndef read_thing(thing_id: int, session: Session, tasks: BackgroundTasks):\n    thing = service.get(session, thing_id)\n    flows.refresh(session, thing.id)\n    tasks.add_task(later, session=session, thing_id=thing.id)\n    flows.checked(session, thing_id)\n    flows.reread(session, thing_id)\n    return {"name": thing.name}\n\n\ndef later(session, thing_id):\n    thing = service.get(session, thing_id)\n    return thing.name\n' },
    ], { recognizers: [] });
    const found = {};
    for (const flow of flows.traced.filter((item) => item.keyFrom && item.via.length > 1 && item.via[0].returns)) found[flow.via[1].function] = [...new Set([...(found[flow.via[1].function] || []), flow.keyFrom])];
    assert.deepStrictEqual(found, { read_thing: ['outside'], refresh: ['inside'], checked: ['inside'], reread: ['inside'], note: ['inside'], later: ['inside'] });
  },

  async 'round 3: a null guard is not asked of a read that finds again a record the code already holds'() {
    const handler = (i) => `@router.get("/r${i}/{order_id}")\ndef read_${i}(order_id: int, session: Session):\n    order = get_order(session, order_id)\n    if not order:\n        raise ValueError("missing")\n${i === 4 || i === 5 ? '    total = recount(session, order.id)\n' : ''}    return {"total": order.total}\n`;
    const files = [0, 1, 2].map((k) => ({ file: `app/routes/r${k}.py`, text: `from fastapi import APIRouter\nfrom sqlalchemy.orm import Session\n\nfrom app.repo import get_order, recount\n\nrouter = APIRouter()\n\n\n${[0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => i % 3 === k).map(handler).join('\n\n')}` }));
    const sources = [
      { file: 'app/__init__.py', text: '' },
      { file: 'app/routes/__init__.py', text: 'from app.routes import r0, r1, r2, r3\n' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer\n\n\nclass Order(Base):\n    id = Column(Integer, primary_key=True)\n    total = Column(Integer)\n' },
      { file: 'app/repo.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Order\n\n\ndef get_order(session: Session, order_id: int) -> Order | None:\n    return session.query(Order).filter(Order.id == order_id).first()\n\n\ndef recount(session: Session, order_id: int) -> int:\n    order = get_order(session, order_id)\n    return order.total\n' },
      ...files,
    ];
    const guarded = (result) => [...result.findings, ...result.review].filter((finding) => finding.missing.includes('NULL_GUARD')).map((finding) => finding.function);
    assert.deepStrictEqual(guarded(await check(sources)), [], 'recount finds again an order its callers hold');
    const sent = { file: 'app/routes/r3.py', text: 'from fastapi import APIRouter\nfrom sqlalchemy.orm import Session\n\nfrom app.repo import recount\n\nrouter = APIRouter()\n\n\n@router.get("/count/{order_id}")\ndef count(order_id: int, session: Session):\n    return {"total": recount(session, order_id)}\n' };
    assert.deepStrictEqual(guarded(await check([...sources, sent])), ['count'], 'an id a request sends reaches recount, and the flow is compared at the entry');
  },

  async 'round 3: a file loaded inside a function, through an import of all names, as a plugin or by an export counts as loaded, and a migration does not'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/cli.py', text: 'import click\n\n\n@click.command()\ndef run():\n    from app.jobs.daily import job\n    job()\n' },
      { file: 'app/jobs/daily.py', text: 'def job():\n    return 1\n' },
      { file: 'app/plugins/base.py', text: 'class Plugin:\n    def send(self, text):\n        return text\n' },
      { file: 'app/plugins/slack.py', text: 'from app.plugins.base import Plugin\n\n\nclass SlackPlugin(Plugin):\n    def send(self, text):\n        return text.upper()\n' },
      { file: 'app/base/__init__.py', text: 'from app.base.v1 import *\n' },
      { file: 'app/base/v1.py', text: 'def helper():\n    return 2\n' },
      { file: 'app/revisions/versions/0001.py', text: 'from sqlalchemy.orm import declarative_base\n\nBase = declarative_base()\n\n\nclass Thing(Base):\n    def touch(self):\n        return 3\n\n\ndef upgrade():\n    return Thing().touch()\n' },
      { file: 'web/src/api/things.js', text: "export function list() {\n  return fetch('/api/things');\n}\n" },
      { file: 'web/scripts/build.js', text: "function build() {\n  return 4;\n}\n\nbuild();\n" },
    ], { recognizers: [] });
    const script = Object.fromEntries(flows.functions.map((fn) => [fn.name, fn.script]));
    assert.deepStrictEqual(script, { run: true, job: false, 'Plugin.send': false, 'SlackPlugin.send': false, helper: false, 'Thing.touch': true, upgrade: true, list: false, build: true });
  },

  async 'round 4: a held value finds the same record again only when it is that record; a field of it used to look up another table does not'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer, String\n\n\nclass Thing(Base):\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n\n\nclass Project(Base):\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n\n\nclass Person(Base):\n    id = Column(Integer, primary_key=True)\n    email = Column(String)\n    project_id = Column(Integer)\n' },
      { file: 'app/service.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Person, Project, Thing\n\n\ndef get_thing(session: Session, thing_id: int) -> Thing | None:\n    return session.query(Thing).filter(Thing.id == thing_id).first()\n\n\ndef make_thing(session: Session, name: str) -> Thing:\n    thing = Thing(name=name)\n    session.add(thing)\n    return thing\n\n\ndef get_project(session: Session, name: str) -> Project | None:\n    return session.query(Project).filter(Project.name == name).first()\n\n\ndef get_person(session: Session, email: str, project_id: int) -> Person | None:\n    return session.query(Person).filter(Person.email == email, Person.project_id == project_id).first()\n' },
      { file: 'app/flows.py', text: 'from app import service\n\n\ndef refresh(session, thing_id):\n    thing = service.get_thing(session, thing_id)\n    return thing.name\n\n\ndef create(session, name, creator):\n    project = service.get_project(session, name)\n    person = service.get_person(session, creator.email, project.id)\n    return person.id\n' },
      { file: 'app/views.py', text: 'from fastapi import APIRouter\nfrom sqlalchemy.orm import Session\n\nfrom app import flows, service\n\nrouter = APIRouter()\n\n\n@router.post("/things")\ndef create_thing(name: str, session: Session, current_user: CurrentUser):\n    thing = service.make_thing(session, name)\n    flows.refresh(session, thing.id)\n    return {"id": flows.create(session, name, current_user)}\n' },
    ], { recognizers: [] });
    const found = {};
    for (const flow of flows.traced.filter((item) => item.keyFrom && item.via.length > 1 && item.via[0].returns)) {
      const at = `${flow.via[0].function} in ${flow.via[1].function}`;
      found[at] = [...new Set([...(found[at] || []), flow.keyFrom])];
    }
    assert.deepStrictEqual(found, { 'get_thing in refresh': ['inside'], 'get_project in create': ['outside'], 'get_person in create': ['held'] });
  },

  async 'round 4: a plain function a call registers by its name is where work starts, and one handed with the arguments it runs with is a background task'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/handlers.py', text: 'def handle_a(body):\n    return body\n\n\ndef later(order_id):\n    return order_id\n\n\ndef helper(value):\n    return value\n' },
      { file: 'app/bot.py', text: 'from app.handlers import handle_a, later\n\n\n@app.command("go")\ndef go(body):\n    app.tasks.add_task(later, order_id=body["id"])\n\n\ndef configure():\n    app.command("a")(handle_a)\n' },
    ], { recognizers: [] });
    const facts = Object.fromEntries(flows.functions.map((fn) => [fn.name, [fn.root, fn.start]]));
    assert.deepStrictEqual([facts.handle_a, facts.later, facts.helper], [[true, 'handler'], [true, 'task'], [false, null]]);
  },

  async 'round 4: a null guard is judged one read at a time, among reads of the same kind of work, and not asked of a read inside a try that handles the failure'() {
    const body = {
      4: '    order = get_order(session, order_id)\n    if not order:\n        raise ValueError("missing")\n    customer = get_customer(session, customer_id)\n    return {"total": order.total, "name": customer.name}\n',
      5: '    try:\n        order = get_order(session, order_id)\n        return {"total": order.total}\n    except Exception:\n        return {"total": 0}\n',
      6: '    tasks.add_task(later, session=session, order_id=order_id)\n    return {"queued": order_id}\n',
    };
    const handler = (i) => `@router.get("/r${i}/{order_id}")\ndef read_${i}(order_id: int, customer_id: int, session: Session, tasks: BackgroundTasks):\n${body[i] || '    order = get_order(session, order_id)\n    if not order:\n        raise ValueError("missing")\n    return {"total": order.total}\n'}`;
    const files = [0, 1, 2].map((k) => ({ file: `app/routes/r${k}.py`, text: `from fastapi import APIRouter, BackgroundTasks\nfrom sqlalchemy.orm import Session\n\nfrom app.repo import get_customer, get_order\nfrom app.tasks import later\n\nrouter = APIRouter()\n\n\n${[0, 1, 2, 3, 4, 5, 6, 7, 8].filter((i) => i % 3 === k).map(handler).join('\n\n')}` }));
    const posted = (name) => `def ${name}(session: Session, body):\n    order = get_order(session, body["order_id"])\n    session.delete(order)\n`;
    const sources = [
      { file: 'app/__init__.py', text: '' },
      { file: 'app/routes/__init__.py', text: 'from app.routes import r0, r1, r2\n' },
      { file: 'app/models.py', text: 'from sqlalchemy import Column, Integer, String\n\n\nclass Order(Base):\n    id = Column(Integer, primary_key=True)\n    total = Column(Integer)\n\n\nclass Customer(Base):\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n' },
      { file: 'app/repo.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Customer, Order\n\n\ndef get_order(session: Session, order_id: int) -> Order | None:\n    return session.query(Order).filter(Order.id == order_id).first()\n\n\ndef get_customer(session: Session, customer_id: int) -> Customer | None:\n    return session.query(Customer).filter(Customer.id == customer_id).first()\n' },
      { file: 'app/tasks.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.repo import get_order\n\n\ndef later(session: Session, order_id):\n    order = get_order(session, order_id)\n    session.delete(order)\n' },
      { file: 'app/handlers.py', text: `from sqlalchemy.orm import Session\n\nfrom app.repo import get_order\n\n\n${['handle_a', 'handle_b', 'handle_c'].map(posted).join('\n\n')}` },
      { file: 'app/bot.py', text: 'from app.handlers import handle_a, handle_b, handle_c\n\n\ndef configure():\n    app.command("a")(handle_a)\n    app.command("b")(handle_b)\n    app.command("c")(handle_c)\n' },
      ...files,
    ];
    const result = await check(sources);
    assert.deepStrictEqual(short([...result.findings, ...result.review].filter((finding) => (finding.missing || []).includes('NULL_GUARD'))), ['review edge-handling NULL_GUARD read_4']);
  },

  async 'round 3: a record that only extends another one carries the body, and a route value of an aliased type is request data'() {
    const flows = await flowsOf([
      { file: 'app/__init__.py', text: '' },
      { file: 'app/models.py', text: 'from typing import Annotated\n\nfrom pydantic import BaseModel, Field\n\nThingId = Annotated[int, Field(gt=0)]\n\n\nclass ThingBase(BaseModel):\n    name: str\n\n\nclass ThingCreate(ThingBase):\n    pass\n' },
      { file: 'app/views.py', text: 'from fastapi import APIRouter\n\nfrom app.models import ThingCreate, ThingId\n\nrouter = APIRouter()\n\n\n@router.post("/things")\ndef create_thing(thing_in: ThingCreate):\n    return {"name": thing_in.name}\n\n\n@router.get("/things/{thing_id}")\ndef read_thing(thing_id: ThingId):\n    return {"id": thing_id}\n' },
    ], { recognizers: [] });
    assert.deepStrictEqual(localFlows(flows).filter((text) => text.includes('external')).sort(), ['create_thing external.body MAP response', 'read_thing external.route - response']);
  },
};
