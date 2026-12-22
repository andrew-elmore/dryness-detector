const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { diffFindings } = require('../src/consistency');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const SCRATCH = process.env.DRY_CHECK_SCRATCH || os.tmpdir();
const SMALL_ARGS = ['--min-group', '3', '--usual', '0.6'];
const PLAN_GATES = { 'layer-skip': 'gate', 'edge-handling:CRASH': 'gate', 'edge-handling:SWALLOW': 'gate', 'missing-step:VALIDATE': 'gate', 'missing-step:MAP': 'gate', 'missing-step:HANDLE': 'gate', 'missing-step:PROPAGATE': 'gate', 'missing-step:CONVERT': 'gate', 'extra-step': 'gate' };
const CONTROLLERS = 'Shop.Api/Controllers';

/**
 * A C# controller with one action that reads a record by id and returns it, mapped to its DTO or as it is.
 * @param {string} name the controller class without the Controller suffix
 * @param {string} route
 * @param {boolean} mapped whether the action returns ToDto(record)
 * @param {string} [inside] a line put inside the action before its return
 * @returns {string}
 */
function lookupController(name, route, mapped, inside = '') {
  return `using System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\nusing Microsoft.EntityFrameworkCore;\nusing Shop.Api.Data;\nusing Shop.Api.Models;\n\nnamespace Shop.Api.Controllers;\n\n[ApiController]\n[Route("${route}")]\npublic class ${name}Controller : ControllerBase\n{\n    private readonly ShopDbContext _db;\n\n    public ${name}Controller(ShopDbContext db)\n    {\n        _db = db;\n    }\n\n    private static SupplierDto ToDto(Supplier supplier) => new SupplierDto(supplier.Id, supplier.Name, supplier.Email);\n\n    [HttpGet("{id}")]\n    public async Task<ActionResult<SupplierDto>> Get(int id)\n    {\n        var supplier = await _db.Suppliers.FirstOrDefaultAsync(item => item.Id == id);\n        if (supplier == null)\n        {\n            return NotFound(new { error = "supplier not found" });\n        }\n${inside}        return Ok(${mapped ? 'ToDto(supplier)' : 'supplier'});\n    }\n}\n`;
}

/**
 * Runs git in a folder.
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  execFileSync('git', ['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
}

/**
 * A git repo in a scratch folder holding a fixture committed on branch "fixture", with a config file that gates the
 * rules the tests compare, then branch "feature" checked out with the given files written over it, committed when
 * asked.
 * @param {{[file: string]: string|((text: string) => string)}} changes repo-relative path to new text, or to a
 *   function that makes the new text from the old
 * @param {boolean} commit whether to commit the changes on feature
 * @param {string} fixture the fixture folder
 * @returns {string}
 */
function branchRepo(changes, commit, fixture) {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'dry-check-phase8-'));
  fs.cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: { rules: PLAN_GATES } }));
  git(dir, ['init', '-q', '-b', 'fixture']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'fixture']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  for (const [file, text] of Object.entries(changes)) {
    const full = path.join(dir, file);
    fs.writeFileSync(full, typeof text === 'function' ? text(fs.readFileSync(full, 'utf8')) : text);
  }
  if (commit) {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'feature']);
  }
  return dir;
}

/**
 * Runs a test body with a branch repo and removes the repo afterwards.
 * @param {{[file: string]: string|((text: string) => string)}} changes
 * @param {boolean} commit
 * @param {(dir: string) => void} body
 * @param {string} [fixture] the fixture folder, C# by default
 */
