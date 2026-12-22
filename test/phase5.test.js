const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, extractUnits, languageOf } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');
const { commonSteps } = require('../src/sequence');

const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(__dirname, '..', 'bin', 'dry-check.js');
const PLAN_GATES = { 'layer-skip': 'gate', 'edge-handling:CRASH': 'gate', 'edge-handling:SWALLOW': 'gate', 'missing-step:VALIDATE': 'gate', 'missing-step:MAP': 'gate', 'missing-step:HANDLE': 'gate', 'missing-step:PROPAGATE': 'gate', 'missing-step:CONVERT': 'gate', 'extra-step': 'gate' };
const SMALL = { minGroup: 3, usualShare: 0.6, rareShare: 0.34, rules: PLAN_GATES };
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
 * The flows of one fixture folder, built once.
 * @param {string} folder
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function fixtureFlows(folder) {
  if (!builtFlows.has(folder)) {
    const files = listFiles(path.join(FIXTURES, folder), FIXTURES).filter((file) => languageOf(file)).sort();
    await prepare(files);
    builtFlows.set(folder, buildFlows(files.map((file) => extractUnits(file, fs.readFileSync(path.join(FIXTURES, file), 'utf8'), new Map(), { consistency: true }).flow)));
  }
  return builtFlows.get(folder);
}

/**
 * The flows of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function sourceFlows(sources) {
  await prepare(sources.map((source) => source.file));
  return buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow));
}

/**
 * A finding in short form: level, rule, the operation that differs, function and file.
 * @param {object} finding
 * @returns {string}
 */
function findingText(finding) {
  const what = [...finding.missing, ...finding.extra, ...finding.order].join('>');
  return `${finding.level} ${finding.rule}${what ? ` ${what}` : ''} ${finding.function} ${finding.file}`;
}

/**
 * The findings of a result that name a flow, gated and review, in short form, sorted.
 * @param {ReturnType<typeof analyzeConsistency>} result
 * @returns {string[]}
 */
function findingTexts(result) {
  return [...result.findings, ...result.review].filter((finding) => finding.flow).map(findingText).sort();
}

/**
 * Express route files: count handlers spread over three files, each reading a table and sending the rows through the
 * body a function writes for it.
 * @param {number} count
 * @param {(index: number) => string} body the handler body for one index
 * @returns {{file: string, text: string}[]}
 */
