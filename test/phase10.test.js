const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, languageOf, sourceFiles } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');
const { treeFiles, readBlobs } = require('../src/git');
const { NAMES } = require('../src/flow/recognizers');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const SCRATCH = process.env.DRY_CHECK_SCRATCH || os.tmpdir();
const REAL_JS = { dir: path.join(os.tmpdir(), 'dry-check-test-repos', 'real-js'), commit: 'ee72eba4056392c95a27bc48d385d3f54ba38a18' };
const SMALL = { minGroup: 3, usualShare: 0.6, rareShare: 0.34 };
const OFF = { recognizers: [] };

const SLICES = [['orders', 'isLoading', 'error'], ['customers', 'isLoading', 'error'], ['invoices', 'isLoading', 'error'], ['suppliers', 'isLoading', 'error'], ['products', 'isLoading', 'error'], ['shipments', 'fetching', 'failure']];
const STORE_PAGES = [['OrdersPage', 'orders'], ['OrdersWidget', 'orders'], ['OrdersSummary', 'orders'], ['CustomersPage', 'customers'], ['InvoicesPage', 'invoices'], ['SuppliersPage', 'suppliers'], ['ProductsPage', 'products'], ['ShipmentsPage', 'shipments']];

/**
 * What the removed lifecycle check (src/lifecycle.js, `--lifecycle`) found, run on each target before it was deleted,
 * and the general-rule findings each of its findings appears as. The lifecycle check listed three kinds of finding:
 * mixed (one endpoint loaded in more than one style), minority (a style few endpoints of a kind use) and offShape (a
 * store slice whose loading and error flags are named differently from the rest). On the JS fixture client it found
 * none: each endpoint was reached one way, every kind had fewer than 4 endpoints, and both slices write their initial
 * state in place, which it did not read. On real-js it reached no endpoint at all, since every request goes through a
 * superagent wrapper it did not know, so it found none there either. The React/Redux sample below was written so the
 * lifecycle check finds one of each kind; `general` lists what the general rules find at the default settings, and
 * `smaller` what they also find with minGroup 4 and usualShare 0.75.
 */
const PARITY = [
  { target: 'test/fixtures/js', lifecycle: { files: 16, requests: 9, endpoints: 4, components: 4, slices: 2 }, findings: [] },
  { target: 'real-js', lifecycle: { files: 38, requests: 22, endpoints: 0, components: 32, slices: 8 }, findings: [] },
  {
    target: 'react-redux sample',
    lifecycle: { files: 17, requests: 8, endpoints: 7, components: 10, slices: 6 },
    findings: [
      {
        lifecycle: 'mixed: GET /api/orders is loaded through the store by OrdersPage, OrdersSummary and OrdersWidget, and directly by OrderHistory',
        general: ['review layer-skip OrderHistory > (callback to useEffect)'],
        smaller: ['review same-data-different-route OrderHistory > (callback to useEffect)', 'review data-owner OrderHistory > (callback to useEffect)'],
      },
      {
        lifecycle: 'minority: loads of lists are done through the store for 6 of 7 endpoints; GET /api/reports is loaded directly by ReportsPage',
        general: ['review layer-skip ReportsPage > (callback to useEffect)'],
        smaller: [],
      },
      {
        lifecycle: 'offShape: slice shipments (src/store/shipmentsSlice.js) has no isLoading and no error, which the other slices use',
        general: ['review field-vocabulary shipments slice'],
        smaller: [],
      },
    ],
  },
];

/**
 * Capitalizes a word.
 * @param {string} word
 * @returns {string}
 */
function cap(word) {
  return word[0].toUpperCase() + word.slice(1);
}

/**
 * The React/Redux sample of the parity table: six Redux Toolkit slices, each loading its list with axios in a thunk,
 * one of them naming its loading and error flags differently; eight pages that read a slice through the store; and two
 * pages that load their data themselves into component state, one of them an endpoint the store pages also load.
 * @returns {{file: string, text: string}[]}
 */
function reduxSample() {
  const files = [{ file: 'src/store/store.js', text: `import { configureStore } from '@reduxjs/toolkit';\n${SLICES.map(([name]) => `import ${name} from './${name}Slice';`).join('\n')}\n\nexport const store = configureStore({ reducer: { ${SLICES.map(([name]) => name).join(', ')} } });\n` }];
  for (const [name, loading, error] of SLICES) {
    files.push({ file: `src/store/${name}Slice.js`, text: `import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';\nimport axios from 'axios';\n\nconst initialState = { items: [], ${loading}: false, ${error}: null };\n\nexport const load${cap(name)} = createAsyncThunk('${name}/load', async () => {\n  const response = await axios.get('/api/${name}');\n  return response.data;\n});\n\nconst ${name}Slice = createSlice({\n  name: '${name}',\n  initialState,\n  reducers: {},\n  extraReducers: (builder) => {\n    builder.addCase(load${cap(name)}.fulfilled, (state, action) => {\n      state.items = action.payload;\n    });\n  },\n});\n\nexport default ${name}Slice.reducer;\n` });
  }
  for (const [page, name] of STORE_PAGES) {
    files.push({ file: `src/pages/${page}.jsx`, text: `import React, { useEffect } from 'react';\nimport { useDispatch, useSelector } from 'react-redux';\nimport { load${cap(name)} } from '../store/${name}Slice';\n\nexport default function ${page}() {\n  const dispatch = useDispatch();\n  const { items } = useSelector((state) => state.${name});\n  useEffect(() => {\n    dispatch(load${cap(name)}());\n  }, [dispatch]);\n  return <ul>{items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>;\n}\n` });
  }
  for (const [page, name] of [['OrderHistory', 'orders'], ['ReportsPage', 'reports']]) {
    files.push({ file: `src/pages/${page}.jsx`, text: `import React, { useEffect, useState } from 'react';\nimport axios from 'axios';\n\nexport default function ${page}() {\n  const [items, setItems] = useState([]);\n  useEffect(() => {\n    axios.get('/api/${name}').then((response) => setItems(response.data));\n  }, []);\n  return <ul>{items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>;\n}\n` });
  }
  return files;
}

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
 * The source files of real-js at its pinned commit, from the copy the snapshot run fetched.
 * @returns {{file: string, text: string}[]}
 */
