const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const javascript = require('../src/languages/javascript');
const { buildFlows } = require('../src/flow/flows');
const { callOp } = require('../src/flow/taxonomy');
const { analyzeConsistency } = require('../src/consistency');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const SMALL_ARGS = ['--min-group', '3', '--usual', '0.6'];
const PLAN_RULES = { 'missing-step:MAP': 'gate', 'edge-handling:SWALLOW': 'gate' };
const DUPLICATION_KEYS = ['mode', 'branch', 'score', 'codeLines', 'duplication', 'maxDuplication', 'counts', 'groups'];

/**
 * A git repo in a temporary folder holding a copy of a fixture folder and, when given, a config file, with one commit
 * on branch "fixture".
 * @param {string} folder
 * @param {object} [config] written as .drycheckrc.json
 * @returns {string}
 */
function fixtureRepo(folder, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-phase6-'));
  fs.cpSync(path.join(FIXTURES, folder), dir, { recursive: true });
  if (config) fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify(config));
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-q', '-b', 'fixture']);
  git(['add', '-A']);
  git(['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'fixture']);
  return dir;
}

/**
 * Runs dry-check in a folder.
 * @param {string} dir
 * @param {string[]} args
 * @param {string[]} [node] options for node itself, like -r
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function run(dir, args, node = []) {
  return spawnSync(process.execPath, [...node, CLI, ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
}

/**
 * Runs dry-check with --json in a folder and reads what it prints.
 * @param {string} dir
 * @param {string[]} args
 * @returns {{status: number, json: object}}
 */
function runJson(dir, args) {
  const result = run(dir, [...args, '--json']);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  return { status: result.status, json: JSON.parse(result.stdout) };
}

/**
 * Runs a test body with a fixture repo and removes the repo afterwards.
 * @param {string} folder
 * @param {object|undefined} config
 * @param {(dir: string) => void} body
 */
function withRepo(folder, config, body) {
  const dir = fixtureRepo(folder, config);
  try {
    body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The flows of some source texts, built with the given configuration.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options]
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function sourceFlows(sources, options) {
  await prepare(sources.map((source) => source.file));
  return buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow), options);
}

/**
 * A traced flow in short form: source kind, operations, sink kind.
 * @param {object} flow
 * @returns {string}
 */
function flowText(flow) {
  return `${flow.source.kind} -> ${flow.ops.map((item) => item.op).join('>')} -> ${flow.sink.kind}`;
}