function withBranch(changes, commit, body, fixture = 'cs') {
  const dir = branchRepo(changes, commit, fixture);
  try {
    body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
 * Findings in short form: rule, what differs, function, and new or shifted when marked.
 * @param {object[]} list
 * @returns {string[]}
 */
function short(list) {
  return list.map((finding) => `${finding.rule} ${[...finding.missing, ...finding.extra].join()} ${finding.function}${finding.new ? ' new' : ''}${finding.shifted ? ' shifted' : ''}`);
}

/**
 * The C# CustomersController with one line added at the top of the file and one comment line inside Get, so its
 * lines move and Get is changed while it does the same to its data.
 * @returns {string}
 */
function movedCustomers() {
  const text = fs.readFileSync(path.join(FIXTURES, 'cs', CONTROLLERS, 'CustomersController.cs'), 'utf8');
  return `using System.Linq;\n${text.replace('        if (customer == null)', '        // looked up by id\n        if (customer == null)')}`;
}

/**
 * The JS fixture's customer routes with an Express handler written in front of the handler of a route, so every
 * handler from there on comes one place later among the file's same-named callbacks.
 * @param {string} route the route of the handler to write the new one in front of
 * @param {string} handler the new registration
 * @returns {(text: string) => string}
 */
function handlerBefore(route, handler) {
  return (text) => text.replace(`router.get('${route}', async`, `${handler}\n\nrouter.get('${route}', async`);
}

/**
 * The missing-step MAP findings of a run on the JS fixture's customer routes, in short form with their keys.
 * @param {object[]} list
 * @returns {string[]}
 */
function customerMaps(list) {
  return list.filter((finding) => finding.rule === 'missing-step' && finding.missing.includes('MAP') && finding.file === 'server/routes/customers.js').map((finding) => `${finding.key}${finding.new ? ' new' : ''}`).sort();
}

module.exports = {
  'a branch with no change has the same findings on both sides, none new, none fixed and no shift'() {
    withBranch({}, false, (dir) => {
      const { status, json } = runJson(dir, ['fixture', ...SMALL_ARGS, '--max-inconsistency', '25']);
      const { consistency } = json;
      assert.deepStrictEqual(Object.keys(consistency), ['inconsistency', 'eligible', 'deviating', 'resolvedShare', 'judgedGroups', 'maxInconsistency', 'passed', 'groups', 'findings', 'review', 'suppressed', 'tags', 'base', 'added', 'fixed', 'shifts']);
      assert.deepStrictEqual(consistency.base, { inconsistency: 21.43, eligible: 14, deviating: 3, resolvedShare: 1, judgedGroups: consistency.judgedGroups });
      assert.deepStrictEqual([status, consistency.inconsistency, consistency.added, consistency.fixed, consistency.shifts, consistency.passed], [0, 21.43, 0, [], [], true]);
      assert.deepStrictEqual(short(consistency.findings), ['missing-step MAP CustomersController.Get', 'missing-step MAP InvoicesController.Create', 'extra-step SQL InvoicesController.Create', 'edge-handling SWALLOW OrdersController.Delete']);
      assert.ok(consistency.findings.every((finding) => finding.new === false && !/:\d/.test(finding.key)), 'keys hold no line numbers');
      assert.strictEqual(consistency.findings[0].key, 'missing-step | C# | store.read -> response | store:customers | Shop.Api/Controllers/CustomersController.cs::GET /api/customers/:p | MAP');
      const text = run(dir, ['fixture', ...SMALL_ARGS]);
      assert.ok(text.stdout.includes('\nInconsistency  fixture: 21.43% of 14 compared data flows   this branch: 21.43% of 14 compared data flows (100% of flows resolved)\n'), text.stdout);
      assert.ok(text.stdout.includes('\nNo finding that counts is new in code this branch added or changed.'), text.stdout);
    });
  },

  'a finding whose lines move in a changed function keeps its key and is neither new nor fixed'() {
    withBranch({ [`${CONTROLLERS}/CustomersController.cs`]: movedCustomers() }, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', ...SMALL_ARGS, '--max-inconsistency', '25']);
      const { consistency } = json;
      const moved = consistency.findings.find((finding) => finding.function === 'CustomersController.Get');
      assert.strictEqual(moved.line, 30, 'the finding moved one line down');
      assert.deepStrictEqual([status, moved.new, consistency.added, consistency.fixed, consistency.shifts], [0, false, 0, [], []]);
    });
  },

  'a new deviation in code the branch adds is new and fails the branch only when a limit is set'() {
    const changes = {
      [`${CONTROLLERS}/SupplierLookupController.cs`]: lookupController('SupplierLookup', 'api/supplier-lookup', true),
      [`${CONTROLLERS}/SupplierCardController.cs`]: lookupController('SupplierCard', 'api/supplier-cards', true),
      [`${CONTROLLERS}/SupplierRawController.cs`]: lookupController('SupplierRaw', 'api/supplier-raw', false),
    };
    for (const commit of [true, false]) {
      withBranch(changes, commit, (dir) => {
        const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS]);
        const { consistency } = json;
        assert.deepStrictEqual(short(consistency.findings).filter((line) => line.includes('MAP')).sort(), ['missing-step MAP CustomersController.Get', 'missing-step MAP InvoicesController.Create', 'missing-step MAP SupplierRawController.Get new'], commit ? 'committed' : 'untracked');
        assert.deepStrictEqual([status, consistency.added, short(consistency.fixed), consistency.shifts, consistency.passed, json.passed], [0, 1, ['edge-handling MAP InvoicesController.Create'], [], true, true], 'no limit: reported, the exit code is not changed; the unprojected invoice read of the base is no longer below the share once a second raw lookup reads unprojected');
        const limited = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
        assert.deepStrictEqual([limited.status, limited.json.consistency.passed, limited.json.passed], [1, false, false], 'with a limit a new gated finding in touched code fails, even under the limit');
        const text = run(dir, ['fixture', ...SMALL_ARGS, '--only', 'consistency']);
        assert.ok(text.stdout.includes(`missing-step MAP: SupplierRawController.Get (${CONTROLLERS}/SupplierRawController.cs:25)  (new on this branch)`), text.stdout);
        assert.ok(text.stdout.includes('\n1 finding that counts is new in code this branch added or changed.'), text.stdout);
      });
    }
  },

  'a branch that changes the usual way lists the shift and the base findings it fixes, and never fails for them'() {
    const changes = { [`${CONTROLLERS}/SuppliersController.cs`]: fs.readFileSync(path.join(FIXTURES, 'cs', CONTROLLERS, 'SuppliersController.cs'), 'utf8').replace('Ok(ToDto(supplier))', 'Ok(supplier)') };
    withBranch(changes, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
      const { consistency } = json;
      assert.deepStrictEqual(short(consistency.fixed), ['missing-step MAP CustomersController.Get', 'edge-handling MAP InvoicesController.Create']);
      assert.strictEqual(consistency.shifts.length, 1, JSON.stringify(consistency.shifts));
      const [shift] = consistency.shifts;
      assert.deepStrictEqual([shift.rule, shift.level, shift.group, shift.language, shift.base.ops.includes('MAP'), shift.branch.ops.includes('MAP')], ['split-convention', 'review', 'store.read -> response', 'C#', true, false]);
      assert.deepStrictEqual([status, consistency.added], [0, 0]);
      const text = run(dir, ['fixture', ...SMALL_ARGS, '--only', 'consistency']).stdout;
      assert.ok(text.includes('\n2 findings of the base are gone on this branch:\n1. missing-step MAP: CustomersController.Get (Shop.Api/Controllers/CustomersController.cs:29)\n2. edge-handling MAP: InvoicesController.Create (Shop.Api/Controllers/InvoicesController.cs:40)\n'), text);
      assert.ok(text.includes('\n1. usual way shifted: store.read -> response\n'), text);
    });
  },

  'a flow the branch does not change that differs only because the usual way shifted is listed with the shift, not as new'() {
    const changes = {
      [`${CONTROLLERS}/CustomersController.cs`]: movedCustomers(),
      [`${CONTROLLERS}/SupplierLookupController.cs`]: lookupController('SupplierLookup', 'api/supplier-lookup', true),
    };
    withBranch(changes, true, (dir) => {
      const args = ['fixture', '--only', 'consistency', '--min-group', '3', '--usual', '0.7', '--max-inconsistency', '100'];
      const { status, json } = runJson(dir, args);
      const { consistency } = json;
      const customers = consistency.findings.find((finding) => finding.function === 'CustomersController.Get');
      assert.ok(customers, JSON.stringify(short(consistency.findings)));
      assert.deepStrictEqual([customers.new, customers.shifted], [false, true]);
      const shift = consistency.shifts.find((item) => item.group === 'store.read -> response');
      assert.deepStrictEqual([shift.base.ops.includes('MAP'), shift.branch.ops.includes('MAP'), shift.findings.map((item) => item.function)], [false, true, ['CustomersController.Get']]);
      assert.deepStrictEqual([status, consistency.added, consistency.passed], [0, 0, true], 'a shift never fails alone');
      const text = run(dir, args.slice(0, -2)).stdout;
      assert.ok(text.includes('missing-step MAP: CustomersController.Get (Shop.Api/Controllers/CustomersController.cs:30)  (from a usual-way shift)'), text);
      assert.ok(text.includes('missing-step at CustomersController.Get (Shop.Api/Controllers/CustomersController.cs:30) comes only from this shift; that flow is handled as before.'), text);
    });
  },

  'branch mode reads the consistency input of both sides from the one parse each side already has'() {
    withBranch({ [`${CONTROLLERS}/CustomersController.cs`]: movedCustomers() }, true, (dir) => {
      const hook = path.join(dir, '..', `${path.basename(dir)}-hook.js`);
      fs.writeFileSync(hook, `const core = require(${JSON.stringify(path.join(ROOT, 'src', 'core.js'))});\nconst original = core.fingerprint;\ncore.fingerprint = (...args) => {\n  process.stderr.write(args[4] && args[4].consistency ? 'with\\n' : 'without\\n');\n  return original(...args);\n};\n`);
      try {
        const both = run(dir, ['fixture'], ['-r', hook]);
        const lines = both.stderr.trim().split('\n');
        assert.deepStrictEqual([lines.length, lines.every((line) => line === 'with')], [18, true], 'nine files on each side, each parsed once, with the consistency input');
        const duplication = run(dir, ['fixture', '--only', 'duplication'], ['-r', hook]);
        assert.ok(duplication.stderr.trim().split('\n').every((line) => line === 'without'), 'a duplication-only run reads no consistency input on either side');
      } finally {
        fs.rmSync(hook, { force: true });
      }
    });
  },

  'suppressed findings are never new, and a base finding now suppressed is not fixed'() {
    const finding = (key, extra = {}) => ({ key, flowKey: key, rule: 'missing-step', group: 'g', language: 'C#', function: 'f', file: 'a.cs', line: 1, flow: { ops: [], via: [{ key: 'a.cs::f' }] }, ...extra });
    const base = { findings: [finding('kept'), finding('gone'), finding('hidden')], review: [], suppressed: [], groups: [], compared: [] };
    const branch = { findings: [finding('kept'), finding('added')], review: [finding('noted')], suppressed: [finding('hidden', { suppressed: { reason: 'x' } })], groups: [], compared: [] };
    const diff = diffFindings(base, branch, () => true);
    assert.deepStrictEqual(diff.findings.map((item) => `${item.key} ${item.new}`), ['kept false', 'added true']);
    assert.deepStrictEqual(diff.review.map((item) => `${item.key} ${item.new}`), ['noted true']);
    assert.deepStrictEqual(diff.fixed.map((item) => item.key), ['gone']);
    assert.deepStrictEqual(diffFindings(base, branch, () => false).findings.map((item) => item.new), [false, false], 'untouched code is never new');
  },

  'a new deviating Express handler written above an older one of the same name is new, and the older one keeps its key'() {
    const card = "router.get('/customers/:id/card', async (req, res, next) => {\n  try {\n    const row = await customers.findCustomer(Number(req.params.id));\n    if (!row) {\n      res.status(404).json({ message: 'customer not found' });\n      return;\n    }\n    res.json(row);\n  } catch (error) {\n    next(error);\n  }\n});";
    withBranch({ 'server/routes/customers.js': handlerBefore('/customers/:id', card) }, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
      const { consistency } = json;
      const key = (route) => `missing-step | JavaScript/TypeScript | store.read -> response | store:customers | server/routes/customers.js::GET ${route} | MAP`;
      assert.deepStrictEqual(customerMaps(consistency.findings), [`${key('/api/customers/:p')}`, `${key('/api/customers/:p/card')} new`]);
      assert.deepStrictEqual(customerMaps(consistency.fixed), []);
      assert.deepStrictEqual([status, consistency.added, consistency.passed], [1, 1, false], 'the new gated finding fails the branch that has a limit');
    }, 'js');
  },

  'a handler added at the top of a file leaves the keys of the handlers after it, so nothing is fixed or new'() {
    const count = "router.get('/customers/count', async (req, res, next) => {\n  try {\n    const rows = await customers.listCustomers({ limit: 1000, offset: 0 });\n    res.json({ count: rows.length });\n  } catch (error) {\n    next(error);\n  }\n});";
    withBranch({ 'server/routes/customers.js': handlerBefore('/customers', count) }, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
      const { consistency } = json;
      assert.deepStrictEqual(customerMaps(consistency.findings), ['missing-step | JavaScript/TypeScript | store.read -> response | store:customers | server/routes/customers.js::GET /api/customers/:p | MAP']);
      assert.deepStrictEqual(customerMaps(consistency.fixed), []);
      assert.deepStrictEqual([status, consistency.added], [0, 0]);
    }, 'js');
  },

  'an effect added above another in one component leaves the findings of the older effect as they were'() {
    const effect = "  useEffect(() => {\n    document.title = 'Orders';\n  }, []);\n  useEffect(() => {";
    withBranch({ 'client/src/pages/OrderHistory.jsx': (text) => text.replace('  useEffect(() => {', effect) }, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
      const { consistency } = json;
      const effects = [...consistency.findings, ...consistency.review].filter((finding) => finding.file === 'client/src/pages/OrderHistory.jsx');
      assert.deepStrictEqual(effects.map((finding) => `${finding.rule} ${finding.new}`), ['missing-step false', 'layer-skip false', 'edge-handling false', 'same-data-different-route false']);
      assert.ok(effects.every((finding) => finding.key.includes('client/src/pages/OrderHistory.jsx::OrderHistory > (callback to useEffect) |')), JSON.stringify(effects.map((finding) => finding.key)));
      assert.deepStrictEqual([status, consistency.added, consistency.fixed, consistency.shifts], [0, 0, [], []]);
    }, 'js');
  },

  'a new deviating C# overload written above an older action of the same name is new, and the older one keeps its key'() {
    const overload = '    [HttpGet("by-email/{email}")]\n    public async Task<ActionResult<Customer>> Get(string email)\n    {\n        var customer = await _db.Customers.FirstOrDefaultAsync(item => item.Email == email);\n        if (customer == null)\n        {\n            return NotFound(new { message = "customer not found" });\n        }\n        return Ok(customer);\n    }\n\n    [HttpGet("{id}")]';
    const changes = {
      [`${CONTROLLERS}/CustomersController.cs`]: (text) => text.replace('    [HttpGet("{id}")]', overload),
      [`${CONTROLLERS}/SupplierLookupController.cs`]: lookupController('SupplierLookup', 'api/supplier-lookup', true),
      [`${CONTROLLERS}/SupplierCardController.cs`]: lookupController('SupplierCard', 'api/supplier-cards', true),
    };
    withBranch(changes, true, (dir) => {
      const { status, json } = runJson(dir, ['fixture', '--only', 'consistency', ...SMALL_ARGS, '--max-inconsistency', '100']);
      const { consistency } = json;
      const gets = consistency.findings.filter((finding) => finding.function === 'CustomersController.Get').map((finding) => `${finding.key.split(' | ')[4]}${finding.new ? ' new' : ''}`);
      assert.deepStrictEqual(gets.sort(), [`${CONTROLLERS}/CustomersController.cs::GET /api/customers/:p`, `${CONTROLLERS}/CustomersController.cs::GET /api/customers/by-email/:p new`]);
      assert.deepStrictEqual([status, consistency.added, short(consistency.fixed), consistency.shifts], [1, 1, ['edge-handling MAP InvoicesController.Create'], []]);
    });
  },

  async 'a function id holds no count: an entry by its route, an overload by its parameter types, and same-named callbacks share one'() {
    const sources = [
      { file: 'Api/Mapper.cs', text: 'namespace Api;\n\npublic class Mapper\n{\n    public object Map(Customer customer)\n    {\n        return new { customer.Id };\n    }\n\n    public object Map(Order order, int depth)\n    {\n        return new { order.Id, depth };\n    }\n\n    public object Single(Order order)\n    {\n        return new { order.Id };\n    }\n}\n' },
      { file: 'web/Page.jsx', text: "import React, { useEffect } from 'react';\n\nexport default function Page() {\n  useEffect(() => {\n    document.title = 'a';\n  }, []);\n  useEffect(() => {\n    document.title = 'b';\n  }, []);\n  return null;\n}\n" },
      { file: 'server/app.js', text: "const express = require('express');\n\nconst app = express();\n\napp.get('/a/:id', (req, res) => {\n  res.json(req.params.id);\n});\n\napp.post('/a', (req, res) => {\n  res.json(req.body);\n});\n" },
    ];
    await prepare(sources.map((source) => source.file));
    const flows = buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow));
    const ids = flows.functions.map((fn) => `${fn.key} => ${fn.id}`);
    assert.deepStrictEqual(ids.filter((line) => /Map|Single|useEffect|app\./.test(line)), [
      'Api/Mapper.cs::Mapper.Map => Api/Mapper.cs::Mapper.Map(Customer)',
      'Api/Mapper.cs::Mapper.Map#2 => Api/Mapper.cs::Mapper.Map(Order, int)',
      'Api/Mapper.cs::Mapper.Single => Api/Mapper.cs::Mapper.Single',
      'web/Page.jsx::Page > (callback to useEffect) => web/Page.jsx::Page > (callback to useEffect)',
      'web/Page.jsx::Page > (callback to useEffect)#2 => web/Page.jsx::Page > (callback to useEffect)',
      'server/app.js::(callback to app.get) => server/app.js::GET /a/:p',
      'server/app.js::(callback to app.post) => server/app.js::POST /a',
    ]);
  },

  'findings that share a key are compared as counts, and untouched ones are matched to the base first'() {
    const finding = (key, hop) => ({ key, flowKey: key, rule: 'missing-step', group: 'g', language: 'C#', function: hop, file: 'a.cs', line: 1, flow: { ops: [], via: [{ key: hop }] } });
    const touched = (hop) => hop.key === 'new';
    const base = { findings: [finding('k', 'old')], review: [], suppressed: [], groups: [], compared: [] };
    const branch = { findings: [finding('k', 'new'), finding('k', 'old')], review: [], suppressed: [], groups: [], compared: [] };
    assert.deepStrictEqual(diffFindings(base, branch, touched).findings.map((item) => `${item.function} ${item.new}`), ['new true', 'old false'], 'one more finding than the base, in touched code, is new');
    const two = { ...base, findings: [finding('k', 'old'), finding('k', 'gone')] };
    const diff = diffFindings(two, { ...branch, findings: [finding('k', 'old')] }, touched);
    assert.deepStrictEqual([diff.findings.map((item) => item.new), diff.fixed.length], [[false], 1], 'one fewer finding than the base is one fixed');
  },
};