function realJsSources() {
  const entries = treeFiles(REAL_JS.dir, REAL_JS.commit);
  const kept = new Set(sourceFiles(entries.map((entry) => entry.file), false));
  const used = entries.filter((entry) => kept.has(entry.file));
  const blobs = readBlobs(REAL_JS.dir, used.map((entry) => entry.sha));
  return used.map((entry) => ({ file: entry.file, text: blobs.get(entry.sha) }));
}

/**
 * The consistency input of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<object[]>}
 */
async function partsOf(sources) {
  await prepare(sources.map((source) => source.file));
  return sources.filter(({ file }) => languageOf(file)).map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }));
}

/**
 * The flows of some source texts, with the given flow options.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options]
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources, options = {}) {
  return buildFlows((await partsOf(sources)).map((part) => part.flow), options);
}

/**
 * Runs the consistency check on some source texts, with the duplication matches for drifted copies.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [settings] thresholds and rule levels
 * @param {object} [options] flow options, like recognizers
 * @returns {Promise<ReturnType<typeof analyzeConsistency>>}
 */
async function check(sources, settings = {}, options = {}) {
  const parts = await partsOf(sources);
  const result = analyze({ units: parts.flatMap((part) => part.units), sequences: parts.flatMap((part) => part.sequences) }, { threshold: 0.8, minLines: 6 });
  return analyzeConsistency({ flows: buildFlows(parts.map((part) => part.flow), options), matches: result.matches, options: settings });
}

/**
 * Every finding of a check, gated and review, in short form: level, rule and function.
 * @param {ReturnType<typeof analyzeConsistency>} result
 * @returns {string[]}
 */
function findingTexts(result) {
  return [...result.findings, ...result.review].filter((finding) => finding.function).map((finding) => `${finding.level} ${finding.rule} ${finding.function}`);
}

/**
 * The port calls of some flows in short form: file, name, class, direction, verb, tables and records.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function portTexts(flows) {
  return flows.portCalls.map((call) => `${call.file} ${call.name} ${call.class} ${call.direction} ${call.verb} [${call.tables.join(',')}] [${call.entities.join(',')}]`).sort();
}

/**
 * The local flows of the entry functions of some flows in short form: function, source, operations (with the
 * function that does each, when told), sink and the fields the sink is handed.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function entryFlows(flows) {
  return flows.functions.filter((fn) => fn.entry).flatMap((fn) => fn.flows.map((flow) => `${fn.name} ${flow.source.kind} ${flow.ops.map((op) => `${op.op}${op.by ? `(${op.by})` : ''}`).join('>') || '-'} ${flow.sink.kind}${flow.sink.fields ? ` [${flow.sink.fields.join(',')}]` : ''}`)).sort();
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
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'dry-check-phase10-'));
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

/**
 * A FastAPI app of seven handlers over three files that write a request body to the store; six check the total
 * themselves, and the one at index 6 takes a pydantic model and checks nothing itself.
 * @returns {{file: string, text: string}[]}
 */
function fastapiApp() {
  const handler = (i) => (i === 6
    ? `@router.post("/orders${i}")\nasync def create_${i}(body: OrderModel, db: AsyncSession = Depends(get_db)):\n    await db.execute("INSERT INTO orders (total) VALUES (:t)", {"t": body.total})\n    return {"ok": True}\n`
    : `@router.post("/orders${i}")\nasync def create_${i}(body: OrderIn, db: AsyncSession = Depends(get_db)):\n    if body.total < 0:\n        raise HTTPException(status_code=422)\n    await db.execute("INSERT INTO orders (total) VALUES (:t)", {"t": body.total})\n    return {"ok": True}\n`);
  const files = [[], [], []];
  for (let i = 0; i < 7; i += 1) files[i % 3].push(handler(i));
  return [
    { file: 'app/__init__.py', text: '' },
    { file: 'app/models.py', text: 'from pydantic import BaseModel\n\n\nclass OrderIn:\n    total: float\n    note: str\n\n\nclass OrderModel(BaseModel):\n    total: float\n    note: str\n' },
    ...files.map((list, k) => ({ file: `app/r${k}.py`, text: `from fastapi import APIRouter, Depends, HTTPException\nfrom sqlalchemy.ext.asyncio import AsyncSession\n\nfrom app.models import OrderIn, OrderModel\n\nrouter = APIRouter()\n\n\n${list.join('\n\n')}` })),
  ];
}

/**
 * An Express app of eight write handlers over three files, seven guarded by requireAuth and the one at index 5 not;
 * with global set, the app also runs passport.authenticate for every request.
 * @param {boolean} global
 * @returns {{file: string, text: string}[]}
 */