module.exports = {
  'the help lists the new options and --lifecycle is gone with no alias'() {
    const help = run(ROOT, ['--help']);
    assert.strictEqual(help.status, 0);
    for (const option of ['--only <check>', '--max-inconsistency <percent>', '--min-group <n>', '--usual <0-1>', '--max-duplication <percent>', '--flows', '--all']) assert.ok(help.stdout.includes(option), option);
    assert.ok(!help.stdout.includes('--lifecycle'), 'the help no longer names --lifecycle');
    assert.ok(help.stdout.includes('Consistency changes the exit code only when\n--max-inconsistency'), help.stdout);
    withRepo('cs', undefined, (dir) => {
      const lifecycle = run(dir, ['--lifecycle']);
      assert.deepStrictEqual([lifecycle.status, lifecycle.stderr.trim()], [2, 'dry-check: Unknown option --lifecycle']);
    });
  },

  'bad values of the new options stop the run with exit code 2'() {
    withRepo('cs', undefined, (dir) => {
      const cases = [
        [['--only', 'dryness'], '--only must be duplication or consistency'],
        [['--only'], '--only needs a value'],
        [['--min-group', '0'], 'minGroup must be a whole number, 1 or more'],
        [['--min-group', '2.5'], 'minGroup must be a whole number, 1 or more'],
        [['--min-group', 'six'], 'minGroup must be a whole number, 1 or more'],
        [['--usual', '0'], 'usualShare must be between 0 and 1'],
        [['--usual', '1.5'], 'usualShare must be between 0 and 1'],
        [['--max-inconsistency', '101'], 'maxInconsistency must be a percent from 0 to 100'],
        [['--max-inconsistency', '5%'], 'maxInconsistency must be a percent from 0 to 100'],
      ];
      for (const [args, message] of cases) {
        const result = run(dir, ['--all', ...args]);
        assert.deepStrictEqual([result.status, result.stderr.trim()], [2, `dry-check: ${message}`], args.join(' '));
      }
    });
  },

  'the config file checks the consistency object as strictly as the top-level keys'() {
    const cases = [
      [{ maxInconsistency: '3' }, '"maxInconsistency" must be a number'],
      [{ consistency: [] }, '"consistency" must be an object'],
      [{ consistency: { minGroups: 6 } }, 'unknown option "consistency.minGroups"'],
      [{ consistency: { minGroup: '6' } }, '"consistency.minGroup" must be a number'],
      [{ consistency: { usualShare: true } }, '"consistency.usualShare" must be a number'],
      [{ consistency: { crossLanguage: 'no' } }, '"consistency.crossLanguage" must be a boolean'],
      [{ consistency: { ports: 'requests' } }, '"consistency.ports" must be a list of strings'],
      [{ consistency: { ports: ['requests', 3] } }, '"consistency.ports" must be a list of strings'],
      [{ consistency: { rules: { 'missing-steps': 'gate' } } }, '"consistency.rules" has an unknown rule "missing-steps"'],
      [{ consistency: { rules: { 'missing-step:PAGE': 'gate' } } }, '"consistency.rules" has an unknown rule "missing-step:PAGE"'],
      [{ consistency: { rules: { 'missing-step': 'warn' } } }, '"consistency.rules" levels must be gate, review, off'],
      [{ consistency: { rules: [] } }, '"consistency.rules" must be an object'],
      [{ consistency: { assume: { VALIDATION: ['external'] } } }, '"consistency.assume" has an unknown operation "VALIDATION"'],
      [{ consistency: { assume: { VALIDATE: 'external' } } }, '"consistency.assume" values must be lists of strings'],
      [{ consistency: { ops: { VALIDATE: [1] } } }, '"consistency.ops" values must be lists of strings'],
      [{ consistency: { boundaries: { 'store.delete': ['Db.Drop*'] } } }, '"consistency.boundaries" has an unknown boundary "store.delete"'],
      [{ consistency: { boundaries: { entry: '@Endpoint' } } }, '"consistency.boundaries" values must be lists of strings'],
      [{ consistency: { minFiles: 0 } }, 'minFiles must be a whole number, 1 or more'],
      [{ consistency: { heuristicMinGroup: 1.5 } }, 'heuristicMinGroup must be a whole number, 1 or more'],
      [{ consistency: { orderShare: 2 } }, 'orderShare must be between 0 and 1'],
      [{ consistency: { rareShare: 1 } }, 'rareShare must be from 0 to below 1'],
      [{ consistency: { recognizers: 'react-redux' } }, '"consistency.recognizers" must be a list of strings'],
      [{ consistency: { recognizers: ['react-redux', 'vue'] } }, '"consistency.recognizers" has an unknown recognizer "vue"; known: react-redux, http-server, data-access, schemas'],
    ];
    for (const [config, message] of cases) {
      withRepo('cs', config, (dir) => {
        const result = run(dir, ['--all']);
        assert.strictEqual(result.status, 2, `${JSON.stringify(config)}: ${result.stdout}`);
        assert.ok(result.stderr.includes(message), `${JSON.stringify(config)}: ${result.stderr}`);
      });
    }
    const full = {
      maxDuplication: 50,
      maxInconsistency: 50,
      consistency: {
        minGroup: 3, minFunctions: 3, minFiles: 2, heuristicMinGroup: 10, usualShare: 0.6, orderShare: 0.9, rareShare: 0.34, crossLanguage: false,
        rules: { 'missing-step': 'gate', 'missing-step:PAGINATE': 'review', 'step-order:FILTER>PAGINATE': 'gate', 'extra-step:SQL': 'review', 'split-convention': 'off' },
        assume: { AUTHORIZE: ['external'] },
        ports: ['Npgsql.NpgsqlConnection'],
        boundaries: { 'store.read': ['MyDb.Fetch*'], 'store.write': ['MyDb.Store*'], entry: ['@Endpoint'] },
        ops: { VALIDATE: ['Guard.Against*'] },
        recognizers: ['http-server', 'data-access'],
      },
    };
    withRepo('cs', full, (dir) => {
      const result = run(dir, ['--all']);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  },

  'the whole-codebase report puts the duplication and inconsistency percents side by side and lists the findings'() {
    withRepo('cs', { consistency: { rules: PLAN_RULES } }, (dir) => {
      const result = run(dir, ['--all', ...SMALL_ARGS]);
      assert.strictEqual(result.status, 0, result.stderr);
      const lines = result.stdout.split('\n');
      const at = lines.findIndex((line) => line.startsWith('Duplication:'));
      assert.ok(/^Duplication: {3}\d+\.\d\d% of \d+ code lines$/.test(lines[at]), lines[at]);
      assert.strictEqual(lines[at + 1], 'Inconsistency: 21.43% of 14 compared data flows (100% of flows resolved)');
      assert.ok(lines.includes('The inconsistency is the share of compared data flows that differ from the usual way of their group. Lower is more consistent.'));
      assert.ok(lines.includes('3 of 14 compared data flows differ from the usual way of their group (3 findings):'), result.stdout);
      assert.ok(lines.includes('1. missing-step MAP: CustomersController.Get (Shop.Api/Controllers/CustomersController.cs:29)'), result.stdout);
      assert.ok(lines.includes('   2 of 3 flows of this kind do MAP; this one does not.'), result.stdout);
      assert.ok(lines.includes('3. edge-handling SWALLOW: OrdersController.Delete (Shop.Api/Controllers/OrdersController.cs:81)'), result.stdout);
      assert.ok(result.stdout.indexOf('group of near-duplicate functions') < result.stdout.indexOf('compared data flows differ'), 'duplication groups come before the consistency findings');
      const limited = run(dir, ['--all', ...SMALL_ARGS, '--max-inconsistency', '20', '--max-duplication', '50']);
      assert.ok(limited.stdout.includes('\nInconsistency: 21.43% of 14 compared data flows (100% of flows resolved)   limit: 20% (failed)\n'), limited.stdout);
      assert.ok(/\nDuplication: {3}\d+\.\d\d% of \d+ code lines {3}limit: 50% \(passed\)\n/.test(limited.stdout), limited.stdout);
      const none = run(dir, ['--all', '--min-group', '50']);
      assert.ok(none.stdout.includes('\nInconsistency: 0.00% of 2 compared data flows (100% of flows resolved; no group of flows is large enough to judge)\n'), none.stdout);
      assert.ok(none.stdout.includes('\nNo compared data flow differs from the usual way of its group.'), none.stdout);
    });
  },

  'JSON gains a consistency key and the duplication keys stay as they were'() {
    withRepo('cs', { consistency: { rules: PLAN_RULES } }, (dir) => {
      const both = runJson(dir, ['--all', ...SMALL_ARGS]).json;
      const { consistency } = both;
      assert.deepStrictEqual(Object.keys(consistency), ['inconsistency', 'eligible', 'deviating', 'resolvedShare', 'judgedGroups', 'maxInconsistency', 'passed', 'groups', 'findings', 'review', 'suppressed', 'tags']);
      assert.deepStrictEqual([consistency.inconsistency, consistency.eligible, consistency.deviating, consistency.resolvedShare, consistency.maxInconsistency, consistency.passed], [21.43, 14, 3, 1, null, true]);
      assert.deepStrictEqual(consistency.findings.map((finding) => `${finding.rule} ${finding.function}`), ['missing-step CustomersController.Get', 'missing-step InvoicesController.Create', 'edge-handling OrdersController.Delete']);
      const finding = consistency.findings[0];
      assert.deepStrictEqual([finding.level, finding.confidence, finding.group, finding.missing, finding.data.boundary, finding.usual.share], ['gate', 'certain', 'store.read -> response', ['MAP'], 'GET /api/customers/:p', '2/3']);
      assert.ok(Array.isArray(finding.flow.via) && finding.flow.via.length > 0);
      assert.ok(consistency.groups.some((group) => group.key === 'store.read -> response' && group.judged && group.usual.ops.includes('MAP')));
      assert.strictEqual(both.passed, true);
      const only = runJson(dir, ['--all', '--only', 'duplication']).json;
      assert.ok(!('consistency' in only), 'a duplication-only run has no consistency key');
      for (const key of DUPLICATION_KEYS) assert.deepStrictEqual(both[key], only[key], key);
      const cons = runJson(dir, ['--all', '--only', 'consistency', ...SMALL_ARGS]).json;
      assert.deepStrictEqual(Object.keys(cons), ['mode', 'branch', 'passed', 'counts', 'consistency']);
      assert.deepStrictEqual(cons.consistency, consistency);
    });
  },

  'consistency changes the exit code only when a limit is set, and --only leaves the other check out'() {
    withRepo('cs', { consistency: { rules: PLAN_RULES } }, (dir) => {
      const cases = [
        [[], 0, true, true],
        [['--max-inconsistency', '20'], 1, false, false],
        [['--max-inconsistency', '21.43'], 0, true, true],
        [['--max-inconsistency', '25'], 0, true, true],
        [['--max-duplication', '0'], 1, false, true],
        [['--max-duplication', '0', '--only', 'consistency'], 0, true, true],
        [['--max-inconsistency', '0', '--only', 'duplication'], 0, true, null],
        [['--max-inconsistency', '0', '--only', 'consistency'], 1, false, false],
      ];
      for (const [args, code, passed, consistencyPassed] of cases) {
        const { status, json } = runJson(dir, ['--all', ...SMALL_ARGS, ...args]);
        assert.deepStrictEqual([status, json.passed, json.consistency ? json.consistency.passed : null], [code, passed, consistencyPassed], args.join(' '));
      }
    });
    withRepo('cs', { maxInconsistency: 20, consistency: { minGroup: 3, usualShare: 0.6, rules: PLAN_RULES } }, (dir) => {
      assert.strictEqual(run(dir, ['--all']).status, 1, 'the limit and thresholds come from the config file');
      assert.strictEqual(run(dir, ['--all', '--max-inconsistency', '25']).status, 0, 'the command line overrides the config limit');
      const json = runJson(dir, ['--all', '--min-group', '50']).json;
      assert.deepStrictEqual([json.consistency.eligible, json.consistency.judgedGroups, json.passed], [2, 0, true], 'the command line overrides one consistency key and keeps the others; only the drifted-copy pair OrdersController.Get and SuppliersController.Get is compared');
    });
  },

  'rule levels from the config file decide what gates and what is for review'() {
    withRepo('cs', { consistency: { minGroup: 3, usualShare: 0.6, rules: { 'edge-handling': 'off', 'missing-step:MAP': 'review' } } }, (dir) => {
      const { json } = runJson(dir, ['--all', '--max-inconsistency', '0']);
      assert.deepStrictEqual(json.consistency.findings, []);
      assert.deepStrictEqual(json.consistency.review.map((finding) => `${finding.rule} ${finding.missing.join()} ${finding.function}`), ['missing-step MAP CustomersController.Get', 'missing-step MAP InvoicesController.Create', 'extra-step  InvoicesController.Create', 'field-vocabulary  Invoice']);
      assert.deepStrictEqual([json.consistency.inconsistency, json.passed], [0, true]);
    });
  },

  'a branch comparison shows the inconsistency of the branch next to the duplication and fails only over the limit'() {
    withRepo('cs', { consistency: { rules: PLAN_RULES } }, (dir) => {
      const text = run(dir, ['fixture', ...SMALL_ARGS]);
      assert.strictEqual(text.status, 0, text.stderr);
      const lines = text.stdout.split('\n');
      const at = lines.findIndex((line) => line.startsWith('Duplication    fixture: '));
      assert.ok(at > 0, text.stdout);
      assert.strictEqual(lines[at + 1], 'Inconsistency  fixture: 21.43% of 14 compared data flows   this branch: 21.43% of 14 compared data flows (100% of flows resolved)');
      assert.ok(lines.includes('Nothing this branch added or changed closely matches other code.'));
      assert.ok(lines.includes('1. missing-step MAP: CustomersController.Get (Shop.Api/Controllers/CustomersController.cs:29)'), text.stdout);
      const { status, json } = runJson(dir, ['fixture', ...SMALL_ARGS, '--max-inconsistency', '10']);
      assert.deepStrictEqual([status, json.passed, json.consistency.inconsistency, json.consistency.passed, json.scores.change], [1, false, 21.43, false, 0]);
      const only = run(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS]);
      assert.strictEqual(only.status, 0, only.stderr);
      assert.ok(!only.stdout.includes('\nScore') && only.stdout.includes('\nRead 9 files.\n'), only.stdout);
      const duplicationOnly = runJson(dir, ['fixture', '--only', 'duplication', '--max-inconsistency', '0']);
      assert.deepStrictEqual([duplicationOnly.status, 'consistency' in duplicationOnly.json], [0, false]);
    });
  },

  'a duplication-only run reads no consistency input'() {
    withRepo('cs', undefined, (dir) => {
      const hook = path.join(dir, 'hook.js');
      fs.writeFileSync(hook, `const core = require(${JSON.stringify(path.join(ROOT, 'src', 'core.js'))});\nconst original = core.fingerprint;\ncore.fingerprint = (...args) => {\n  if (args[4] && args[4].consistency) process.stderr.write('consistency input\\n');\n  return original(...args);\n};\n`);
      for (const args of [['--all', '--only', 'duplication'], ['fixture', '--only', 'duplication']]) {
        const result = run(dir, args, ['-r', hook]);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.ok(!result.stderr.includes('consistency input'), args.join(' '));
      }
      assert.ok(run(dir, ['--all'], ['-r', hook]).stderr.includes('consistency input'), 'the default run reads it');
    });
  },

  '--flows reads the consistency settings of the config file'() {
    withRepo('js', { consistency: { minGroup: 7 } }, (dir) => {
      const result = run(dir, ['--flows']);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes('\nnet.in -> return (JavaScript/TypeScript, client side): 6 flows, 6 functions, 2 files, not judged\n'), result.stdout.slice(result.stdout.indexOf('\nGroups: ')));
    });
  },

  'a key set to undefined keeps its default threshold'() {
    const flows = { traced: [], functions: [] };
    assert.deepStrictEqual(analyzeConsistency({ flows, options: { minGroup: undefined, usualShare: undefined } }), analyzeConsistency({ flows }));
  },

  async 'configured operations count as certain steps'() {
    const call = { name: 'AgainstNull', receiver: 'Guard', path: ['Guard', 'AgainstNull'], pos: 4 };
    assert.deepStrictEqual(callOp(call, javascript.vocab), { op: 'NULL_GUARD', confidence: 'heuristic', pos: 4 }, 'without config the name says a null guard, as a heuristic');
    assert.deepStrictEqual(callOp(call, javascript.vocab, { VALIDATE: ['Guard.Against*'] }), { op: 'VALIDATE', confidence: 'certain', pos: 4 });
    assert.deepStrictEqual(callOp({ name: 'check', receiver: 'v', path: ['v', 'check'], pos: 1 }, javascript.vocab, { AUTHORIZE: ['v.check'] }).op, 'AUTHORIZE', 'config wins over the name');
    const sources = [{ file: 'server/routes.js', text: "const express = require('express');\nconst { pool } = require('./db');\n\nconst router = express.Router();\n\nrouter.post('/orders', async (req, res) => {\n  const order = req.body;\n  Guard.AgainstMissing(order);\n  await pool.query('INSERT INTO orders (total) VALUES ($1)', [order.total]);\n  res.status(201).end();\n});\n\nmodule.exports = router;\n" }];
    assert.deepStrictEqual((await sourceFlows(sources)).traced.map(flowText), ['external.body ->  -> store.write.create']);
    assert.deepStrictEqual((await sourceFlows(sources, { ops: { VALIDATE: ['Guard.Against*'] } })).traced.map(flowText), ['external.body -> VALIDATE -> store.write.create']);
  },

  async 'configured store boundaries, ports and entries end and start flows'() {
    const store = [
      { file: 'server/repo.js', text: "const rows = [];\n\nfunction persist(table, body) {\n  rows.push({ table, body });\n  return rows.length;\n}\n\nmodule.exports = { persist };\n" },
      { file: 'server/routes.js', text: "const express = require('express');\nconst repo = require('./repo');\n\nconst router = express.Router();\n\nrouter.post('/orders', (req, res) => {\n  repo.persist('orders', req.body);\n  res.status(201).end();\n});\n\nmodule.exports = router;\n" },
    ];
    assert.deepStrictEqual((await sourceFlows(store)).traced.map(flowText), ['external.body ->  -> call']);
    const bounded = await sourceFlows(store, { boundaries: { 'store.write': ['repo.persist'] } });
    assert.deepStrictEqual(bounded.traced.map(flowText), ['external.body ->  -> store.write'], 'a call into the codebase the config names as a store write ends the flow there');
    assert.deepStrictEqual(bounded.portCalls.map((call) => [call.name, call.class, call.direction, call.by, call.certain]), [['persist', 'store', 'write', 'config', true]]);
    const kv = [{ file: 'lib/load.js', text: "const kv = require('acme-kv');\n\nfunction load(id) {\n  const value = kv.fetchValue(id);\n  return value;\n}\n\nmodule.exports = { load };\n" }];
    assert.deepStrictEqual([...(await sourceFlows(kv)).ports.keys()], []);
    assert.deepStrictEqual([...(await sourceFlows(kv, { ports: ['acme-kv'] })).ports.values()].map((port) => [port.id, port.class, port.certain]), [['acme-kv', 'custom', true]]);
    const py = [{ file: 'app/orders.py', text: 'from app.web import endpoint\n\n\n@endpoint\ndef create_order(body: dict, db):\n    db.execute("INSERT INTO orders (total) VALUES (%s)", body["total"])\n\n\ndef handle_refund(body: dict, db):\n    db.execute("INSERT INTO refunds (total) VALUES (%s)", body["total"])\n' }];
    const plain = await sourceFlows(py);
    assert.deepStrictEqual([plain.functions.map((fn) => fn.entry), plain.traced.length], [[null, null], 0]);
    const entries = await sourceFlows(py, { boundaries: { entry: ['@endpoint', 'handle_*'] } });
    assert.deepStrictEqual(entries.functions.map((fn) => fn.entry), [{ verb: null, path: '@endpoint' }, { verb: null, path: 'handle_refund' }]);
    assert.deepStrictEqual(entries.traced.map(flowText), ['external.query ->  -> store.write.create', 'external.query ->  -> store.write.create']);
  },

  async 'a configured port written with its namespace, crate or module path matches in C#, Rust and Python'() {
    const csUsing = [{ file: 'App/KvReader.cs', text: 'using Npgsql;\nnamespace App;\npublic class KvReader\n{\n    private readonly NpgsqlConnection _conn;\n    public KvReader(NpgsqlConnection conn) { _conn = conn; }\n    public string Load(string id)\n    {\n        var v = _conn.Fetch(id);\n        return v;\n    }\n}\n' }];
    const csQualified = [{ file: 'App/KvReader.cs', text: 'namespace App;\npublic class KvReader\n{\n    private readonly Acme.Kv.KvClient _kv;\n    public KvReader(Acme.Kv.KvClient kv) { _kv = kv; }\n    public string Load(string id)\n    {\n        var v = _kv.Fetch(id);\n        return v;\n    }\n}\n' }];
    const csOther = [{ file: 'App/KvReader.cs', text: 'using Npgsql;\nusing Microsoft.Extensions.Logging;\nnamespace App;\npublic class KvReader\n{\n    private readonly ILogger _log;\n    public string Load(string id)\n    {\n        var v = _log.Fetch(id);\n        return v;\n    }\n}\n' }];
    const rsUse = [{ file: 'src/load.rs', text: 'use acme::KvClient;\n\npub fn load(kv: &KvClient, id: i64) -> String {\n    let v = kv.fetch_thing(id);\n    v\n}\n' }];
    const rsQualified = [{ file: 'src/load.rs', text: 'pub fn load(kv: &acme::KvClient, id: i64) -> String {\n    let v = kv.fetch_thing(id);\n    v\n}\n' }];
    const rsPool = [{ file: 'src/load.rs', text: 'use sqlx::PgPool;\n\npub async fn load(pool: &PgPool, id: i64) -> String {\n    let v = pool.fetch_thing(id).await;\n    v\n}\n' }];
    const pyFrom = [{ file: 'app/load.py', text: 'from acme import kv\n\n\ndef load(id):\n    v = kv.fetch(id)\n    return v\n' }];
    const pyModule = [{ file: 'app/load.py', text: 'import psycopg\n\nconn = psycopg.connect("dbname=x")\n\n\ndef load(id):\n    v = conn.fetch_one(id)\n    return v\n' }];
    const pyImported = [{ file: 'app/db.py', text: 'import psycopg\n\nconn = psycopg.connect("dbname=x")\n' }, { file: 'app/load.py', text: 'from app.db import conn\n\n\ndef load(id):\n    v = conn.fetch_one(id)\n    return v\n' }];
    const pyLocal = [{ file: 'app/load.py', text: 'import psycopg\n\n\ndef load(id):\n    conn = psycopg.connect("dbname=x")\n    v = conn.fetch_one(id)\n    return v\n' }];
    const pyTyped = [{ file: 'app/load.py', text: 'import psycopg\n\n\ndef load(conn: psycopg.Connection, id):\n    v = conn.fetch_one(id)\n    return v\n' }];
    const jsTyped = [{ file: 'src/load.js', text: "import { Pool } from 'pg';\n\nconst pool = new Pool();\n\nexport function load(id) {\n  const v = pool.fetchOne(id);\n  return v;\n}\n" }];
    const cases = [
      ['C# type through a using directive', csUsing, ['Npgsql.NpgsqlConnection'], 'NpgsqlConnection', 9],
      ['C# type written in full', csQualified, ['Acme.Kv.KvClient'], 'KvClient', 8],
      ['C# namespace of a type written in full', csQualified, ['Acme.Kv'], 'KvClient', 8],
      ['Rust type through use', rsUse, ['acme::KvClient'], 'KvClient', 4],
      ['Rust crate of a type through use', rsUse, ['acme'], 'KvClient', 4],
      ['Rust type written with its path', rsQualified, ['acme::KvClient'], 'KvClient', 2],
      ['Rust sqlx pool through use', rsPool, ['sqlx::PgPool'], 'PgPool', 4],
      ['Python module imported from a package', pyFrom, ['acme.kv'], 'acme#kv', 5],
      ['Python top-level connection', pyModule, ['psycopg'], 'app/load.py#conn', 7],
      ['Python connection imported from another file', pyImported, ['psycopg'], 'app/db.py#conn', 5],
      ['Python connection made in the function', pyLocal, ['psycopg'], 'app/load.py::load#conn', 6],
      ['Python parameter typed with its module', pyTyped, ['psycopg'], 'Connection', 5],
      ['JavaScript top-level object of an imported type', jsTyped, ['pg.Pool'], 'src/load.js#pool', 6],
    ];
    for (const [label, sources, ports, id, line] of cases) {
      const plain = await sourceFlows(sources);
      assert.ok([...plain.ports.values()].every((port) => port.class !== 'custom'), `${label}: no custom port without config`);
      const configured = await sourceFlows(sources, { ports });
      assert.strictEqual((configured.ports.get(id) || {}).class, 'custom', `${label}: ${JSON.stringify([...configured.ports.keys()])}`);
      assert.deepStrictEqual(configured.traced.map((flow) => [flowText(flow), flow.source.port, flow.source.line]), [['custom.read ->  -> return', id, line]], label);
    }
    assert.deepStrictEqual([...(await sourceFlows(csOther, { ports: ['Npgsql.NpgsqlConnection'] })).ports.keys()], [], 'another type in a file with the using is not the configured type');
    assert.deepStrictEqual([...(await sourceFlows(csUsing, { ports: ['Npgsql'] })).ports.keys()], [], 'a namespace alone does not say a type reached through a using is declared in it');
  },
};