function routeFiles(count, body) {
  const files = ['a', 'b', 'c'].map((name) => ({ file: `server/routes/${name}.js`, lines: ["const express = require('express');", "const { pool } = require('../db');", "const repo = require('../repo');", '', 'const router = express.Router();', ''] }));
  for (let index = 0; index < count; index += 1) {
    files[index % 3].lines.push(`router.post('/r${index}', async (req, res, next) => {`, body(index), '});', '');
  }
  return [
    { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
    ...files.map(({ file, lines }) => ({ file, text: `${lines.join('\n')}module.exports = router;\n` })),
  ];
}

/**
 * Nine jobs with no entry over three files, each a method of a job table a scheduler file loads, reading a table,
 * mapping the rows and posting them; all but sync4 post through the shared sendOrders. With shared, each job gets its
 * rows back from the shared loadOrders instead of reading the store itself.
 * @param {boolean} shared
 * @returns {{file: string, text: string}[]}
 */
function jobFiles(shared) {
  const read = (i) => (shared ? `    const rows = await loadOrders('orders${i}');` : `    const result = await pool.query('SELECT id, total FROM orders${i}');\n    const rows = result.rows;`);
  const files = ['a', 'b', 'c'].map((name, k) => ({
    file: `jobs/sync_${name}.js`,
    text: `const axios = require('axios');\nconst { pool } = require('./db');\nconst { loadOrders } = require('./read');\nconst { sendOrders } = require('./hook');\n\nmodule.exports = {\n${[k, k + 3, k + 6].map((i) => `  async sync${i}() {\n${read(i)}\n    const out = rows.map((row) => ({ id: row.id, total: row.total }));\n    ${i === 4 ? "await axios.post('https://hooks.example.com/orders', out);" : 'await sendOrders(out);'}\n  },\n`).join('\n')}};\n`,
  }));
  return [
    { file: 'jobs/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
    { file: 'jobs/read.js', text: "const { pool } = require('./db');\n\nasync function loadOrders(table) {\n  const result = await pool.query(`SELECT id, total FROM ${table}`);\n  return result.rows;\n}\n\nmodule.exports = { loadOrders };\n" },
    { file: 'jobs/hook.js', text: "const axios = require('axios');\n\nasync function sendOrders(rows) {\n  await axios.post('https://hooks.example.com/orders', rows);\n}\n\nmodule.exports = { sendOrders };\n" },
    { file: 'jobs/schedule.js', text: "const a = require('./sync_a');\nconst b = require('./sync_b');\nconst c = require('./sync_c');\n\nmodule.exports = [a, b, c];\n" },
    ...files,
  ];
}

/**
 * FastAPI route files: ten list handlers over three files, each reading a table and returning the open rows of the
 * first page as the line a function writes for it.
 * @param {(index: number) => string} line
 * @returns {{file: string, text: string}[]}
 */
function pyListFiles(line) {
  const handlers = [0, 1, 2].map((k) => [k, k + 3, k + 6, k + 9].filter((i) => i < 10).map((i) => `@router.get("/r${i}")\nasync def list_${i}(session: AsyncSession):\n    result = await session.execute(text("SELECT id, status FROM orders${i}"))\n    rows = result.all()\n    ${line(i)}\n    return items\n`));
  return [
    { file: 'app/__init__.py', text: '' },
    ...handlers.map((bodies, k) => ({ file: `app/routers/r${k}.py`, text: `from fastapi import APIRouter\nfrom sqlalchemy import text\nfrom sqlalchemy.ext.asyncio import AsyncSession\n\nrouter = APIRouter()\n\n\n${bodies.join('\n\n')}` })),
  ];
}

module.exports = {
  'the shared sequence helper finds the longest run two step lists share in order'() {
    assert.deepStrictEqual(commonSteps(['VALIDATE', 'MAP', 'save'], ['MAP', 'save']), [1, 2]);
    assert.deepStrictEqual(commonSteps(['a', 'b', 'c', 'd'], ['b', 'x', 'd']), [1, 3]);
    assert.deepStrictEqual(commonSteps([], ['a']), []);
    const source = fs.readFileSync(CLI, 'utf8');
    assert.ok(source.includes("require('../src/sequence')") && !source.includes('function commonSteps'), 'bin/dry-check.js uses the shared helper and no longer defines its own');
  },

  async 'JavaScript fixture: the planted deviations are found and the consistent handlers are not flagged'() {
    const result = analyzeConsistency({ flows: await fixtureFlows('js'), options: SMALL });
    const gated = result.findings.map(findingText).sort();
    assert.deepStrictEqual(gated, [
      'gate edge-handling SWALLOW (callback to router.delete) js/server/routes/orders.js',
      'gate layer-skip port call in place (callback to router.post) js/server/routes/invoices.js',
      'gate layer-skip port call in place OrderHistory > (callback to useEffect) js/client/src/pages/OrderHistory.jsx',
      'gate missing-step MAP (callback to router.get) js/server/routes/customers.js',
      'gate missing-step VALIDATE (callback to router.post) js/server/routes/invoices.js',
      'gate missing-step VALIDATE OrderHistory > (callback to useEffect) js/client/src/pages/OrderHistory.jsx',
    ]);
    const missingMap = result.findings.find((finding) => finding.rule === 'missing-step' && finding.missing[0] === 'MAP');
    assert.strictEqual(missingMap.line, 28, 'GET /customers/:id sends the row it read with no projection');
    assert.strictEqual(missingMap.data.boundary, 'GET /api/customers/:p');
    assert.deepStrictEqual(missingMap.usual.examples.map((item) => item.by), ['toCustomerView', 'toOrderView', '(callback to router.post)'], 'the examples name the functions that do the step');
    assert.ok(missingMap.text.includes('3 of 4 flows of this kind do MAP; this one does not.'), missingMap.text.join('\n'));
    const missingValidate = result.findings.find((finding) => finding.rule === 'missing-step' && finding.file.endsWith('invoices.js'));
    assert.ok(missingValidate.text.includes('Missing VALIDATE before HANDLE.'), `the LCS diff names where the step is missing: ${missingValidate.text.join('\n')}`);
    const consistent = ['customers.js:41', 'orders.js:41', 'orders.js:28', 'customers.js:19', 'orders.js:19', 'orders.js:55'];
    for (const place of consistent) assert.ok(!result.findings.some((finding) => `${finding.file}:${finding.line}`.endsWith(place)), `${place} is consistent and has no gated finding`);
    assert.strictEqual(result.deviating, 4, 'a flow counts once however many findings it has');
    assert.strictEqual(result.inconsistency, Math.round((result.deviating / result.eligible) * 10000) / 100);
    assert.strictEqual(result.resolvedShare, 1);
  },

  async 'Python fixture: the response that skips the projection is found'() {
    const result = analyzeConsistency({ flows: await fixtureFlows('py'), options: SMALL });
    assert.deepStrictEqual(result.findings.map(findingText), ['gate missing-step MAP get_customer py/app/routers/customers.py']);
    const group = result.groups.find((item) => item.key === 'store.read -> response');
    assert.deepStrictEqual([group.judged, group.usual.sequence, group.usual.exemplar.function], [true, ['NULL_GUARD', 'MAP'], 'get_order']);
  },

  async 'C# fixture: the planted deviations are found and the consistent controllers are not flagged'() {
    const result = analyzeConsistency({ flows: await fixtureFlows('cs'), options: SMALL });
    assert.deepStrictEqual(result.findings.map(findingText).sort(), [
      'gate edge-handling SWALLOW OrdersController.Delete cs/Shop.Api/Controllers/OrdersController.cs',
      'gate extra-step SQL InvoicesController.Create cs/Shop.Api/Controllers/InvoicesController.cs',
      'gate missing-step MAP CustomersController.Get cs/Shop.Api/Controllers/CustomersController.cs',
      'gate missing-step MAP InvoicesController.Create cs/Shop.Api/Controllers/InvoicesController.cs',
    ]);
    assert.ok(!findingTexts(result).some((text) => /OrdersController\.(Get|Create|List)|CustomersController\.Create|SuppliersController/.test(text)), findingTexts(result).join('\n'));
    assert.ok(!findingTexts(result).some((text) => text.includes('missing-step VALIDATE')), 'validation only a name says is not reported in a group under heuristicMinGroup');
    const heuristic = analyzeConsistency({ flows: await fixtureFlows('cs'), options: { ...SMALL, heuristicMinGroup: 3 } });
    assert.ok(heuristic.review.some((finding) => findingText(finding) === 'review missing-step VALIDATE InvoicesController.Create cs/Shop.Api/Controllers/InvoicesController.cs'), 'with a smaller heuristicMinGroup it is listed for review, never gated');
  },

  async 'Rust fixture: crash, swallow, missing validation, missing projection and handlers that call the store themselves are found'() {
    const result = analyzeConsistency({ flows: await fixtureFlows('rs'), options: SMALL });
    assert.deepStrictEqual(result.findings.map(findingText).sort(), [
      'gate edge-handling CRASH create_invoice rs/src/handlers/invoices.rs',
      'gate edge-handling CRASH get_order rs/src/handlers/orders.rs',
      'gate edge-handling SWALLOW delete_order rs/src/handlers/orders.rs',
      'gate extra-step CRASH create_invoice rs/src/handlers/invoices.rs',
      'gate layer-skip port call in place create_invoice rs/src/handlers/invoices.rs',
      'gate layer-skip port call in place list_invoices rs/src/handlers/invoices.rs',
      'gate missing-step MAP list_invoices rs/src/handlers/invoices.rs',
      'gate missing-step VALIDATE create_invoice rs/src/handlers/invoices.rs',
    ]);
    assert.ok(!result.findings.some((finding) => /create_order|create_customer|list_orders|update_order/.test(finding.function)), 'the consistent handlers have no gated finding');
    const crash = result.findings.find((finding) => finding.rule === 'extra-step');
    assert.deepStrictEqual(crash.usual.examples.map((item) => item.by), ['create_customer', 'create_order'], 'the examples name where errors are handled');
  },

  async 'with the default thresholds and levels no fixture flow gates, and the C# swallowed error is listed for review'() {
    for (const folder of ['js', 'py', 'cs', 'rs']) {
      const result = analyzeConsistency({ flows: await fixtureFlows(folder) });
      assert.deepStrictEqual(result.findings.map(findingText), [], folder);
      assert.ok(result.groups.length > 0, `${folder} still lists its groups`);
    }
    const cs = analyzeConsistency({ flows: await fixtureFlows('cs') });
    assert.ok(cs.review.map(findingText).includes('review edge-handling SWALLOW OrdersController.Delete cs/Shop.Api/Controllers/OrdersController.cs'), cs.review.map(findingText).join('\n'));
    const py = analyzeConsistency({ flows: await fixtureFlows('py') });
    assert.deepStrictEqual([py.judgedGroups, py.eligible, py.inconsistency], [0, 0, 0], 'no group is large enough, so nothing is eligible');
  },

  async 'step-order: a flow that pages before it filters, where the others filter first'() {
    const sources = routeFiles(10, (index) => `  const result = await pool.query('SELECT id, open FROM t${index}');\n  res.json(result.rows.${index === 4 ? 'slice(0, 10).filter((row) => row.open)' : 'filter((row) => row.open).slice(0, 10)'});`);
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    assert.deepStrictEqual(result.findings.map(findingText), ['gate step-order PAGINATE>FILTER (callback to router.post) server/routes/b.js']);
    assert.ok(result.findings[0].text.includes('PAGINATE before FILTER; 9 of 10 flows of this kind that do both do FILTER first.'), result.findings[0].text.join('\n'));
    const group = result.groups.find((item) => item.judged);
    assert.deepStrictEqual(group.usual.order, [['FILTER', 'PAGINATE']]);
  },

  async 'step-order in Python: a comprehension sliced in the same expression filters before it pages'() {
    const pageFirst = 'items = [row for row in rows[:10] if row.status == "open"]';
    const oneExpression = analyzeConsistency({ flows: await sourceFlows(pyListFiles((i) => (i === 4 ? pageFirst : 'items = [row for row in rows if row.status == "open"][:10]'))) });
    assert.deepStrictEqual(oneExpression.findings.map(findingText), ['gate step-order PAGINATE>FILTER list_4 app/routers/r1.py'], 'only the handler that pages first is flagged');
    assert.deepStrictEqual(oneExpression.groups.find((item) => item.judged).usual.order, [['FILTER', 'PAGINATE']]);
    const twoStatements = analyzeConsistency({ flows: await sourceFlows(pyListFiles((i) => (i === 4 ? 'kept = [row for row in rows if row.status == "open"]\n    items = kept[:10]' : 'items = [row for row in rows if row.status == "open"][:10]'))) });
    assert.deepStrictEqual([twoStatements.findings, twoStatements.review], [[], []], 'filtering first in two statements is the same order as in one expression');
    assert.deepStrictEqual(twoStatements.groups.find((item) => item.judged).usual.order, [['FILTER', 'PAGINATE']]);
  },

  async 'flows with no entry are compared at the job that calls the shared helpers, not at the helpers'() {
    for (const shared of [false, true]) {
      const result = analyzeConsistency({ flows: await sourceFlows(jobFiles(shared)), options: { rules: PLAN_GATES } });
      const group = result.groups.find((item) => item.key.startsWith('store.read -> net.out'));
      assert.deepStrictEqual([group.size, group.functions, group.files, group.judged, group.usual.route], [9, 9, 3, true, { through: 8, flows: 9, by: 'sendOrders' }], `shared reader: ${shared}`);
      assert.deepStrictEqual(result.findings.map(findingText), ['gate layer-skip port call in place sync4 jobs/sync_b.js'], `shared reader: ${shared}`);
      assert.strictEqual(result.deviating, 1);
    }
  },

  async 'extra-step: a handler that swallows errors where the others pass them on'() {
    const sources = routeFiles(10, (index) => `  try {\n    const result = await pool.query('SELECT id FROM t${index}');\n    res.json(result.rows.map((row) => ({ id: row.id })));\n  } catch (error) {${index === 7 ? '' : '\n    next(error);'}\n  }`);
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    const texts = result.findings.map(findingText);
    assert.ok(texts.includes('gate extra-step SWALLOW (callback to router.post) server/routes/b.js'), texts.join('\n'));
    assert.ok(result.review.map(findingText).includes('review edge-handling SWALLOW (callback to router.post) server/routes/b.js'), 'edge-handling is for review by default');
    assert.strictEqual(result.deviating, 1);
    assert.strictEqual(result.inconsistency, Math.round((1 / result.eligible) * 10000) / 100);
  },

  async 'conditional-step: a caller passes false to the flag the shared save validates under'() {
    const repo = { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function saveOrder(body, check) {\n  if (check) {\n    if (body.total < 0) throw new Error('total');\n  }\n  return pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n}\n\nmodule.exports = { saveOrder };\n" };
    const sources = [...routeFiles(10, (index) => `  await repo.saveOrder(req.body, ${index === 5 ? 'false' : 'true'});\n  res.status(201).end();`), repo];
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    assert.deepStrictEqual(result.findings.map(findingText), ['gate conditional-step VALIDATE (callback to router.post) server/routes/c.js']);
    assert.ok(result.findings[0].text.some((line) => line.startsWith('saveOrder (server/repo.js) does VALIDATE only under a test of a parameter')), result.findings[0].text.join('\n'));
  },

  async 'layer-skip and missing-step: a handler that writes the store itself with no validation'() {
    const repo = { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function saveOrder(body) {\n  return pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n}\n\nmodule.exports = { saveOrder };\n" };
    const sources = [...routeFiles(9, (index) => (index === 2
      ? "  await pool.query('INSERT INTO orders (total) VALUES ($1)', [req.body.total]);\n  res.status(201).end();"
      : "  if (typeof req.body.total !== 'number') throw new Error('total');\n  await repo.saveOrder(req.body);\n  res.status(201).end();")), repo];
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    assert.deepStrictEqual(result.findings.map(findingText), ['gate missing-step VALIDATE (callback to router.post) server/routes/c.js']);
    assert.deepStrictEqual(result.review.map(findingText), ['review layer-skip port call in place (callback to router.post) server/routes/c.js', 'review same-data-different-route by its own port call on server/db.js#pool with SQL text (callback to router.post) server/routes/c.js'], 'layer-skip is for review by default, and the write it makes itself reaches the orders table by another route than the others');
    const skip = result.review.find((finding) => finding.rule === 'layer-skip');
    assert.ok(skip.text.some((line) => line.includes('8 of 9 flows of this kind reach the port through another function, usually saveOrder')), skip.text.join('\n'));
    const gated = analyzeConsistency({ flows: await sourceFlows(sources), options: { rules: { 'layer-skip': 'gate' } } });
    assert.deepStrictEqual(gated.findings.map(findingText).sort(), ['gate layer-skip port call in place (callback to router.post) server/routes/c.js', 'gate missing-step VALIDATE (callback to router.post) server/routes/c.js'], 'the config file can make layer-skip gate');
    const assumed = analyzeConsistency({ flows: await sourceFlows(sources), options: { assume: { VALIDATE: ['external'] } } });
    assert.deepStrictEqual(assumed.findings.map(findingText), [], 'assume covers a step for a source kind');
    const off = analyzeConsistency({ flows: await sourceFlows(sources), options: { rules: { 'layer-skip': 'off', 'missing-step:VALIDATE': 'review' } } });
    assert.deepStrictEqual([off.findings.length, off.review.filter((finding) => finding.rule !== 'same-data-different-route').map(findingText)], [0, ['review missing-step VALIDATE (callback to router.post) server/routes/c.js']], 'rule levels come from the options');
  },

  async 'a flow linked by name only never makes a gated finding'() {
    const repo = { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function saveOrder(body) {\n  return pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n}\n\nclass Store {\n  async keep(body) {\n    return pool.query('INSERT INTO orders (total) VALUES ($1)', [body.total]);\n  }\n}\n\nfunction make() {\n  return new Store();\n}\n\nmodule.exports = { saveOrder, make };\n" };
    const sources = [...routeFiles(9, (index) => (index === 2
      ? '  const svc = repo.make();\n  await svc.keep(req.body);\n  res.status(201).end();'
      : "  if (typeof req.body.total !== 'number') throw new Error('total');\n  await repo.saveOrder(req.body);\n  res.status(201).end();")), repo];
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    assert.deepStrictEqual([result.findings.length, result.review.map(findingText)], [0, ['review missing-step VALIDATE (callback to router.post) server/routes/c.js']], 'going through Store.keep rather than saveOrder is the same route, through a function of the codebase');
    assert.ok(result.review.every((finding) => finding.weak), 'the finding is on the flow linked by name only');
  },

  async 'split-convention: a group whose flows validate half the time is reported once and no flow is flagged'() {
    const sources = routeFiles(10, (index) => `${index % 2 ? "  if (typeof req.body.total !== 'number') throw new Error('total');\n" : ''}  await pool.query('INSERT INTO orders (total) VALUES ($1)', [req.body.total]);\n  res.status(201).end();`);
    const result = analyzeConsistency({ flows: await sourceFlows(sources) });
    assert.deepStrictEqual(result.findings, []);
    const split = result.review.filter((finding) => finding.rule === 'split-convention');
    assert.strictEqual(split.length, 1);
    assert.deepStrictEqual(split[0].splits, [{ dimension: 'VALIDATE', with: 5, without: 5 }]);
    assert.strictEqual(result.review.length, 1, 'no member is flagged');
  },

  async 'dry-check --flows lists the groups and their usual ways'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-groups-'));
    try {
      const base = path.join(FIXTURES, 'js');
      for (const file of listFiles(base, base)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.copyFileSync(path.join(base, file), path.join(dir, file));
      }
      const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      git(['init', '-q', '-b', 'fixture']);
      git(['add', '-A']);
      git(['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'fixture']);
      const text = spawnSync(process.execPath, [CLI, '--flows'], { cwd: dir, encoding: 'utf8' });
      assert.strictEqual(text.status, 0, text.stderr);
      const listing = text.stdout.slice(text.stdout.indexOf('\nGroups: '));
      assert.ok(/^\nGroups: \d+, \d+ judged\./.test(listing), listing.slice(0, 200));
      assert.ok(listing.includes('\nnet.in -> return (JavaScript/TypeScript, client side): 6 flows, 6 functions, 2 files\n   operations: NULL_GUARD 6, PARSE 6, VALIDATE 6\n   usual way: NULL_GUARD > VALIDATE > PARSE\n   done by: NULL_GUARD by request, VALIDATE by request, PARSE by request\n   port call in another function: 3 of 3, usually request\n'), listing);
      assert.ok(listing.includes('\nexternal.body -> store.write.create (JavaScript/TypeScript, server side): 4 flows, 3 functions, 3 files, not judged\n   operations: HANDLE 4, VALIDATE 3, TRANSACTION 2\n'), listing);
      assert.ok(listing.includes('   no usual way: FILTER (4 do, 4 do not), MAP (5 do, 3 do not), PAGINATE (2 do, 6 do not), PARSE (6 do, 2 do not)\n'), listing);
      const json = JSON.parse(spawnSync(process.execPath, [CLI, '--flows', '--json'], { cwd: dir, encoding: 'utf8' }).stdout);
      const group = json.groups.find((item) => item.key === 'net.in -> return');
      assert.deepStrictEqual([group.size, group.judged, group.usual.ops, group.usual.route], [6, true, ['NULL_GUARD', 'VALIDATE', 'PARSE'], { through: 3, flows: 3, by: 'request' }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
};
