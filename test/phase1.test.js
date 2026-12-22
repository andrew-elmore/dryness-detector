const assert = require('assert');
const fs = require('fs');
const path = require('path');
const treesitter = require('../src/languages/treesitter');
const javascript = require('../src/languages/javascript');
const python = require('../src/languages/python');
const csharp = require('../src/languages/csharp');
const rust = require('../src/languages/rust');
const { fingerprint, TRANSACTION_CALL } = require('../src/core');

const FIXTURES = path.join(__dirname, 'fixtures');
const DETAILS = { details: true };

/**
 * Parses source text with a language, loading the tree-sitter grammars first.
 * @param {object} lang
 * @param {string} file
 * @param {string} text
 * @returns {Promise<object>} the root node
 */
async function parsed(lang, file, text) {
  await treesitter.load([python, csharp, rust]);
  return lang.parse(file, text);
}

/**
 * Parses a fixture file.
 * @param {object} lang
 * @param {string} file path under test/fixtures
 * @returns {Promise<object>} the root node
 */
function fixture(lang, file) {
  return parsed(lang, file, fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
}

/**
 * The text of a node in either kind of tree.
 * @param {object} lang
 * @param {object} node
 * @returns {string}
 */
function textOf(lang, node) {
  return lang === javascript ? node.getText() : node.text;
}

/**
 * Every node under root that passes a test, outermost first.
 * @param {object} lang
 * @param {object} root
 * @param {(node: object) => boolean} test
 * @returns {object[]}
 */
function nodesWhere(lang, root, test) {
  const found = [];
  const visit = (node) => {
    if (test(node)) found.push(node);
    lang.tree(node).forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * The functions with a qualified name, in source order; fails when there are none.
 * @param {object} lang
 * @param {object} root
 * @param {string} name
 * @returns {object[]}
 */
function functionsNamed(lang, root, name) {
  const found = nodesWhere(lang, root, (node) => lang.callable(node) && lang.qualifiedName(node) === name);
  assert.ok(found.length, `no function ${name}`);
  return found;
}

/**
 * The definitions of a variable.
 * @param {Map<string, object[]>} events
 * @param {string} name
 * @returns {object[]}
 */
function defsOf(events, name) {
  return (events.get(name) || []).filter((event) => event.kind === 'def');
}

/**
 * The uses of a variable.
 * @param {Map<string, object[]>} events
 * @param {string} name
 * @returns {object[]}
 */
function usesOf(events, name) {
  return (events.get(name) || []).filter((event) => event.kind === 'use');
}

/**
 * Whether a use lies inside a definition's value span.
 * @param {object} def
 * @param {object} use
 * @returns {boolean}
 */
function inSpan(def, use) {
  return Boolean(def.span) && def.span[0] <= use.pos && use.pos < def.span[1];
}

/**
 * The call descriptor of the one use of a variable as the given argument of the named call.
 * @param {Map<string, object[]>} events
 * @param {string} variable
 * @param {string} callName
 * @returns {object}
 */
function callUse(events, variable, callName) {
  const found = usesOf(events, variable).filter((use) => use.call && use.call.name === callName);
  assert.strictEqual(found.length, 1, `${variable} as part of ${callName}: ${found.length} uses`);
  return found[0].call;
}

/**
 * Checks that every event still holds the three fields the duplication fingerprint reads.
 * @param {Map<string, object[]>} events
 */
function assertBaseFields(events) {
  for (const list of events.values()) {
    for (const event of list) {
      assert.strictEqual(typeof event.pos, 'number');
      assert.ok(event.kind === 'def' || event.kind === 'use');
      assert.strictEqual(typeof event.what, 'string');
    }
  }
}

/**
 * Checks that a hidden statement is left out of the events unless includeIgnored is passed.
 * @param {object} lang
 * @param {string} file
 * @param {string} source
 * @param {string} statement the exact text of the statement to hide
 * @param {string} variable the variable that statement defines
 * @returns {Promise<void>}
 */
async function assertIncludeIgnored(lang, file, source, statement, variable) {
  const root = await parsed(lang, file, source);
  const fn = nodesWhere(lang, root, (node) => lang.callable(node))[0];
  const hide = (node) => {
    node.dryCheckIgnored = { duplication: true, consistency: true, reason: null };
    lang.tree(node).forEach(hide);
  };
  hide(nodesWhere(lang, root, (node) => textOf(lang, node) === statement)[0]);
  assert.strictEqual(defsOf(lang.flowEvents(fn), variable).length, 0, `${lang.name}: ignored ${variable} is left out by default`);
  assert.strictEqual(defsOf(lang.flowEvents(fn, { includeIgnored: true }), variable).length, 1, `${lang.name}: ignored ${variable} is read with includeIgnored`);
}

module.exports = {
  async 'javascript use events carry fields and call descriptors, and def spans hold their inputs'() {
    const root = await fixture(javascript, 'js/server/routes/orders.js');
    const fn = functionsNamed(javascript, root, '(callback to router.post)')[0];
    const events = javascript.flowEvents(fn, DETAILS);
    assertBaseFields(events);
    const body = defsOf(events, 'body')[0];
    const reqBody = usesOf(events, 'req').find((use) => use.field === 'body');
    assert.ok(reqBody && inSpan(body, reqBody), 'req.body is an input of body');
    assert.ok(usesOf(events, 'validateOrder').every((use) => inSpan(body, use)));
    const insert = callUse(events, 'body', 'insertOrder');
    assert.deepStrictEqual({ receiver: insert.receiver, path: insert.path, argIndex: insert.argIndex, awaited: insert.awaited, macro: insert.macro }, { receiver: 'orders', path: ['orders', 'insertOrder'], argIndex: 0, awaited: true, macro: false });
    const status = callUse(events, 'res', 'status');
    assert.strictEqual(status.argIndex, -1);
    assert.deepStrictEqual(status.literals, [{ index: 0, kind: 'number', value: '201' }]);
    assert.ok(usesOf(events, 'created').some((use) => use.field === 'customerId'));
  },

  async 'javascript facts hold registration, handlers, guards and transaction scopes'() {
    const routes = await fixture(javascript, 'js/server/routes/orders.js');
    const post = javascript.flowFacts(functionsNamed(javascript, routes, '(callback to router.post)')[0]);
    assert.strictEqual(post.registration.name, 'post');
    assert.strictEqual(post.registration.receiver, 'router');
    assert.strictEqual(post.registration.argIndex, 1);
    assert.deepStrictEqual(post.registration.literals, [{ index: 0, kind: 'string', value: '/orders' }]);
    assert.deepStrictEqual(post.params.map((param) => param.name), ['req', 'res', 'next']);
    assert.deepStrictEqual(post.tries.map((item) => [item.handles, item.catchKind]), [[true, 'other']]);
    const getOne = javascript.flowFacts(functionsNamed(javascript, routes, '(callback to router.get)')[1]);
    assert.deepStrictEqual(getOne.guards.map((guard) => [guard.tests, guard.exits, guard.conditionalOnParam]), [[['row'], 'return', null]]);
    const remove = javascript.flowFacts(functionsNamed(javascript, routes, '(callback to router.delete)')[0]);
    assert.deepStrictEqual(remove.tries.map((item) => item.catchKind), ['empty']);
    const repo = await fixture(javascript, 'js/server/repos/orderRepo.js');
    const insertOrder = functionsNamed(javascript, repo, 'insertOrder')[0];
    const facts = javascript.flowFacts(insertOrder);
    assert.strictEqual(facts.scopes.length, 1);
    assert.strictEqual(facts.scopes[0].kind, 'transaction');
    assert.strictEqual(facts.scopes[0].call.name, 'transaction');
    const work = nodesWhere(javascript, insertOrder, (node) => node !== insertOrder && javascript.callable(node))[0];
    assert.deepStrictEqual([facts.scopes[0].start, facts.scopes[0].end], [work.pos, work.end]);
    assert.strictEqual(facts.returns.length, 1, 'the return inside the callback is not insertOrder\'s');
    const events = javascript.flowEvents(insertOrder, DETAILS);
    const line = defsOf(events, 'line')[0];
    assert.ok(usesOf(events, 'order').some((use) => use.field === 'lines' && inSpan(line, use)), 'order.lines is an input of line');
  },

  async 'typescript keeps annotated types and marks guards on a parameter'() {
    const source = 'function save(order: Order, validate: boolean, limit = 20) {\n  const total: number = order.total;\n  if (validate) {\n    check(order, true);\n  }\n}\n';
    const root = await parsed(javascript, 'save.ts', source);
    const fn = functionsNamed(javascript, root, 'save')[0];
    const events = javascript.flowEvents(fn, DETAILS);
    assert.strictEqual(defsOf(events, 'order')[0].type, 'Order');
    assert.strictEqual(defsOf(events, 'total')[0].type, 'number');
    assert.deepStrictEqual(callUse(events, 'order', 'check').literals, [{ index: 1, kind: 'bool', value: 'true' }]);
    const facts = javascript.flowFacts(fn);
    assert.deepStrictEqual(facts.params, [
      { name: 'order', type: 'Order', attrs: [], default: null, optional: false, variadic: false },
      { name: 'validate', type: 'boolean', attrs: [], default: null, optional: false, variadic: false },
      { name: 'limit', type: null, attrs: [], default: '20', optional: true, variadic: false },
    ]);
    assert.deepStrictEqual(facts.guards.map((guard) => [guard.tests, guard.exits, guard.conditionalOnParam]), [[['validate'], null, 1]]);
  },

  async 'python events carry types, fields, call descriptors with argIndex and keywords'() {
    const routes = await fixture(python, 'py/app/routers/orders.py');
    const create = functionsNamed(python, routes, 'create_order')[0];
    const events = python.flowEvents(create, DETAILS);
    assertBaseFields(events);
    assert.strictEqual(defsOf(events, 'body')[0].type, 'CreateOrderRequest');
    assert.ok(usesOf(events, 'body').some((use) => use.field === 'lines'));
    const insert = callUse(events, 'body', 'insert_order');
    assert.deepStrictEqual([insert.receiver, insert.path, insert.argIndex], ['repo', ['repo', 'insert_order'], 0]);
    const created = defsOf(events, 'created')[0];
    assert.ok(usesOf(events, 'repo').every((use) => inSpan(created, use)), 'repo.insert_order is the value of created');
    const root = await parsed(python, 'flags.py', 'def run(item, flag):\n    send(1, key=item)\n    if flag:\n        check(item)\n');
    const run = functionsNamed(python, root, 'run')[0];
    const send = callUse(python.flowEvents(run, DETAILS), 'item', 'send');
    assert.deepStrictEqual([send.argIndex, send.keyword, send.literals], [1, 'key', [{ index: 0, kind: 'number', value: '1' }]]);
    assert.deepStrictEqual(python.flowFacts(run).guards.map((guard) => guard.conditionalOnParam), [1]);
  },

  async 'python facts hold decorators, guards, handlers, scopes and returns'() {
    const routes = await fixture(python, 'py/app/routers/orders.py');
    const create = python.flowFacts(functionsNamed(python, routes, 'create_order')[0]);
    assert.deepStrictEqual(create.attachments, ['@router.post("/orders", status_code=201)']);
    assert.deepStrictEqual(create.params, [{ name: 'body', type: 'CreateOrderRequest', attrs: [], default: null, optional: false, variadic: false }]);
    assert.deepStrictEqual(create.guards.map((guard) => [guard.tests, guard.exits]), [[['body'], 'throw']]);
    assert.strictEqual(create.returns.length, 1);
    const listOrders = python.flowFacts(functionsNamed(python, routes, 'list_orders')[0]);
    assert.deepStrictEqual(listOrders.params.map((param) => [param.name, param.type, param.default]), [['limit', 'int', '20'], ['offset', 'int', '0'], ['status', 'str', 'None']]);
    const remove = python.flowFacts(functionsNamed(python, routes, 'delete_order')[0]);
    assert.deepStrictEqual(remove.tries.map((item) => [item.handles, item.catchKind]), [[true, 'empty']]);
    const repo = await fixture(python, 'py/app/repos/orders.py');
    const insertOrder = functionsNamed(python, repo, 'insert_order')[0];
    const facts = python.flowFacts(insertOrder);
    assert.deepStrictEqual(facts.scopes.map((scope) => [scope.kind, scope.call.name]), [['transaction', 'transaction']]);
    const events = python.flowEvents(insertOrder, DETAILS);
    const cur = defsOf(events, 'cur')[0];
    assert.strictEqual(cur.what, 'context');
    assert.ok(usesOf(events, 'transaction').every((use) => inSpan(cur, use)), 'transaction() is the value of cur');
    const execute = usesOf(events, 'cur').find((use) => use.call && use.call.name === 'execute').call;
    assert.strictEqual(execute.argIndex, -1);
    assert.ok(execute.literals[0].index === 0 && execute.literals[0].kind === 'string' && execute.literals[0].value.startsWith('INSERT INTO orders'));
    const line = defsOf(events, 'line')[0];
    assert.ok(usesOf(events, 'order').some((use) => use.field === 'lines' && inSpan(line, use)), 'order.lines is an input of line');
  },

  async 'python callable keeps wiring constructors that duplication leaves out'() {
    const root = await parsed(python, 'wiring.py', 'class Service:\n    def __init__(self, repo):\n        self.repo = repo\n');
    const init = nodesWhere(python, root, (node) => node.type === 'function_definition')[0];
    assert.strictEqual(python.callable(init), true);
    assert.strictEqual(python.isFunction(init), false);
  },

  async 'csharp events carry types, fields and call descriptors with argIndex'() {
    const root = await fixture(csharp, 'cs/Shop.Api/Controllers/OrdersController.cs');
    const create = functionsNamed(csharp, root, 'OrdersController.Create')[0];
    const events = csharp.flowEvents(create, DETAILS);
    assertBaseFields(events);
    assert.strictEqual(defsOf(events, 'request')[0].type, 'CreateOrderRequest');
    const validate = callUse(events, 'request', 'ValidateOrder');
    assert.deepStrictEqual([validate.receiver, validate.path, validate.argIndex], ['Validators', ['Validators', 'ValidateOrder'], 0]);
    const add = callUse(events, 'order', 'Add');
    assert.deepStrictEqual([add.receiver, add.path, add.argIndex], ['_db.Orders', ['_db', 'Orders', 'Add'], 0]);
    assert.ok(usesOf(events, 'order').some((use) => use.what === 'write-field' && use.field === 'Lines'));
    const transaction = defsOf(events, 'transaction')[0];
    assert.ok(usesOf(events, '_db').some((use) => use.field === 'Database' && inSpan(transaction, use)), '_db.Database is an input of transaction');
    assert.strictEqual(callUse(events, '_db', 'SaveChangesAsync').awaited, true);
    const named = await parsed(csharp, 'Flags.cs', 'class A { void Run(int item, bool flag) { Send(1, key: item); if (flag) { Check(item); } } }');
    const run = functionsNamed(csharp, named, 'A.Run')[0];
    const send = callUse(csharp.flowEvents(run, DETAILS), 'item', 'Send');
    assert.deepStrictEqual([send.argIndex, send.keyword, send.literals], [1, 'key', [{ index: 0, kind: 'number', value: '1' }]]);
    assert.deepStrictEqual(csharp.flowFacts(run).guards.map((guard) => guard.conditionalOnParam), [1]);
  },

  async 'csharp facts hold attributes, guards, handlers, transaction scopes and wiring constructors'() {
    const root = await fixture(csharp, 'cs/Shop.Api/Controllers/OrdersController.cs');
    const createNode = functionsNamed(csharp, root, 'OrdersController.Create')[0];
    const create = csharp.flowFacts(createNode);
    assert.deepStrictEqual(create.attachments, ['[HttpPost]']);
    assert.deepStrictEqual(create.params, [{ name: 'request', type: 'CreateOrderRequest', attrs: ['[FromBody]'], default: null, optional: false, variadic: false }]);
    assert.deepStrictEqual(create.guards.map((guard) => [guard.tests, guard.exits]), [[['problems'], 'return']]);
    assert.strictEqual(create.scopes.length, 1);
    assert.strictEqual(create.scopes[0].call.name, 'BeginTransactionAsync');
    assert.strictEqual(create.scopes[0].call.awaited, true);
    assert.strictEqual(create.scopes[0].end, createNode.get('body').end);
    assert.strictEqual(create.returns.length, 2);
    const list = csharp.flowFacts(functionsNamed(csharp, root, 'OrdersController.List')[0]);
    assert.deepStrictEqual(list.params.map((param) => [param.name, param.type, param.attrs, param.default]), [['status', 'string?', ['[FromQuery]'], null], ['limit', 'int', ['[FromQuery]'], '20'], ['offset', 'int', ['[FromQuery]'], '0']]);
    const remove = csharp.flowFacts(functionsNamed(csharp, root, 'OrdersController.Delete')[0]);
    assert.deepStrictEqual(remove.tries.map((item) => [item.handles, item.catchKind]), [[true, 'empty']]);
    const constructor = functionsNamed(csharp, root, 'OrdersController.constructor')[0];
    assert.strictEqual(csharp.isFunction(constructor), false);
    assert.deepStrictEqual(csharp.flowFacts(constructor).params.map((param) => param.type), ['ShopDbContext', 'ILogger<OrdersController>']);
  },

  async 'rust events carry types, fields, call and macro descriptors with argIndex'() {
    const handlers = await fixture(rust, 'rs/src/handlers/orders.rs');
    const getOrder = functionsNamed(rust, handlers, 'get_order')[0];
    const events = rust.flowEvents(getOrder, DETAILS);
    assertBaseFields(events);
    assert.strictEqual(defsOf(events, 'pool')[0].type, 'State<PgPool>');
    const find = callUse(events, 'pool', 'find_order');
    assert.deepStrictEqual([find.path, find.argIndex, find.awaited], [['repo', 'find_order'], 0, true]);
    assert.strictEqual(callUse(events, 'id', 'find_order').argIndex, 1);
    const listOrders = functionsNamed(rust, handlers, 'list_orders')[0];
    assert.ok(usesOf(rust.flowEvents(listOrders, DETAILS), 'page').some((use) => use.field === 'limit'));
    const repo = await fixture(rust, 'rs/src/repo.rs');
    const query = nodesWhere(rust, functionsNamed(rust, repo, 'list_orders')[0], (node) => node.type === 'call_expression' && node.get('function').type === 'generic_function')[0];
    const described = rust.describeCall(query);
    assert.deepStrictEqual([described.name, described.path, described.macro], ['query_as', ['sqlx', 'query_as'], false]);
    assert.ok(described.literals[0].value.startsWith('SELECT id, customer_id'));
    const error = await fixture(rust, 'rs/src/error.rs');
    const intoResponse = functionsNamed(rust, error, '<AppError as IntoResponse>::into_response')[0];
    const format = callUse(rust.flowEvents(intoResponse, DETAILS), 'what', 'format');
    assert.deepStrictEqual([format.macro, format.argIndex, format.literals], [true, 1, [{ index: 0, kind: 'string', value: '{} not found' }]]);
  },

  async 'rust facts hold attributes, guards, Err handlers, transaction scopes, returns and forwarding functions'() {
    const handlers = await fixture(rust, 'rs/src/handlers/orders.rs');
    const getOrder = rust.flowFacts(functionsNamed(rust, handlers, 'get_order')[0]);
    assert.deepStrictEqual(getOrder.params.map((param) => [param.name, param.type]), [['pool', 'State<PgPool>'], ['id', 'Path<i64>']]);
    assert.deepStrictEqual(getOrder.guards.map((guard) => [guard.tests, guard.exits]), [[['order'], 'return']]);
    assert.strictEqual(getOrder.returns.length, 2);
    const createOrder = rust.flowFacts(functionsNamed(rust, handlers, 'create_order')[0]);
    assert.deepStrictEqual(createOrder.guards.map((guard) => guard.exits), ['return', 'return']);
    const main = await fixture(rust, 'rs/src/main.rs');
    assert.deepStrictEqual(rust.flowFacts(functionsNamed(rust, main, 'main')[0]).attachments, ['#[tokio::main]']);
    const repo = await fixture(rust, 'rs/src/repo.rs');
    const insertNode = functionsNamed(rust, repo, 'insert_order')[0];
    const insert = rust.flowFacts(insertNode);
    assert.deepStrictEqual(insert.scopes.map((scope) => [scope.kind, scope.call.name, scope.call.receiver, scope.end]), [['transaction', 'begin', 'pool', insertNode.get('body').end]]);
    const error = await fixture(rust, 'rs/src/error.rs');
    const from = functionsNamed(rust, error, '<AppError as From>::from')[0];
    assert.strictEqual(rust.isFunction(from), false);
    assert.strictEqual(rust.flowFacts(from).returns.length, 1);
    const flags = await parsed(rust, 'flags.rs', 'fn run(item: i32, flag: bool) {\n    if let Err(e) = send(item) {}\n    if flag {\n        check(item);\n    }\n}\n');
    const run = rust.flowFacts(functionsNamed(rust, flags, 'run')[0]);
    assert.deepStrictEqual(run.tries.map((item) => [item.handles, item.catchKind]), [[true, 'empty']]);
    assert.deepStrictEqual(run.guards.map((guard) => guard.conditionalOnParam), [null, 1]);
  },

  async 'includeIgnored reads code flagged as ignored in every language'() {
    await assertIncludeIgnored(javascript, 'f.js', 'function f(a) {\n  const b = a;\n  const c = b;\n}\n', 'const c = b;', 'c');
    await assertIncludeIgnored(python, 'f.py', 'def f(a):\n    b = a\n    c = b\n', 'c = b', 'c');
    await assertIncludeIgnored(csharp, 'F.cs', 'class A { void F(int a) { var b = a; var c = b; } }', 'var c = b;', 'c');
    await assertIncludeIgnored(rust, 'f.rs', 'fn f(a: i32) {\n    let b = a;\n    let c = b;\n}\n', 'let c = b;', 'c');
  },

  async 'a receiver gets a call descriptor in every language, null-conditional ones included'() {
    const cases = [
      [javascript, 'r.js', 'function f(o, v) { o.m(v); }\nfunction g(o, v) { o?.m(v); }\n', ['f', 'g'], 'm'],
      [python, 'r.py', 'def f(o, v):\n    o.m(v)\n', ['f'], 'm'],
      [csharp, 'R.cs', 'class A { void F(O o, int v) { o.M(v); } void G(O o, int v) { o?.M(v); } }', ['A.F', 'A.G'], 'M'],
      [rust, 'r.rs', 'fn f(o: O, v: i32) { o.m(v); }\n', ['f'], 'm'],
    ];
    for (const [lang, file, source, names, method] of cases) {
      const root = await parsed(lang, file, source);
      for (const name of names) {
        const events = lang.flowEvents(functionsNamed(lang, root, name)[0], DETAILS);
        const receiver = callUse(events, 'o', method);
        assert.deepStrictEqual([receiver.argIndex, receiver.receiver, receiver.path], [-1, 'o', ['o', method]], `${lang.name} ${name}`);
        assert.strictEqual(callUse(events, 'v', method).argIndex, 0, `${lang.name} ${name}`);
      }
    }
    const root = await parsed(csharp, 'F.cs', 'class A { void F(O o) { var a = o?.A; } }');
    assert.ok(usesOf(csharp.flowEvents(functionsNamed(csharp, root, 'A.F')[0], DETAILS), 'o').some((use) => use.field === 'A' && !use.call), 'o?.A reads field A');
  },

  async 'spread and splat arguments get a call descriptor with their position'() {
    const js = await parsed(javascript, 's.js', 'function f(a, v) { g(a, ...v); }\n');
    const spread = usesOf(javascript.flowEvents(functionsNamed(javascript, js, 'f')[0], DETAILS), 'v')[0];
    assert.deepStrictEqual([spread.what, spread.call.name, spread.call.argIndex], ['spread', 'g', 1]);
    const py = await parsed(python, 's.py', 'def f(a, items, kw):\n    g(a, *items, **kw)\n');
    const events = python.flowEvents(functionsNamed(python, py, 'f')[0], DETAILS);
    assert.deepStrictEqual(['items', 'kw'].map((name) => {
      const use = usesOf(events, name)[0];
      return [use.what, use.call.name, use.call.argIndex];
    }), [['spread', 'g', 1], ['spread', 'g', 2]]);
  },

  async 'call paths keep the receiver segments in every language'() {
    const cases = [
      [javascript, 'p.js', 'function f(v) { db.orders.add(v); }\n', 'f'],
      [python, 'p.py', 'def f(v):\n    db.orders.add(v)\n', 'f'],
      [csharp, 'P.cs', 'class A { void F(int v) { db.orders.add(v); } }', 'A.F'],
      [rust, 'p.rs', 'fn f(v: i32) { db.orders.add(v); }\n', 'f'],
    ];
    for (const [lang, file, source, name] of cases) {
      const root = await parsed(lang, file, source);
      const add = callUse(lang.flowEvents(functionsNamed(lang, root, name)[0], DETAILS), 'v', 'add');
      assert.deepStrictEqual([add.receiver, add.path], ['db.orders', ['db', 'orders', 'add']], lang.name);
    }
    const scoped = await parsed(rust, 's.rs', 'fn f(v: &str) { serde_json::from_str(v); }\n');
    assert.deepStrictEqual(callUse(rust.flowEvents(functionsNamed(rust, scoped, 'f')[0], DETAILS), 'v', 'from_str').path, ['serde_json', 'from_str']);
  },

  async 'transaction scopes come only from calls named like a transaction start'() {
    const cases = [
      [javascript, 't.js', 'async function f(userId) {\n  const rows = await listTransactions(userId);\n  await createTransaction(rows);\n  return rows;\n}\n', 'f'],
      [python, 't.py', 'def f(user):\n    with get_transactions(user) as rows:\n        return rows\n', 'f'],
      [csharp, 'T.cs', 'class A { void F(int user) { using var rows = GetTransactions(user); } }', 'A.F'],
      [rust, 't.rs', 'async fn f(repo: Repo, user: i64) {\n    let rows = repo.get_transactions(user).await;\n}\n', 'f'],
    ];
    for (const [lang, file, source, name] of cases) {
      const root = await parsed(lang, file, source);
      assert.deepStrictEqual(lang.flowFacts(functionsNamed(lang, root, name)[0]).scopes, [], `${lang.name}: no transaction scope`);
    }
    for (const name of ['transaction', '$transaction', 'atomic', 'begin', 'begin_nested', 'BeginTransaction', 'BeginTransactionAsync', 'begin_transaction', 'start_transaction']) {
      assert.ok(TRANSACTION_CALL.test(name), `${name} starts a transaction`);
    }
    for (const name of ['listTransactions', 'getTransactions', 'createTransaction', 'get_transactions', 'transactions', 'beginning']) {
      assert.ok(!TRANSACTION_CALL.test(name), `${name} does not start a transaction`);
    }
  },

  async 'every handler of a try is classified'() {
    const cases = [
      [python, 'h.py', 'def f(a):\n    try:\n        a()\n    except KeyError:\n        pass\n    except Exception as e:\n        raise\n', 'f', [['KeyError', 'empty'], ['Exception', 'rethrow']]],
      [csharp, 'H.cs', 'class A { void F(O a) { try { a.M(); } catch (KeyNotFoundException) { } catch (Exception) { throw; } } }', 'A.F', [['KeyNotFoundException', 'empty'], ['Exception', 'rethrow']]],
      [rust, 'h.rs', 'fn f(a: A) -> Result<(), E> {\n    match a.m() {\n        Ok(v) => v,\n        Err(E::Missing) => {}\n        Err(e) => return Err(e),\n    }\n    Ok(())\n}\n', 'f', [['Err(E::Missing)', 'empty'], ['Err(e)', 'rethrow']]],
    ];
    for (const [lang, file, source, name, handlers] of cases) {
      const root = await parsed(lang, file, source);
      const [handled] = lang.flowFacts(functionsNamed(lang, root, name)[0]).tries;
      assert.deepStrictEqual(handled.handlers.map((handler) => [handler.type, handler.kind]), handlers, lang.name);
      assert.deepStrictEqual([handled.handles, handled.catchKind], [true, 'mixed'], lang.name);
    }
    const py = await parsed(python, 'h.py', 'def f(a):\n    try:\n        a()\n    except (A, B) as e:\n        pass\n    except:\n        pass\n    try:\n        a()\n    finally:\n        a()\n');
    const tries = python.flowFacts(functionsNamed(python, py, 'f')[0]).tries;
    assert.deepStrictEqual(tries.map((item) => [item.catchKind, item.handlers.map((handler) => handler.type)]), [['empty', ['(A, B)', null]], ['none', []]]);
    const js = await parsed(javascript, 'h.ts', 'function f(a) {\n  try { a(); } catch (e: unknown) { throw e; }\n}\n');
    const [caught] = javascript.flowFacts(functionsNamed(javascript, js, 'f')[0]).tries;
    assert.deepStrictEqual([caught.catchKind, caught.handlers], ['rethrow', [{ type: 'unknown', kind: 'rethrow' }]]);
  },

  async 'negated tests and comparisons with literals mark the parameter and which way the branch runs'() {
    const cases = [
      [javascript, 'n.js', 'function f(item, validate) {\n  if (!validate) return item;\n  if (validate === false) return item;\n  if (validate != null) check(item);\n  if (!item.ok) return null;\n}\n', 'f'],
      [python, 'n.py', 'def f(item, validate):\n    if not validate:\n        return item\n    if validate == False:\n        return item\n    if validate is not None:\n        check(item)\n    if not item.ok:\n        return None\n', 'f'],
      [csharp, 'N.cs', 'class A { object F(object item, bool? validate) { if (!validate) return item; if (validate == false) return item; if (validate != null) Check(item); if (!item.Ok) return null; return item; } }', 'A.F'],
      [rust, 'n.rs', 'fn f(item: Item, validate: bool) -> Item {\n    if !validate {\n        return item;\n    }\n    if validate == false {\n        return item;\n    }\n    if validate != false {\n        check(&item);\n    }\n    if !item.ok {\n        return item;\n    }\n    item\n}\n', 'f'],
    ];
    for (const [lang, file, source, name] of cases) {
      const root = await parsed(lang, file, source);
      const guards = lang.flowFacts(functionsNamed(lang, root, name)[0]).guards;
      assert.deepStrictEqual(guards.map((guard) => [guard.conditionalOnParam, guard.paramTruthy]), [[1, false], [1, false], [1, true], [null, null]], lang.name);
    }
  },

  async 'guards that exit when the test fails mark the parameter falsy, and Rust matches mark no direction'() {
    const cs = await parsed(csharp, 'G.cs', 'class A { void F(object item, object order, bool flag) { var o = order ?? throw new X(); } }');
    const csGuards = csharp.flowFacts(functionsNamed(csharp, cs, 'A.F')[0]).guards;
    assert.deepStrictEqual(csGuards.map((guard) => [guard.exits, guard.conditionalOnParam, guard.paramTruthy]), [['throw', 1, false]]);
    const py = await parsed(python, 'g.py', 'def f(item, flag):\n    assert flag\n    assert not flag\n    assert flag is None\n');
    const pyGuards = python.flowFacts(functionsNamed(python, py, 'f')[0]).guards;
    assert.deepStrictEqual(pyGuards.map((guard) => [guard.exits, guard.conditionalOnParam, guard.paramTruthy]), [['throw', 1, false], ['throw', 1, true], ['throw', 1, true]]);
    const rs = await parsed(rust, 'g.rs', 'fn f(item: Item, flag: bool, opt: Option<i32>) {\n    match flag {\n        true => check(&item),\n        false => return,\n    }\n    if let Some(_) = opt {\n        return;\n    }\n}\n');
    const rsGuards = rust.flowFacts(functionsNamed(rust, rs, 'f')[0]).guards;
    assert.deepStrictEqual(rsGuards.map((guard) => [guard.exits, guard.conditionalOnParam, guard.paramTruthy]), [['return', 1, null], ['return', 2, null]]);
  },

  async 'a method receiver is kept out of params so parameter and argument indexes line up'() {
    const py = await parsed(python, 'm.py', 'class S:\n    def f(self, item, validate=True):\n        if validate:\n            check(item)\n\n    @staticmethod\n    def g(item, validate):\n        if validate:\n            check(item)\n\n    @classmethod\n    def h(cls, validate):\n        if validate:\n            pass\n\ndef caller(s, x):\n    s.f(x, False)\n');
    const f = python.flowFacts(functionsNamed(python, py, 'S.f')[0]);
    assert.deepStrictEqual([f.receiver, f.params.map((param) => param.name), f.guards[0].conditionalOnParam], [{ name: 'self', type: null }, ['item', 'validate'], 1]);
    const flag = python.flowEvents(functionsNamed(python, py, 'caller')[0], DETAILS);
    assert.deepStrictEqual(callUse(flag, 'x', 'f').literals, [{ index: 1, kind: 'bool', value: 'False' }]);
    const g = python.flowFacts(functionsNamed(python, py, 'S.g')[0]);
    assert.deepStrictEqual([g.receiver, g.guards[0].conditionalOnParam], [null, 1]);
    const h = python.flowFacts(functionsNamed(python, py, 'S.h')[0]);
    assert.deepStrictEqual([h.receiver.name, h.guards[0].conditionalOnParam], ['cls', 0]);
    const rs = await parsed(rust, 'm.rs', 'impl S {\n    fn f(&mut self, item: Item, validate: bool) {\n        if validate {\n            check(item);\n        }\n    }\n}\n');
    const rf = rust.flowFacts(functionsNamed(rust, rs, 'S::f')[0]);
    assert.deepStrictEqual([rf.receiver, rf.params.map((param) => param.name), rf.guards[0].conditionalOnParam], [{ name: 'self', type: '&mut self' }, ['item', 'validate'], 1]);
    const cs = await parsed(csharp, 'M.cs', 'static class E { public static void F(this S s, Item item, bool validate) { if (validate) Check(item); } }');
    const cf = csharp.flowFacts(functionsNamed(csharp, cs, 'E.F')[0]);
    assert.deepStrictEqual([cf.receiver, cf.params.map((param) => param.name), cf.guards[0].conditionalOnParam], [{ name: 's', type: 'S' }, ['item', 'validate'], 1]);
    const ts = await parsed(javascript, 'm.ts', 'function f(this: S, item: Item, validate: boolean) {\n  if (validate) check(item);\n}\n');
    const tf = javascript.flowFacts(functionsNamed(javascript, ts, 'f')[0]);
    assert.deepStrictEqual([tf.receiver, tf.params.map((param) => param.name), tf.guards[0].conditionalOnParam], [{ name: 'this', type: 'S' }, ['item', 'validate'], 1]);
  },

  async 'rust looks through a dereference to the call a variable is an argument of'() {
    const root = await parsed(rust, 'd.rs', 'async fn f(pool: PgPool) {\n    let mut tx = pool.begin().await?;\n    let row = query("SELECT 1").fetch_one(&mut *tx).await?;\n}\n');
    const fetch = callUse(rust.flowEvents(functionsNamed(rust, root, 'f')[0], DETAILS), 'tx', 'fetch_one');
    assert.deepStrictEqual([fetch.argIndex, fetch.awaited], [0, true]);
  },

  async 'fingerprint reads the consistency input from the same parse, with wiring and ignored functions'() {
    const cases = [
      [javascript, 'w.js', 'class S {\n  // dry-check-ignore\n  run(a) { const b = a; return b; }\n}\n', [null, 'S.run']],
      [python, 'w.py', 'class S:\n    def __init__(self, repo):\n        self.repo = repo\n\n    # dry-check-ignore\n    def run(self, a):\n        b = a\n        return b\n', ['S.__init__', 'S.run']],
      [csharp, 'W.cs', 'class S {\n  public S(IRepo repo) { _repo = repo; }\n  // dry-check-ignore\n  int Run(int a) { var b = a; return b; }\n}\n', ['S.constructor', 'S.Run']],
      [rust, 'w.rs', 'fn wire(a: i32) -> i32 {\n    other(a)\n}\n\n// dry-check-ignore\nfn run(a: i32) -> i32 {\n    let b = a;\n    b\n}\n', ['wire', 'run']],
    ];
    for (const [lang, file, source, [wiring, ignoredName]] of cases) {
      await parsed(lang, file, source);
      const part = fingerprint(lang, file, source, new Map(), { consistency: true });
      const byName = new Map(part.flow.functions.map((fn) => [fn.name, fn]));
      assert.strictEqual(part.flow.file, file);
      if (wiring) {
        assert.ok(byName.has(wiring), `${lang.name}: ${wiring} is in the flow part`);
        assert.ok(!part.units.some((unit) => unit.name === wiring), `${lang.name}: ${wiring} is not a duplication unit`);
      }
      const run = byName.get(ignoredName);
      assert.ok(run && run.ignored, `${lang.name}: ${ignoredName} is in the flow part, marked ignored`);
      assert.ok(!part.units.some((unit) => unit.name === ignoredName), `${lang.name}: ${ignoredName} is not a duplication unit`);
      assert.strictEqual(defsOf(run.events, 'b').length, 1, `${lang.name}: events of the ignored function are read`);
      assert.strictEqual(run.key, `${file}::${ignoredName}`);
      assert.deepStrictEqual(run.params, run.facts.params);
    }
  },

  async 'a duplication-only fingerprint builds no consistency input and its events hold only pos, kind and what'() {
    const cases = [
      [javascript, 'd.js', 'function save(order, validate) {\n  const total = order.total;\n  if (validate) check(order);\n  return db.insert(total);\n}\n'],
      [python, 'd.py', 'def save(order, validate):\n    total = order.total\n    if validate:\n        check(order)\n    return db.insert(total)\n'],
      [csharp, 'D.cs', 'class A { int Save(Order order, bool validate) { var total = order.Total; if (validate) Check(order); return Db.Insert(total); } }'],
      [rust, 'd.rs', 'fn save(order: Order, validate: bool) -> i32 {\n    let total = order.total;\n    if validate {\n        check(&order);\n    }\n    db.insert(total)\n}\n'],
    ];
    for (const [lang, file, source] of cases) {
      await parsed(lang, file, source);
      let read = 0;
      const counting = { ...lang, flowFacts: (fn) => { read += 1; return lang.flowFacts(fn); }, callable: (node) => { read += 1; return lang.callable(node); } };
      const part = fingerprint(counting, file, source, new Map());
      assert.strictEqual(part.flow, null, `${lang.name}: no flow part`);
      assert.strictEqual(read, 0, `${lang.name}: no consistency reads`);
      assert.strictEqual(part.units.length, 1, `${lang.name}: the function is still a duplication unit`);
      const fn = nodesWhere(lang, await parsed(lang, file, source), (node) => lang.callable(node))[0];
      for (const list of lang.flowEvents(fn).values()) {
        for (const event of list) assert.deepStrictEqual(Object.keys(event), ['pos', 'kind', 'what'], `${lang.name}: bare event`);
      }
    }
  },

  async 'the consistency input keeps no syntax-tree nodes, so each file\'s tree can be freed'() {
    const holdsNode = (value, seen = new Set()) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return false;
      seen.add(value);
      if (value instanceof Map) return [...value.values()].some((item) => holdsNode(item, seen));
      if (Array.isArray(value)) return value.some((item) => holdsNode(item, seen));
      return 'node' in value || 'parent' in value || Object.values(value).some((item) => holdsNode(item, seen));
    };
    const cases = [
      [javascript, 'js/server/routes/orders.js'],
      [python, 'py/app/routers/orders.py'],
      [csharp, 'cs/Shop.Api/Controllers/OrdersController.cs'],
      [rust, 'rs/src/handlers/orders.rs'],
    ];
    for (const [lang, file] of cases) {
      await fixture(lang, file);
      const part = fingerprint(lang, file, fs.readFileSync(path.join(FIXTURES, file), 'utf8'), new Map(), { consistency: true });
      assert.ok(part.flow.functions.length, `${lang.name}: functions read`);
      assert.ok(part.flow.functions.some((fn) => fn.facts.guards.length || fn.facts.returns.length), `${lang.name}: facts read`);
      assert.ok(part.flow.functions.some((fn) => [...fn.events.values()].some((list) => list.some((event) => event.span || event.call))), `${lang.name}: event details read`);
      assert.ok(!holdsNode(part.flow), `${lang.name}: no syntax-tree node is kept`);
    }
  },
};