function expressApp(global) {
  const handler = (i) => `router.post('/orders${i}', ${i === 5 ? '' : 'requireAuth, '}async (req, res) => {\n  const body = req.body;\n  await pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n  res.status(201).end();\n});\n`;
  const files = [[], [], []];
  for (let i = 0; i < 8; i += 1) files[i % 3].push(handler(i));
  return [
    { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
    { file: 'server/auth.js', text: 'function requireAuth(req, res, next) {\n  next();\n}\n\nmodule.exports = { requireAuth };\n' },
    { file: 'server/app.js', text: `const express = require('express');\nconst passport = require('passport');\n\nconst app = express();\napp.use(express.json());\n${global ? "app.use(passport.authenticate('jwt', { session: false }));\n" : ''}module.exports = app;\n` },
    ...files.map((list, k) => ({ file: `server/routes/r${k}.js`, text: `const express = require('express');\nconst { pool } = require('../db');\nconst { requireAuth } = require('../auth');\n\nconst router = express.Router();\n\n${list.join('\n')}\nmodule.exports = router;\n` })),
  ];
}

module.exports = {
  async 'parity: every finding of the removed lifecycle check appears as a general-rule finding, as the table records'() {
    const fixture = await check(fixtureSources('js').filter((source) => source.file.startsWith('client/')));
    const real = await check(realJsSources());
    const sample = await check(reduxSample());
    const smaller = await check(reduxSample(), { minGroup: 4, usualShare: 0.75 });
    const found = { 'test/fixtures/js': findingTexts(fixture), 'real-js': findingTexts(real), 'react-redux sample': findingTexts(sample) };
    for (const row of PARITY) {
      for (const finding of row.findings) {
        for (const expected of finding.general) assert.ok(found[row.target].includes(expected), `${row.target}: "${finding.lifecycle}" should appear as ${expected}; found ${found[row.target].join(' | ')}`);
        for (const expected of finding.smaller) assert.ok(findingTexts(smaller).includes(expected), `${row.target}: "${finding.lifecycle}" should appear as ${expected} at minGroup 4; found ${findingTexts(smaller).join(' | ')}`);
      }
    }
    assert.deepStrictEqual(PARITY.map((row) => row.findings.length), [0, 0, 3], 'the lifecycle check found nothing on the fixture client or real-js, and one of each kind on the sample');
    assert.deepStrictEqual(real.findings, [], 'real-js: no gated finding, as the lifecycle check had none');
    const data = smaller.review.find((finding) => finding.rule === 'data-owner');
    assert.ok(data.text.some((line) => line === '3 of 4 functions that read endpoint:/api/orders keep it in holder redux store orders; OrderHistory > (callback to useEffect) keeps it in holder component state.'), data.text.join('\n'));
    const vocabulary = sample.review.filter((finding) => finding.rule === 'field-vocabulary').map((finding) => `${finding.function} ${finding.extra.join()} ${finding.group} ${finding.file}`);
    assert.deepStrictEqual(vocabulary, ['shipments slice fetching slice records src/store/shipmentsSlice.js', 'shipments slice failure slice records src/store/shipmentsSlice.js']);
  },

  async 'parity: with the recognizers off the store pages and the direct pages are still told apart, under the raw holder names'() {
    const off = await check(reduxSample(), { minGroup: 4, usualShare: 0.75 }, OFF);
    const texts = findingTexts(off);
    for (const expected of ['review layer-skip OrderHistory > (callback to useEffect)', 'review layer-skip ReportsPage > (callback to useEffect)', 'review data-owner OrderHistory > (callback to useEffect)']) assert.ok(texts.includes(expected), `${expected}: ${texts.join(' | ')}`);
    assert.ok(!texts.some((text) => text.includes('field-vocabulary')), 'slice records come from the react-redux recognizer only');
    const data = off.review.find((finding) => finding.rule === 'data-owner');
    assert.ok(data.text.some((line) => line.includes('keep it in holder useDispatch;') && line.endsWith('keeps it in holder useState.')), data.text.join('\n'));
  },

  async 'react-redux: component state and the redux store with its slice name the holders, for reads and dispatches alike, and functions are worded as components and hooks'() {
    const flows = await flowsOf(fixtureSources('js'));
    assert.ok(flows.recognizers.names.includes('react-redux'), flows.recognizers.names.join());
    const holders = flows.functions.filter((fn) => fn.file.startsWith('client/')).flatMap((fn) => fn.flows.flatMap((flow) => [flow.source.holder, flow.sink.holder].filter(Boolean)).map((holder) => `${fn.name.split(' > ')[0]} ${holder}`));
    assert.deepStrictEqual([...new Set(holders)].sort(), ['CustomersPage redux store customers', 'NewCustomerForm component state', 'OrderHistory component state', 'OrdersPage redux store orders']);
    const labels = flows.functions.filter((fn) => fn.label).map((fn) => `${fn.name} ${fn.label}`).sort();
    assert.ok(labels.includes('CustomersPage component') && labels.includes('OrderHistory > (callback to useEffect) component'), labels.join(' | '));
    const hook = await flowsOf([{ file: 'src/useOrders.js', text: "import { useEffect, useState } from 'react';\n\nexport function useOrders() {\n  const [orders, setOrders] = useState([]);\n  useEffect(() => {\n    fetch('/api/orders').then((response) => response.json()).then((body) => setOrders(body));\n  }, []);\n  return orders;\n}\n" }]);
    assert.ok(hook.functions.length === 4 && hook.functions.every((fn) => fn.label === 'hook'), hook.functions.map((fn) => `${fn.name} ${fn.label}`).join(' | '));
    const sample = await check(reduxSample());
    const skip = sample.review.find((finding) => finding.rule === 'layer-skip' && finding.function.startsWith('OrderHistory'));
    assert.ok(skip.text.some((line) => line.startsWith('This flow: component OrderHistory > (callback to useEffect) (src/pages/OrderHistory.jsx:')), skip.text.join('\n'));
  },

  async 'react-redux: the initial state of each slice is a record of role slice, written in place, as a variable, or for a plain reducer, with the fields of state factories'() {
    const inPlace = await flowsOf(fixtureSources('js'));
    assert.deepStrictEqual(inPlace.dataRecords.filter((record) => record.role).map((record) => `${record.name} ${record.file}:${record.line} ${record.fields.join(',')}`), ['customers slice client/src/store/customersSlice.js:9 items,fetching,failure', 'orders slice client/src/store/ordersSlice.js:11 items,isLoading,error']);
    const plain = await flowsOf([
      { file: 'src/store.js', text: "import { combineReducers } from 'redux';\nimport carts from './carts';\n\nexport default combineReducers({ carts });\n" },
      { file: 'src/carts.js', text: "const makeEntryState = () => ({ status: 'idle', error: null });\nconst initialState = { list: makeEntryState(), detail: { busy: false } };\n\nexport default function reducer(state = initialState, action) {\n  return state;\n}\n" },
    ]);
    assert.deepStrictEqual(plain.dataRecords.filter((record) => record.role).map((record) => `${record.name} ${record.file}:${record.line} ${record.fields.join(',')}`), ['carts slice src/carts.js:4 list,detail,busy,status,error']);
    assert.deepStrictEqual(plain.recognizers.ideas.slice['loading flag'].includes('status'), true, 'status counts as a loading flag of a slice');
    assert.deepStrictEqual((await flowsOf(fixtureSources('js'), OFF)).dataRecords.filter((record) => record.role), [], 'none with the recognizer off');
  },

  async 'react-redux: a TypeScript initial state with a type annotation is a slice record, as the Redux Toolkit docs write it'() {
    const typed = reduxSample().map((source) => {
      const slice = SLICES.find(([name]) => source.file === `src/store/${name}Slice.js`);
      if (!slice) return source;
      const [name, loading, error] = slice;
      return { file: source.file.replace(/\.js$/, '.ts'), text: source.text.replace('const initialState = ', `interface ${cap(name)}State {\n  items: unknown[];\n  ${loading}: boolean;\n  ${error}: string | null;\n}\n\nconst initialState: ${cap(name)}State = `) };
    });
    const flows = await flowsOf(typed);
    const slices = flows.dataRecords.filter((record) => record.role === 'slice').map((record) => `${record.name} ${record.fields.join(',')}`);
    assert.deepStrictEqual(slices, SLICES.map(([name, loading, error]) => `${name} slice items,${loading},${error}`));
    const vocabulary = (await check(typed)).review.filter((finding) => finding.rule === 'field-vocabulary' && finding.group === 'slice records').map((finding) => `${finding.function} ${finding.extra.join()} ${finding.file}`);
    assert.deepStrictEqual(vocabulary, ['shipments slice fetching src/store/shipmentsSlice.ts', 'shipments slice failure src/store/shipmentsSlice.ts'], 'the slice loading and error words apply as for the untyped form');
  },

  async 'http-server: framework binding names tell the request part of an entry parameter in every language'() {
    const cs = await flowsOf([
      { file: 'Api/OrdersController.cs', text: 'using Microsoft.AspNetCore.Mvc;\n[ApiController]\n[Route("api/[controller]")]\npublic class OrdersController : ControllerBase {\n  [HttpGet]\n  public IActionResult List([FromQuery] PageQuery page, [FromServices] Clock clock) { return Ok(page.Limit); }\n  [HttpGet("[action]/{id}")]\n  public IActionResult Find([FromRoute] int id) { return Ok(id); }\n}\npublic class PageQuery { public int Limit { get; set; } }\npublic class Clock { public int Now { get; set; } }\n' },
    ]);
    assert.deepStrictEqual(cs.functions.filter((fn) => fn.entry).map((fn) => `${fn.name} ${fn.entry.verb} ${fn.entry.path}`), ['OrdersController.List GET /api/orders', 'OrdersController.Find GET /api/orders/find/:p'], 'the http-server recognizer writes out [controller] and [action]');
    assert.deepStrictEqual(entryFlows(cs), ['OrdersController.Find external.route - response', 'OrdersController.List external.query - response [Limit]'], 'the injected Clock carries no request data');
    const rs = await flowsOf([{ file: 'src/main.rs', text: 'use axum::extract::{Path, Query, State};\nuse axum::Json;\npub struct PageQuery { pub limit: i64 }\npub async fn list(State(pool): State<PgPool>, Query(page): Query<PageQuery>) -> Json<i64> { Json(page.limit) }\npub async fn get(Path(id): Path<i64>) -> Json<i64> { Json(id) }\npub fn app() -> Router { Router::new().route("/orders", axum::routing::get(list)).route("/orders/:id", axum::routing::get(get)) }\n' }]);
    assert.deepStrictEqual(entryFlows(rs), ['get external.route - response', 'list external.query - response [limit]']);
    const off = await flowsOf([{ file: 'src/main.rs', text: 'use axum::extract::{Path, Query, State};\nuse axum::Json;\npub struct PageQuery { pub limit: i64 }\npub async fn list(State(pool): State<PgPool>, Query(page): Query<PageQuery>) -> Json<i64> { Json(page.limit) }\npub fn app() -> Router { Router::new().route("/orders", axum::routing::get(list)) }\n' }], OFF);
    assert.deepStrictEqual(entryFlows(off), ['list external.body - response [limit]'], 'with the recognizer off a declared record parameter reads as the body');
    const py = await flowsOf([{ file: 'app/main.py', text: 'from fastapi import FastAPI, Query, Header, Depends\n\napp = FastAPI()\n\n@app.get("/orders")\nasync def list_orders(limit: int = Query(20), token: str = Header(None), db = Depends(get_db)):\n    return {"limit": limit, "token": token, "db": db}\n' }]);
    assert.deepStrictEqual(entryFlows(py), ['list_orders external.header - response [limit,token,db]', 'list_orders external.query - response [limit,token,db]']);
    const ts = await flowsOf([{ file: 'src/orders.controller.ts', text: "import { Controller, Get, Query, Param, Req } from '@nestjs/common';\n@Controller('orders')\nexport class OrdersController {\n  @Get(':id')\n  find(@Param('id') id: string, @Query() q: Page) { return { id, q }; }\n}\nexport class Page { limit: number; }\n" }]);
    assert.deepStrictEqual(entryFlows(ts), ['OrdersController.find external.query - response [id,q]', 'OrdersController.find external.route - response [id,q]']);
  },

  async 'http-server: a module-level Flask request object is request data inside an entry, and nowhere else'() {
    const flows = await flowsOf([{ file: 'app.py', text: 'from flask import Flask, request, jsonify\nimport sqlite3\n\napp = Flask(__name__)\n\n@app.route("/users", methods=["POST"])\ndef create_user():\n    data = request.get_json()\n    conn = sqlite3.connect("app.db")\n    conn.execute("INSERT INTO users (name) VALUES (?)", (data["name"],))\n    return jsonify(data)\n\n@app.route("/users")\ndef list_users():\n    limit = request.args.get("limit")\n    return jsonify({"limit": limit})\n\ndef helper():\n    return request.form\n' }]);
    assert.deepStrictEqual(entryFlows(flows), ['create_user external.body - response', 'create_user external.body - store.write.create', 'list_users external.query MAP response [limit]']);
    assert.deepStrictEqual(flows.functions.find((fn) => fn.name === 'helper').flows, [], 'a function that is no entry reads no request');
    assert.deepStrictEqual(entryFlows(await flowsOf([{ file: 'app.py', text: 'from flask import Flask, request, jsonify\n\napp = Flask(__name__)\n\n@app.route("/users")\ndef list_users():\n    limit = request.args.get("limit")\n    return jsonify({"limit": limit})\n' }], OFF)), [], 'with the recognizer off it is no source');
  },

  async 'http-server: startup code that checks every request is assumed, so a missing step it covers is no finding'() {
    const startups = {
      aspnet: [{ file: 'Program.cs', text: 'using Microsoft.AspNetCore.Builder;\nvar builder = WebApplication.CreateBuilder(args);\nbuilder.Services.AddControllers(o => o.Filters.Add(new AuthorizeFilter()));\nbuilder.Services.AddFluentValidationAutoValidation();\nvar app = builder.Build();\napp.Run();\n' }],
      mapped: [{ file: 'Program.cs', text: 'using Microsoft.AspNetCore.Builder;\nvar app = WebApplication.CreateBuilder(args).Build();\napp.MapControllers().RequireAuthorization();\napp.Run();\n' }],
      fallback: [{ file: 'Program.cs', text: 'using Microsoft.AspNetCore.Authorization;\nvar builder = WebApplication.CreateBuilder(args);\nbuilder.Services.AddAuthorization(o => { o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build(); });\nvar app = builder.Build();\napp.UseAuthorization();\napp.MapControllers();\napp.Run();\n' }],
      fallbackBuilder: [
        { file: 'Startup.cs', text: 'using Microsoft.AspNetCore.Authorization;\npublic class Startup {\n  public void ConfigureServices(IServiceCollection services) {\n    services.AddAuthorizationBuilder().SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireRole("staff").Build());\n  }\n  public void Configure(IApplicationBuilder app) {\n    app.UseAuthorization();\n  }\n}\n' },
      ],
      fallbackUnused: [{ file: 'Program.cs', text: 'using Microsoft.AspNetCore.Authorization;\nvar builder = WebApplication.CreateBuilder(args);\nbuilder.Services.AddAuthorization(o => { o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build(); });\nvar app = builder.Build();\napp.MapControllers();\napp.Run();\n' }],
      fallbackOpen: [{ file: 'Program.cs', text: 'using Microsoft.AspNetCore.Authorization;\nvar builder = WebApplication.CreateBuilder(args);\nbuilder.Services.AddAuthorization(o => { o.FallbackPolicy = null; });\nvar app = builder.Build();\napp.UseAuthorization();\napp.MapControllers();\napp.Run();\n' }],
      nest: [{ file: 'src/main.ts', text: "import { NestFactory } from '@nestjs/core';\nimport { ValidationPipe } from '@nestjs/common';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  app.useGlobalPipes(new ValidationPipe());\n  app.useGlobalGuards(new JwtAuthGuard());\n}\n" }],
      fastapi: [{ file: 'app/main.py', text: 'from fastapi import FastAPI, Depends\n\napp = FastAPI(dependencies=[Depends(get_current_user)])\n' }],
      express: [{ file: 'src/app.js', text: "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.use('/static', express.static('public'));\napp.use(requireAuth);\nmodule.exports = app;\n" }],
      axum: [{ file: 'src/main.rs', text: 'use axum::Router;\npub fn app() -> Router { Router::new().layer(axum::middleware::from_fn(require_auth)) }\n' }],
      plain: [{ file: 'src/app.js', text: "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.use('/admin', requireAuth);\nmodule.exports = app;\n" }],
    };
    const assumed = {};
    for (const [name, sources] of Object.entries(startups)) assumed[name] = (await flowsOf(sources)).recognizers.assumed;
    assert.deepStrictEqual(assumed, {
      aspnet: { AUTHORIZE: ['external'], VALIDATE: ['external'] },
      mapped: { AUTHORIZE: ['external'] },
      fallback: { AUTHORIZE: ['external'] },
      fallbackBuilder: { AUTHORIZE: ['external'] },
      fallbackUnused: {},
      fallbackOpen: {},
      nest: { AUTHORIZE: ['external'], VALIDATE: ['external'] },
      fastapi: { AUTHORIZE: ['external'] },
      express: { AUTHORIZE: ['external'] },
      axum: { AUTHORIZE: ['external'] },
      plain: {},
    });
    const guarded = await check(expressApp(false));
    assert.deepStrictEqual(guarded.review.filter((finding) => finding.rule === 'missing-authorization').map((finding) => finding.function), ['(callback to router.post)'], 'the one route with no requireAuth');
    const global = await check(expressApp(true));
    assert.deepStrictEqual(global.review.filter((finding) => finding.rule === 'missing-authorization'), [], 'passport.authenticate on every request covers it');
    assert.strictEqual((await check(expressApp(true), {}, OFF)).review.filter((finding) => finding.rule === 'missing-authorization').length, 1, 'with the recognizer off the startup code is not read');
  },

  async 'http-server: a configured assume overrides the steps the startup code is assumed to do'() {
    const missing = (result) => result.review.filter((finding) => finding.rule === 'missing-authorization').map((finding) => finding.function);
    assert.deepStrictEqual(missing(await check(expressApp(true), { assume: { AUTHORIZE: [] } })), ['(callback to router.post)'], 'an empty AUTHORIZE list takes back the global auth the recognizer assumed');
    assert.deepStrictEqual(missing(await check(expressApp(true), { assume: {} })), ['(callback to router.post)'], 'an empty assume takes back every step the recognizer assumed');
    assert.deepStrictEqual(missing(await check(expressApp(true), { assume: { VALIDATE: ['external'] } })), ['(callback to router.post)'], 'a configured assume is the whole list, not added to the recognized one');
    assert.deepStrictEqual(missing(await check(expressApp(false), { assume: { AUTHORIZE: ['external'] } })), [], 'a configured assume still covers a step the code does not show');
  },

  async 'http-server and missing-authorization read an auth name the same way, from the one word list the core keeps'() {
    const jwt = (sources) => sources.map((source) => ({ file: source.file, text: source.text.replace(/requireAuth/g, 'verifyJwt') }));
    const routed = await check(jwt(expressApp(false)));
    assert.deepStrictEqual(routed.review.filter((finding) => finding.rule === 'missing-authorization').map((finding) => finding.function), ['(callback to router.post)'], 'verifyJwt on a route counts as authorization');
    const app = jwt(expressApp(false)).map((source) => (source.file === 'server/app.js' ? { file: source.file, text: source.text.replace('module.exports', 'app.use(verifyJwt);\nmodule.exports') } : source));
    assert.deepStrictEqual((await flowsOf(app)).recognizers.assumed, { AUTHORIZE: ['external'] }, 'verifyJwt on every request is assumed');
    const src = path.join(ROOT, 'src');
    const copies = listFiles(src).filter((file) => file.endsWith('.js')).filter((file) => /new Set\(\['authorize'|split\(' > '\)\.pop\(\)\.split\(/.test(fs.readFileSync(path.join(src, file), 'utf8')));
    assert.deepStrictEqual(copies, ['flow/identity.js'], 'the auth word list and simpleName have one home');
  },

  'no top-level function of the source is a copy of another, and following an import to the file that defines a name has one home'() {
    const src = path.join(ROOT, 'src');
    const bodies = new Map();
    const following = [];
    for (const file of listFiles(src).filter((name) => name.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(src, file), 'utf8');
      for (const match of text.matchAll(/^function (\w+)\([^)]*\) \{\n([\s\S]*?)\n\}$/gm)) {
        const body = match[2].replace(/\s+/g, ' ').trim();
        bodies.set(body, [...(bodies.get(body) || []), `${file}#${match[1]}`]);
      }
      if (/\.find\(\(\w+\) => \w+\.default\)/.test(text)) following.push(file);
    }
    const copies = [...bodies.values()].filter((where) => where.length > 1).map((where) => where.join(' ')).sort();
    assert.deepStrictEqual(copies, [
      'flow/recognizers/data-access.js#detect flow/recognizers/http-server.js#detect flow/recognizers/messaging.js#detect flow/recognizers/schemas.js#detect',
      'languages/csharp.js#callReader languages/python.js#callReader',
      'languages/csharp.js#isFunction languages/python.js#isFunction',
      'languages/csharp.js#plainString languages/python.js#plainString',
    ], 'only methods of a recognizer or language adapter that read the names of their own module share a body; languageName lives in extract.js alone');
    assert.deepStrictEqual(following, ['flow/ports.js'], 'the recognizers follow imports through the core definitionOf, not a copy of it');
  },

  async 'react-redux follows an import to the file that defines a name the same way the port code does, a module written from a base folder and a default export with no name included'() {
    const sources = [
      { file: 'src/lib/api.js', text: "import axios from 'axios';\n\nconst api = axios.create({ baseURL: '/api' });\n\nexport default api;\n" },
      { file: 'src/store/ordersSlice.js', text: "import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';\nimport api from 'lib/api';\n\nexport const loadOrders = createAsyncThunk('orders/load', async () => {\n  const response = await api.get('/orders');\n  return response.data;\n});\n\nconst ordersSlice = createSlice({ name: 'orderList', initialState: { items: [] }, reducers: { setOrders: (state, action) => { state.items = action.payload; } } });\n\nexport const { setOrders } = ordersSlice.actions;\n\nexport default ordersSlice.reducer;\n" },
      { file: 'src/store/store.js', text: "import { configureStore } from '@reduxjs/toolkit';\nimport ordersReducer from 'store/ordersSlice';\n\nexport const store = configureStore({ reducer: { orders: ordersReducer } });\n" },
      { file: 'src/pages/OrdersPage.jsx', text: "import React, { useEffect } from 'react';\nimport { useDispatch } from 'react-redux';\nimport api from 'lib/api';\nimport { setOrders } from 'store/ordersSlice';\n\nexport default function OrdersPage() {\n  const dispatch = useDispatch();\n  useEffect(() => {\n    api.get('/orders').then((response) => dispatch(setOrders(response.data)));\n  }, [dispatch]);\n  return <ul />;\n}\n" },
    ];
    const flows = await flowsOf(sources);
    assert.deepStrictEqual(flows.portCalls.map((call) => `${call.file} ${call.port}`).sort(), ['src/pages/OrdersPage.jsx src/lib/api.js#api', 'src/store/ordersSlice.js src/lib/api.js#api'], "the port code reads 'lib/api' as src/lib/api.js");
    const holders = flows.functions.flatMap((fn) => fn.flows.flatMap((flow) => [flow.source.holder, flow.sink.holder].filter(Boolean)));
    assert.deepStrictEqual([...new Set(holders)], ['redux store orders'], "react-redux reads 'store/ordersSlice' as src/store/ordersSlice.js, for the action it imports and for the reducer the store names under orders");
  },

  async 'data-access: known libraries make certain store calls with their tables, records and directions, in every language'() {
    const cases = {
      django: [{ file: 'app/models.py', text: 'from django.db import models\n\n\nclass Order(models.Model):\n    total = models.IntegerField()\n' }, { file: 'app/views.py', text: 'from app.models import Order\n\n\ndef list_orders(request):\n    rows = Order.objects.filter(total__gt=0)\n    return rows\n\n\ndef create_order(request, data):\n    return Order.objects.create(**data)\n' }],
      prisma: [{ file: 'src/db.js', text: "import { PrismaClient } from '@prisma/client';\nexport const prisma = new PrismaClient();\n" }, { file: 'src/orders.js', text: "import { prisma } from './db';\nexport async function list() {\n  const rows = await prisma.order.findMany();\n  return rows;\n}\nexport async function create(data) {\n  return prisma.order.create({ data });\n}\n" }],
      typeorm: [{ file: 'src/user.service.ts', text: "import { Repository } from 'typeorm';\nexport class User { id: number; name: string; }\nexport class UserService {\n  constructor(private users: Repository<User>) {}\n  async add(dto: User) {\n    const user = this.users.create(dto);\n    return this.users.save(user);\n  }\n}\n" }],
      knex: [{ file: 'src/db.js', text: "const knex = require('knex');\nconst db = knex({ client: 'pg' });\nasync function list() {\n  const rows = await db('orders').select('*');\n  return rows;\n}\nasync function add(order) {\n  await db('orders').insert(order);\n}\nmodule.exports = { list, add };\n" }],
      firebase: [{ file: 'src/save.js', text: "import { getDatabase, ref, set } from 'firebase/database';\nimport firebase from 'firebase';\nconst db = getDatabase();\nexport function save(order) {\n  set(ref(db, '/orders/' + order.id), order);\n}\nexport function save2(order) {\n  firebase.database().ref('/orders/' + order.id).set(order);\n}\n" }],
      dapper: [{ file: 'Api/Repo.cs', text: 'using Dapper;\nusing System.Data;\npublic class Order { public int Id { get; set; } }\npublic class Repo {\n  private readonly IDbConnection _conn;\n  public Repo(IDbConnection conn) { _conn = conn; }\n  public void Put(Order order) { _conn.Execute("PutOrder", order); }\n  public Order Get(int id) { return _conn.QueryFirst<Order>("GetOrder", new { id }); }\n}\n' }],
      ef: [{ file: 'Api/Db.cs', text: 'using Microsoft.EntityFrameworkCore;\npublic class Order { public int Id { get; set; } }\npublic class AppDb : ShopDb { }\npublic class ShopDb : DbContext { }\npublic class Svc {\n  private readonly AppDb _db;\n  public Svc(AppDb db) { _db = db; }\n  public void Wipe() { _db.Set<Order>().RemoveRange(); }\n}\n' }],
      sqlalchemy: [{ file: 'app/repo.py', text: 'from sqlalchemy.orm import Session\n\n\ndef add(session: Session, order: dict):\n    session.add(order)\n' }],
      sqlx: [{ file: 'src/repo.rs', text: 'use sqlx::PgPool;\npub async fn start(pool: &PgPool) -> Result<(), sqlx::Error> {\n    let tx = pool.begin().await?;\n    tx.commit().await?;\n    Ok(())\n}\n' }],
      diesel: [{ file: 'src/repo.rs', text: 'use diesel::prelude::*;\npub struct Order { pub id: i64 }\npub struct NewOrder { pub total: i64 }\npub fn list(conn: &mut PgConnection) -> Vec<Order> {\n    orders::table.filter(orders::total.gt(0)).load::<Order>(conn).unwrap()\n}\npub fn add(conn: &mut PgConnection, order: &NewOrder) {\n    diesel::insert_into(orders::table).values(order).execute(conn).unwrap();\n}\n' }],
    };
    const on = {};
    const off = {};
    for (const [name, sources] of Object.entries(cases)) {
      on[name] = portTexts(await flowsOf(sources));
      off[name] = portTexts(await flowsOf(sources, OFF));
    }
    assert.deepStrictEqual(on, {
      django: ['app/views.py create store write create [] [Order]', 'app/views.py filter store read null [] [Order]'],
      prisma: ['src/orders.js create store write create [order] []', 'src/orders.js findMany store read null [order] []'],
      typeorm: ['src/user.service.ts save store write null [user] [User]'],
      knex: ['src/db.js insert store write create [orders] []', 'src/db.js select store read null [orders] []'],
      firebase: ['src/save.js set store write create [] []', 'src/save.js set store write create [orders] []'],
      dapper: ['Api/Repo.cs Execute store write null [] []', 'Api/Repo.cs QueryFirst store read null [] [Order]'],
      ef: ['Api/Db.cs RemoveRange store write delete [] [Order]'],
      sqlalchemy: ['app/repo.py add store write create [] []'],
      sqlx: ['src/repo.rs begin store read null [] []'],
      diesel: ['src/repo.rs unwrap store read null [orders] [Order]', 'src/repo.rs unwrap store write create [orders] []'],
    });
    assert.deepStrictEqual(off.django, [], 'a manager call on a declared model is no port without the recognizer');
    assert.deepStrictEqual(off.prisma, ['src/orders.js create unknown write create [] []', 'src/orders.js findMany unknown read null [] []']);
    assert.deepStrictEqual(off.typeorm, ['src/user.service.ts create store write create [user] [User]', 'src/user.service.ts save store write null [user] [User]'], 'create(dto) builds an entity in memory; only the recognizer knows');
    assert.ok(off.firebase.every((text) => text.includes(' http ')), `a database path reads as a URL without the recognizer: ${off.firebase.join(' | ')}`);
    assert.deepStrictEqual(off.dapper, [], 'a stored procedure call shows no evidence without the recognizer');
    assert.deepStrictEqual(off.sqlx, ['src/repo.rs begin unknown read null [] []']);
    assert.deepStrictEqual(off.diesel, []);
  },

  async 'schemas: a body the framework checks against the rules its record declares counts as validated, in every language'() {
    const cases = {
      py: [{ file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\napp = FastAPI()\n\n\nclass OrderIn(BaseModel):\n    total: float\n\n\nclass Plain:\n    total: float\n\n\n@app.post("/a")\nasync def create_a(body: OrderIn):\n    return {"total": body.total}\n\n\n@app.post("/b")\nasync def create_b(body: Plain):\n    return {"total": body.total}\n' }],
      cs: [{ file: 'Api/C.cs', text: 'using Microsoft.AspNetCore.Mvc;\nusing System.ComponentModel.DataAnnotations;\n[ApiController]\n[Route("api/a")]\npublic class AController : ControllerBase {\n  [HttpPost]\n  public IActionResult Create(OrderRequest request) { return Ok(new { request.Total }); }\n}\n[Route("api/b")]\npublic class BController : ControllerBase {\n  [HttpPost]\n  public IActionResult Create(OrderRequest request) { return Ok(new { request.Total }); }\n}\npublic class OrderRequest { [Required, Range(1, 100)] public decimal Total { get; set; } }\n' }],
      ts: [{ file: 'src/main.ts', text: "import { ValidationPipe } from '@nestjs/common';\nasync function bootstrap(app: App) {\n  app.useGlobalPipes(new ValidationPipe());\n}\n" }, { file: 'src/orders.controller.ts', text: "import { Controller, Post, Body } from '@nestjs/common';\nimport { IsNumber } from 'class-validator';\nexport class CreateOrderDto { @IsNumber() total: number; }\n@Controller('orders')\nexport class OrdersController {\n  @Post()\n  create(@Body() body: CreateOrderDto) { return { total: body.total }; }\n}\n" }],
      rs: [{ file: 'src/main.rs', text: 'use axum::Json;\nuse validator::Validate;\n#[derive(Deserialize, Validate)]\npub struct NewOrder {\n    #[validate(range(min = 1))]\n    pub total: i64,\n}\npub async fn create(ValidatedJson(body): ValidatedJson<NewOrder>) -> Json<i64> { Json(body.total) }\npub async fn plain(Json(body): Json<NewOrder>) -> Json<i64> { Json(body.total) }\npub fn app() -> Router { Router::new().route("/a", axum::routing::post(create)).route("/b", axum::routing::post(plain)) }\n' }],
    };
    const found = {};
    for (const [name, sources] of Object.entries(cases)) found[name] = entryFlows(await flowsOf(sources));
    assert.deepStrictEqual(found, {
      py: ['create_a external.body VALIDATE(OrderIn)>MAP response [total]', 'create_b external.body MAP response [total]'],
      cs: ['AController.Create external.body VALIDATE(OrderRequest)>MAP response [Total]', 'BController.Create external.body MAP response [Total]'],
      ts: ['OrdersController.create external.body VALIDATE(CreateOrderDto)>MAP response [total]'],
      rs: ['create external.body VALIDATE(NewOrder) response [total]', 'plain external.body - response [total]'],
    });
    const noPipe = entryFlows(await flowsOf(cases.ts.slice(1)));
    assert.deepStrictEqual(noPipe, ['OrdersController.create external.body MAP response [total]'], 'class-validator checks nothing without a ValidationPipe');
    assert.deepStrictEqual(entryFlows(await flowsOf(cases.py, OFF)), ['create_a external.body MAP response [total]', 'create_b external.body MAP response [total]']);
  },

  async 'schemas: declared validation clears a missing validation step that the recognizers off would report'() {
    const on = await check(fastapiApp());
    const off = await check(fastapiApp(), {}, OFF);
    const missing = (result) => result.findings.filter((finding) => finding.rule === 'missing-step').map((finding) => `${finding.function} ${finding.missing.join()}`);
    assert.deepStrictEqual(missing(off), ['create_6 VALIDATE'], 'the handler that checks nothing itself');
    assert.deepStrictEqual(missing(on), [], 'its pydantic model is checked by FastAPI');
  },

  async 'schemas: fields a record never sends are left out of a response, which counts as mapped, and so does a declared response model'() {
    const rs = await flowsOf([{ file: 'src/main.rs', text: 'use axum::extract::{Path, State};\nuse axum::Json;\nuse serde::Serialize;\n#[derive(Serialize)]\npub struct User {\n    pub id: i64,\n    #[serde(skip_serializing)]\n    pub password_hash: String,\n}\npub async fn show(Path(id): Path<i64>, State(pool): State<PgPool>) -> Result<Json<User>, AppError> {\n    let user: User = sqlx::query_as::<_, User>("SELECT id, password_hash FROM users WHERE id = $1").bind(id).fetch_one(&pool).await?;\n    Ok(Json(user))\n}\npub fn app() -> Router { Router::new().route("/users/:id", axum::routing::get(show)) }\n' }]);
    assert.deepStrictEqual(entryFlows(rs).filter((text) => text.includes('store.read')), ['show store.read PROPAGATE>MAP response [id]']);
    const cs = await flowsOf([{ file: 'Api/U.cs', text: 'using Microsoft.AspNetCore.Mvc;\nusing System.Text.Json.Serialization;\n[Route("api/users")]\npublic class UsersController : ControllerBase {\n  [HttpPost]\n  public IActionResult Echo([FromBody] User user) { return Ok(user); }\n}\npublic class User { public int Id { get; set; } [JsonIgnore] public string PasswordHash { get; set; } }\n' }]);
    assert.deepStrictEqual(entryFlows(cs), ['UsersController.Echo external.body MAP response [Id]']);
    const csOff = await flowsOf([{ file: 'Api/U.cs', text: 'using Microsoft.AspNetCore.Mvc;\nusing System.Text.Json.Serialization;\n[Route("api/users")]\npublic class UsersController : ControllerBase {\n  [HttpPost]\n  public IActionResult Echo([FromBody] User user) { return Ok(user); }\n}\npublic class User { public int Id { get; set; } [JsonIgnore] public string PasswordHash { get; set; } }\n' }], OFF);
    assert.deepStrictEqual(entryFlows(csOff), ['UsersController.Echo external.body - response [Id,PasswordHash]']);
    const py = await flowsOf([{ file: 'app/main.py', text: 'from fastapi import FastAPI\nfrom pydantic import BaseModel\n\napp = FastAPI()\n\n\nclass OrderOut(BaseModel):\n    id: int\n\n\n@app.get("/orders/{order_id}", response_model=OrderOut)\nasync def get_order(order_id: int):\n    return {"id": order_id, "secret": "x"}\n' }]);
    assert.deepStrictEqual(entryFlows(py), ['get_order external.route MAP response [id,secret]']);
  },

  async 'the config can name the recognizers to turn on, and an empty list turns them all off'() {
    const sources = fixtureSources('js');
    assert.deepStrictEqual((await flowsOf(sources)).recognizers.names, ['react-redux', 'http-server']);
    assert.deepStrictEqual((await flowsOf(sources, { recognizers: ['http-server'] })).recognizers.names, ['http-server']);
    assert.deepStrictEqual((await flowsOf(sources, OFF)).recognizers.names, []);
    assert.deepStrictEqual(NAMES, ['react-redux', 'http-server', 'data-access', 'schemas', 'messaging']);
    withRepo(reduxSample(), (dir) => {
      const on = JSON.parse(run(dir, ['--all', '--json']).stdout);
      assert.ok(on.consistency.review.some((finding) => finding.rule === 'field-vocabulary'), 'on by default when the code shows its signals');
      fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: { recognizers: [] } }));
      const off = JSON.parse(run(dir, ['--all', '--json']).stdout);
      assert.ok(!off.consistency.review.some((finding) => finding.rule === 'field-vocabulary'), 'off with an empty list');
      fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: { recognizers: ['redux'] } }));
      const bad = run(dir, ['--all']);
      assert.deepStrictEqual([bad.status, bad.stderr.includes('"consistency.recognizers" has an unknown recognizer "redux"')], [2, true], bad.stderr);
      const help = run(dir, ['--help']);
      assert.ok(help.stdout.includes('Optional recognizers (react-redux, http-server, data-access, schemas, messaging)'), help.stdout);
    });
  },

  'the lifecycle check is gone: its file, its option and every reference to it'() {
    assert.ok(!fs.existsSync(path.join(ROOT, 'src', 'lifecycle.js')), 'src/lifecycle.js is removed');
    const files = [...listFiles(path.join(ROOT, 'src')).map((file) => path.join('src', file)), path.join('bin', 'dry-check.js'), 'README.md', 'package.json'];
    for (const file of files) assert.ok(!/lifecycle/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} names the lifecycle check`);
    withRepo(fixtureSources('js'), (dir) => {
      const result = run(dir, ['--lifecycle']);
      assert.deepStrictEqual([result.status, result.stderr.trim(), result.stdout], [2, 'dry-check: Unknown option --lifecycle', '']);
      const all = run(dir, ['--all', '--lifecycle']);
      assert.deepStrictEqual([all.status, all.stderr.trim()], [2, 'dry-check: Unknown option --lifecycle'], 'no alias in any mode');
    });
  },

  'a duplication-only run has no consistency part'() {
    withRepo(reduxSample(), (dir) => {
      const only = JSON.parse(run(dir, ['--all', '--json', '--only', 'duplication']).stdout);
      assert.ok(!('consistency' in only));
    });
  },
};
