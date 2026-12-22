const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { fingerprint } = require('../src/core');
const { prepare, extractUnits, languageOf } = require('../src/extract');
const javascript = require('../src/languages/javascript');
const python = require('../src/languages/python');
const csharp = require('../src/languages/csharp');
const rust = require('../src/languages/rust');
const { stemOf, typeName, jaccard, shapeMatch, Identities, buildIdentities } = require('../src/flow/identity');
const { endpointPath, fillArguments, locatorText, locatorOf, sqlOf, attachmentCalls, isBoundRoute, routeOf, registrations } = require('../src/flow/boundaries');
const { findPorts, dataHolder, bindersOf } = require('../src/flow/ports');
const httpServer = require('../src/flow/recognizers/http-server');

const FIXTURES = path.join(__dirname, 'fixtures');
const parsedFixtures = new Map();

/**
 * Every file under a folder, as paths relative to the fixtures folder with forward slashes.
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [path.relative(FIXTURES, full).replace(/\\/g, '/')];
  });
}

/**
 * The consistency input of every source file of one fixture folder, read once.
 * @param {string} folder
 * @returns {Promise<object[]>}
 */
async function fixtureParts(folder) {
  if (!parsedFixtures.has(folder)) {
    const files = listFiles(path.join(FIXTURES, folder)).filter((file) => languageOf(file)).sort();
    await prepare(files);
    parsedFixtures.set(folder, files.map((file) => extractUnits(file, fs.readFileSync(path.join(FIXTURES, file), 'utf8'), new Map(), { consistency: true }).flow));
  }
  return parsedFixtures.get(folder);
}

/**
 * The consistency input of one source text.
 * @param {object} lang
 * @param {string} file
 * @param {string} source
 * @returns {Promise<object>}
 */
async function sourcePart(lang, file, source) {
  await prepare([file]);
  return fingerprint(lang, file, source, new Map(), { consistency: true }).flow;
}

/**
 * The context the port check needs for some consistency parts. Calls to a function the parts define by the same
 * simple name count as going to the codebase, standing in for call linking.
 * @param {object[]} parts
 * @returns {import('../src/flow/ports').PortContext}
 */
function portContext(parts) {
  const declarations = new Map();
  for (const declaration of parts.flatMap((part) => part.declarations)) declarations.set(declaration.name, [...(declarations.get(declaration.name) || []), declaration]);
  const names = new Set(parts.flatMap((part) => part.functions).map((fn) => fn.name.split(/::|\.| > /).pop()));
  const bindings = new Map(parts.map((part) => [part.file, new Map(part.bindings.map((binding) => [binding.name, binding]))]));
  return { vocabOf: (file) => languageOf(file).vocab, moduleOf: (file) => languageOf(file).moduleOf(file), declarations, bindings, resolves: (fact) => names.has(fact.call.name) };
}

/**
 * The ports and port calls of some consistency parts.
 * @param {object[]} parts
 * @returns {{ports: Map<string, object>, calls: object[]}}
 */
function portsOf(parts) {
  return findPorts(parts.flatMap((part) => part.functions), portContext(parts));
}

/**
 * The one port call of a function to a named method; fails when there is not exactly one.
 * @param {object[]} calls
 * @param {string} key the function's key
 * @param {string} name
 * @param {number} [which] which of several, in source order
 * @returns {object}
 */
function portCall(calls, key, name, which = 0) {
  const found = calls.filter((call) => call.key === key && call.name === name).sort((a, b) => a.pos - b.pos);
  assert.ok(found[which], `no port call ${name} in ${key}; calls there: ${calls.filter((call) => call.key === key).map((call) => call.name).join(', ')}`);
  return found[which];
}

/**
 * The direction, verb class and cardinality of a port call.
 * @param {object} call
 * @returns {(string|null)[]}
 */
function movement(call) {
  return [call.class, call.direction, call.verb, call.cardinality];
}

/**
 * The function of a consistency part with a qualified name.
 * @param {object} part
 * @param {string} name
 * @returns {object}
 */
function functionNamed(part, name) {
  const fn = part.functions.find((item) => item.name === name);
  assert.ok(fn, `no function ${name} in ${part.file}`);
  return fn;
}

/**
 * The one definition of a variable in a function of the consistency input.
 * @param {object} fn
 * @param {string} name
 * @returns {object}
 */
function defOf(fn, name) {
  const defs = (fn.events.get(name) || []).filter((event) => event.kind === 'def');
  assert.strictEqual(defs.length, 1, `${name} in ${fn.name}: ${defs.length} definitions`);
  return defs[0];
}

/**
 * The call facts of a function with a name, in source order.
 * @param {object} fn
 * @param {string} name
 * @returns {object[]}
 */
function callsNamed(fn, name) {
  return fn.calls.filter((fact) => fact.call.name === name).sort((a, b) => a.call.pos - b.call.pos);
}

/**
 * A declaration in short form: its name, fields as name:type, bases and marks.
 * @param {object} declaration
 * @returns {object}
 */
function brief(declaration) {
  return { name: declaration.name, fields: declaration.fields.map((field) => `${field.name}:${field.type}`), bases: declaration.bases, marks: declaration.marks };
}

/**
 * The routes the functions of some parts serve, by function key, from bindings by string and by name, in functions
 * and at the top level of each file.
 * @param {object[]} parts
 * @param {(route: string, owner: string|null, action: string) => string} [rewrite] writes out framework tokens
 * @returns {string[]} each as "key VERB path" or "VERB path -> target"
 */
function routesOf(parts, rewrite) {
  const found = [];
  const context = portContext(parts);
  for (const part of parts) {
    for (const item of registrations(part.calls, () => false)) found.push(`${item.verb} ${item.path} -> ${item.target}`);
    for (const fn of part.functions) {
      const route = routeOf(fn, part.declarations, rewrite);
      if (route) found.push(`${fn.key} ${route.verb} ${route.path}`);
      for (const item of registrations(fn.calls, dataHolder(fn, bindersOf(fn, part.functions), context))) found.push(`${item.verb} ${item.path} -> ${item.target}`);
    }
  }
  return found.sort();
}

module.exports = {
  async 'names reduce to a stem with the role and qualifier cut off'() {
    assert.deepStrictEqual(stemOf('CreateOrderRequest'), { stem: 'order', role: 'request', qualifier: 'create' });
    for (const name of ['OrderDto', 'OrderEntity', 'orders', 'order_rows', 'OrderViewModel', 'OrderView', 'ORDERS']) assert.strictEqual(stemOf(name).stem, 'order', name);
    assert.strictEqual(stemOf('OrderLine').stem, 'orderline');
    assert.strictEqual(stemOf('categories').stem, 'category');
    assert.strictEqual(stemOf('Status').stem, 'status');
    assert.deepStrictEqual(stemOf('Dto'), { stem: 'dto', role: null, qualifier: null });
  },

  async 'types are read through each language\'s wrappers and collections'() {
    const cases = [
      [javascript, 'Promise<Order[]>', { name: 'Order', many: true }],
      [javascript, 'Order | null', { name: 'Order', many: false }],
      [javascript, 'Readonly<Array<OrderDto>>', { name: 'OrderDto', many: true }],
      [javascript, 'string', { name: null, many: false }],
      [python, 'List[OrderLine]', { name: 'OrderLine', many: true }],
      [python, 'Optional[str]', { name: null, many: false }],
      [python, '"Order"', { name: 'Order', many: false }],
      [csharp, 'Task<ActionResult<PageDto<OrderDto>>>', { name: 'PageDto', many: false }],
      [csharp, 'IEnumerable<Order>', { name: 'Order', many: true }],
      [csharp, 'string?', { name: null, many: false }],
      [csharp, 'Order[]', { name: 'Order', many: true }],
      [rust, 'Result<Json<Vec<OrderView>>, AppError>', { name: 'OrderView', many: true }],
      [rust, 'Result<Option<Order>, sqlx::Error>', { name: 'Order', many: false }],
      [rust, '&PgPool', { name: 'PgPool', many: false }],
      [rust, '&mut [crate::models::Order]', { name: 'Order', many: true }],
      [rust, 'Vec<i64>', { name: null, many: true }],
    ];
    for (const [lang, text, expected] of cases) assert.deepStrictEqual(typeName(text, lang.vocab), expected, `${lang.name} ${text}`);
    assert.strictEqual(typeName(null, rust.vocab), null);
    assert.strictEqual(typeName('(StatusCode, Json<OrderView>)', rust.vocab).name, null);
  },

  async 'a literal field set joins the one declaration it shares 80% of its fields with'() {
    const parts = await fixtureParts('py');
    const declarations = parts.flatMap((part) => part.declarations);
    assert.strictEqual(jaccard(['a', 'b'], ['b', 'c']), 1 / 3);
    assert.strictEqual(shapeMatch(['id', 'customer_id', 'status', 'total'], declarations).name, 'OrderResponse');
    assert.strictEqual(shapeMatch(['id', 'name', 'email'], declarations).name, 'CustomerResponse');
    assert.strictEqual(shapeMatch(['id', 'status'], declarations), null, 'two fields are too few');
    assert.strictEqual(shapeMatch(['id', 'customer_id', 'paid', 'amount'], declarations), null, 'no declaration shares 80%');
  },

  async 'strong keys join in sets, names never join keys, and a stem finds only a store-backed set'() {
    const identities = new Identities();
    identities.union('type:Order', 'store:orders');
    identities.union('store:orders', 'endpoint:/orders/:p');
    identities.add('type:OrderDto');
    identities.union('type:Invoice', 'store:invoices');
    assert.ok(identities.same('type:Order', 'endpoint:/orders/:p'));
    assert.ok(!identities.same('type:Order', 'type:OrderDto'));
    assert.deepStrictEqual(identities.members('type:Order'), ['endpoint:/orders/:p', 'store:orders', 'type:Order']);
    assert.throws(() => identities.add('stem:order'), /not a strong identity key/);
    assert.strictEqual(identities.entityByStem('CreateOrderRequest'), identities.find('type:Order'));
    assert.strictEqual(identities.entityByStem('invoice_rows'), identities.find('store:invoices'));
    assert.strictEqual(identities.entityByStem('Customer'), null);
    identities.union('type:Orders', 'store:order');
    assert.strictEqual(identities.entityByStem('OrderDto'), null, 'two store-backed sets share the stem');
  },

  async 'URLs and routes take one form, and SQL gives its verb and tables'() {
    for (const url of ['/orders/{id}', '/orders/<int:id>', '/orders/:id', '/orders/:p/', '/orders/{order_id}?full=1', ':p/orders/{0}']) assert.strictEqual(endpointPath(url), '/orders/:p', url);
    assert.strictEqual(endpointPath('{0}/lines', ['/orders']), '/orders/lines');
    const filled = fillArguments([{ default: null }, { default: "'/items'" }, { default: '"/x/${id}"' }, { default: '20' }], [{ index: 0, kind: 'string', value: '/orders' }]);
    assert.deepStrictEqual(filled, ['/orders', '/items', null, null]);
    assert.strictEqual(endpointPath('{1}{0}', filled), '/items/orders');
    assert.strictEqual(endpointPath('https://api.example.com/v1/orders/{0}'), 'https://api.example.com/v1/orders/:p');
    assert.strictEqual(locatorText([{ text: '/orders/' }, { name: 'id' }, { text: '?q=' }, { expr: 'page.q' }], ['id']), '/orders/{0}?q=:p');
    assert.strictEqual(locatorText([{ name: 'url' }], []), null);
    assert.strictEqual(locatorText([{ name: 'url' }], ['url']), '{0}');
    const request = (name, path, parts) => ({ call: { name, path }, args: [{ index: 0, kind: 'template', parts }] });
    assert.deepStrictEqual(locatorOf(request('get', ['http', 'get'], [{ name: 'BASE' }, { name: 'path' }]), ['path']), { template: ':p{0}', path: null });
    assert.deepStrictEqual(locatorOf(request('fetch', ['fetch'], [{ text: '/api/orders' }]), []), { template: '/api/orders', path: '/api/orders' });
    assert.deepStrictEqual(locatorOf(request('apiFetch', ['apiFetch'], [{ text: '/api/orders' }]), []).path, '/api/orders', 'a URL is read whatever the call is named');
    assert.deepStrictEqual(locatorOf(request('urlopen', ['urllib', 'request', 'urlopen'], [{ text: 'https://x.io/a' }]), []).path, 'https://x.io/a');
    assert.strictEqual(locatorOf(request('get', ['client', 'get'], [{ text: '/orders failed for' }]), []), null, 'a URL has no spaces');
    assert.strictEqual(locatorOf(request('get', ['client', 'get'], [{ text: 'orders' }]), []), null, 'a URL starts with a slash or a scheme');
    assert.deepStrictEqual(sqlOf('SELECT o.id FROM public.orders o JOIN "order_lines" l ON l.order_id = o.id'), { verb: 'select', tables: ['orders', 'order_lines'], paged: false });
    assert.deepStrictEqual(sqlOf('INSERT INTO orders (a) VALUES ($1) ON CONFLICT (a) DO UPDATE SET a = 1'), { verb: 'insert', tables: ['orders'], paged: false });
    assert.deepStrictEqual(sqlOf('WITH recent AS (SELECT * FROM orders), old (id) AS (SELECT id FROM recent) DELETE FROM archive WHERE id IN (SELECT id FROM old)'), { verb: 'delete', tables: ['orders', 'archive'], paged: false });
    assert.deepStrictEqual(sqlOf('UPDATE [dbo].[Orders] SET Status = @s'), { verb: 'update', tables: ['orders'], paged: false });
    assert.strictEqual(sqlOf('update the order when it changes'), null);
    assert.strictEqual(sqlOf('select a plan'), null);
    assert.deepStrictEqual(attachmentCalls('[HttpGet("{id}"), Authorize(Roles = "Admin")]'), [{ name: 'HttpGet', literal: '{id}', named: false }, { name: 'Authorize', literal: 'Admin', named: true }]);
    assert.deepStrictEqual(attachmentCalls('@router.post("/orders", status_code=201)'), [{ name: 'router.post', literal: '/orders', named: false }, { name: 'status_code', literal: null, named: false }]);
    assert.ok(isBoundRoute('/orders', null));
    assert.ok(isBoundRoute(':id', 'GET'));
    assert.ok(isBoundRoute('orders/<int:pk>/', null) && isBoundRoute('orders/', null), 'a path that ends with a slash or holds a placeholder');
    assert.ok(!isBoundRoute('orders/load', null), 'a slash in a name is not a route without a verb');
    assert.ok(!isBoundRoute('/orders works', 'GET'));
  },

  async 'javascript and typescript give types, declarations, literal shapes and string parts'() {
    const source = [
      'interface OrderDto { id: number; customerId: number; status?: string }',
      'type Page = { items: OrderDto[]; total: number };',
      '@Entity()',
      'class OrderService extends Base implements Svc {',
      '  @Column() name: string;',
      '  constructor(private readonly http: HttpClient, other: number) { super(); }',
      '  async load(order: Order, flag: boolean): Promise<OrderDto[]> {',
      '    const a = new Map<string, Order>();',
      '    const b = raw as Order;',
      '    const c = await this.http.get<OrderDto>(`/api/orders/${order.id}?full=${flag}`);',
      "    const d = { id: 1, status: 'new', ...rest };",
      "    send('/api/' + order.id + '/lines', fs.readFileSync('/tmp/x'));",
      '    return [c];',
      '  }',
      '}',
      '',
    ].join('\n');
    const part = await sourcePart(javascript, 'types.ts', source);
    assert.deepStrictEqual(part.declarations.map(brief), [
      { name: 'OrderDto', fields: ['id:number', 'customerId:number', 'status:string'], bases: [], marks: [] },
      { name: 'Page', fields: ['items:OrderDto[]', 'total:number'], bases: [], marks: [] },
      { name: 'OrderService', fields: ['name:string', 'http:HttpClient'], bases: ['Base', 'Svc'], marks: ['@Entity()'] },
    ]);
    assert.deepStrictEqual(part.declarations[2].fields[0].marks, ['@Column()']);
    assert.strictEqual(part.declarations[2].line, 3);
    const load = functionNamed(part, 'OrderService.load');
    assert.strictEqual(load.returnType, 'Promise<OrderDto[]>');
    assert.deepStrictEqual(['order', 'a', 'b', 'c'].map((name) => defOf(load, name).type || null), ['Order', 'Map<string, Order>', 'Order', null], 'a generic call\'s type argument is not the type of its result');
    assert.deepStrictEqual(defOf(load, 'd').shape, { fields: ['id', 'status'], values: { status: 'new' } });
    const [get] = callsNamed(load, 'get');
    assert.deepStrictEqual([get.call.typeArgs, get.call.awaited, get.use], [['OrderDto'], true, 'alias']);
    assert.deepStrictEqual(get.args[0].parts, [{ text: '/api/orders/' }, { expr: 'order.id' }, { text: '?full=' }, { name: 'flag' }]);
    const [send] = callsNamed(load, 'send');
    assert.deepStrictEqual(send.args[0].parts, [{ text: '/api/' }, { expr: 'order.id' }, { text: '/lines' }]);
    const [read] = callsNamed(load, 'readFileSync');
    assert.deepStrictEqual(read.into, { pos: send.call.pos, end: send.call.end, argIndex: 1 });
    const { ports, calls } = findPorts(part.functions, portContext([part]));
    assert.deepStrictEqual([ports.get('fs').class, ports.get('fs').certain], ['file', true]);
    const http = portCall(calls, 'types.ts::OrderService.load', 'get');
    assert.deepStrictEqual([http.port, http.class, http.direction, http.endpoint, http.template, http.cardinality], ['HttpClient', 'http', 'read', '/api/orders/:p', '/api/orders/:p?full={1}', 'one']);
    const routes = await fixtureParts('js');
    const toView = functionNamed(routes.find((item) => item.file === 'js/server/routes/orders.js'), 'toOrderView');
    assert.deepStrictEqual(toView.facts.returns[0].shape.fields, ['id', 'customerId', 'status', 'total']);
  },

  async 'python gives types, declarations, literal shapes and string parts'() {
    const parts = await fixtureParts('py');
    const schemas = parts.find((part) => part.file === 'py/app/schemas.py');
    assert.deepStrictEqual(schemas.declarations.slice(0, 2).map(brief), [
      { name: 'OrderLine', fields: ['sku:str', 'qty:int'], bases: ['BaseModel'], marks: [] },
      { name: 'CreateOrderRequest', fields: ['customer_id:int', 'lines:List[OrderLine]'], bases: ['BaseModel'], marks: [] },
    ]);
    const routes = parts.find((part) => part.file === 'py/app/routers/orders.py');
    const toView = functionNamed(routes, 'to_order_view');
    assert.deepStrictEqual([toView.facts.returns[0].type, toView.facts.returns[0].shape.fields], ['OrderResponse', ['id', 'customer_id', 'status', 'total']]);
    assert.deepStrictEqual(functionNamed(routes, 'list_orders').facts.returns[0].shape.fields, ['items', 'limit', 'offset']);
    const source = [
      '@dataclass',
      'class Saved(Base, metaclass=Meta):',
      '    id: int',
      '    name: str = "x"',
      '    other = 3',
      '',
      'def load(order_id: int, flag) -> OrderResponse:',
      '    send(f"/api/orders/{order_id}?full={flag.value}", "/x/" + order_id, "a" "b")',
      '    row = models.OrderResponse(id=1, status="new")',
      '    data = {"id": 1, "name": "x", key: 2}',
      '    return row',
      '',
    ].join('\n');
    const part = await sourcePart(python, 'types.py', source);
    assert.deepStrictEqual(part.declarations.map(brief), [{ name: 'Saved', fields: ['id:int', 'name:str'], bases: ['Base'], marks: ['@dataclass'] }]);
    const load = functionNamed(part, 'load');
    assert.strictEqual(load.returnType, 'OrderResponse');
    assert.deepStrictEqual([defOf(load, 'order_id').type, defOf(load, 'row').type], ['int', 'models.OrderResponse']);
    assert.deepStrictEqual(defOf(load, 'row').shape, { fields: ['id', 'status'], values: { status: 'new' } });
    assert.deepStrictEqual(defOf(load, 'data').shape, { fields: ['id', 'name'], values: { name: 'x' } });
    const [send] = callsNamed(load, 'send');
    assert.deepStrictEqual(send.args.map((arg) => arg.parts), [
      [{ text: '/api/orders/' }, { name: 'order_id' }, { text: '?full=' }, { expr: 'flag.value' }],
      [{ text: '/x/' }, { name: 'order_id' }],
      [{ text: 'ab' }],
    ]);
  },

  async 'csharp gives types, declarations, literal shapes and string parts'() {
    const parts = await fixtureParts('cs');
    const entities = parts.find((part) => part.file === 'cs/Shop.Api/Models/Entities.cs');
    assert.deepStrictEqual(brief(entities.declarations[0]), { name: 'Order', fields: ['Id:int', 'CustomerId:int', 'Status:string', 'Total:decimal', 'CreatedAt:DateTime', 'Lines:List<OrderLine>'], bases: [], marks: [] });
    const dtos = parts.find((part) => part.file === 'cs/Shop.Api/Models/Dtos.cs');
    assert.deepStrictEqual(brief(dtos.declarations.find((item) => item.name === 'PageDto')), { name: 'PageDto', fields: ['Items:List<T>', 'Limit:int', 'Offset:int'], bases: [], marks: [] });
    const context = parts.find((part) => part.file === 'cs/Shop.Api/Data/ShopDbContext.cs');
    assert.deepStrictEqual(brief(context.declarations[0]).fields.slice(0, 2), ['Orders:DbSet<Order>', 'OrderLines:DbSet<OrderLine>']);
    assert.deepStrictEqual(context.declarations[0].bases, ['DbContext']);
    const controller = parts.find((part) => part.file === 'cs/Shop.Api/Controllers/OrdersController.cs');
    assert.deepStrictEqual(controller.declarations[0].marks, ['[ApiController]', '[Route("api/orders")]']);
    const create = functionNamed(controller, 'OrdersController.Create');
    assert.strictEqual(create.returnType, 'Task<ActionResult<OrderDto>>');
    assert.deepStrictEqual([defOf(create, 'request').type, defOf(create, 'order').type], ['CreateOrderRequest', 'Order']);
    assert.ok(!('type' in defOf(create, 'problems')), 'var with no evident type has no type');
    assert.deepStrictEqual(defOf(create, 'order').shape, { fields: ['CustomerId', 'Status', 'CreatedAt'], values: { Status: 'new' } });
    const source = [
      'record Saved(int Id, [property: JsonIgnore] string Name) : Base(Id), IKeyed;',
      'class S {',
      '  private readonly HttpClient _http;',
      '  async Task<OrderDto> Load(int id, string flag) {',
      '    var created = new Order { Id = id, Status = "new" };',
      '    var shown = new { id, created.Status, kind = "order" };',
      '    var listed = _db.Set<Order>();',
      '    var text = await _http.GetStringAsync($"/api/orders/{id}?full={flag.Length}");',
      '    Send("/x/" + id, @"/raw", File.ReadAllText("/tmp/x"));',
      '    return null;',
      '  }',
      '}',
      '',
    ].join('\n');
    const part = await sourcePart(csharp, 'Types.cs', source);
    assert.deepStrictEqual(part.declarations.map(brief), [
      { name: 'Saved', fields: ['Id:int', 'Name:string'], bases: ['Base(Id)', 'IKeyed'], marks: [] },
      { name: 'S', fields: ['_http:HttpClient'], bases: [], marks: [] },
    ]);
    assert.deepStrictEqual(part.declarations[0].fields[1].marks, ['[property: JsonIgnore]']);
    const load = functionNamed(part, 'S.Load');
    assert.deepStrictEqual([defOf(load, 'created').type, defOf(load, 'listed').type || null], ['Order', null], 'Set<Order>() gives a set of Order, not an Order');
    assert.deepStrictEqual(defOf(load, 'created').shape, { fields: ['Id', 'Status'], values: { Status: 'new' } });
    assert.deepStrictEqual(defOf(load, 'shown').shape, { fields: ['id', 'Status', 'kind'], values: { kind: 'order' } });
    const [get] = callsNamed(load, 'GetStringAsync');
    assert.deepStrictEqual(get.args[0].parts, [{ text: '/api/orders/' }, { name: 'id' }, { text: '?full=' }, { expr: 'flag.Length' }]);
    const [send] = callsNamed(load, 'Send');
    assert.deepStrictEqual(send.args.slice(0, 2).map((arg) => arg.parts), [[{ text: '/x/' }, { name: 'id' }], [{ text: '/raw' }]]);
    const { ports, calls } = findPorts(part.functions, portContext([part]));
    assert.deepStrictEqual([ports.get('File').class, ports.get('HttpClient').class], ['file', 'http']);
    const http = portCall(calls, 'Types.cs::S.Load', 'GetStringAsync');
    assert.deepStrictEqual([http.direction, http.by, http.endpoint, http.cardinality], ['read', 'http', '/api/orders/:p', 'one']);
  },

  async 'rust gives types, declarations, literal shapes and string parts'() {
    const parts = await fixtureParts('rs');
    const models = parts.find((part) => part.file === 'rs/src/models.rs');
    assert.deepStrictEqual(brief(models.declarations[0]), { name: 'Order', fields: ['id:i64', 'customer_id:i64', 'status:String', 'total:f64'], bases: [], marks: ['#[derive(Debug, sqlx::FromRow)]'] });
    assert.deepStrictEqual(models.declarations.find((item) => item.name === 'OrderView').bases, ['From<Order>']);
    const handlers = parts.find((part) => part.file === 'rs/src/handlers/orders.rs');
    const create = functionNamed(handlers, 'create_order');
    assert.deepStrictEqual([defOf(create, 'pool').type, defOf(create, 'request').type], ['PgPool', 'CreateOrderRequest']);
    assert.strictEqual(create.returnType, 'Result<(StatusCode, Json<OrderView>), AppError>');
    const from = functionNamed(models, '<OrderView as From>::from');
    assert.strictEqual(from.returnType, 'OrderView', 'Self is written out');
    assert.deepStrictEqual([from.facts.returns[0].type, from.facts.returns[0].shape.fields], ['OrderView', ['id', 'customer_id', 'status', 'total']]);
    const source = [
      '#[derive(Debug)]',
      'pub struct Saved(i64, String);',
      'enum Kind { New, Done(i64) }',
      'async fn load(State(pool): State<PgPool>, Json(body): Json<CreateOrderRequest>, id: i64) -> Result<Json<OrderView>, AppError> {',
      '    let view = OrderView { id: id, status: "new", name };',
      '    let other = OrderView::from(row);',
      '    let text = std::fs::read_to_string(format!("/data/{}/{id}.json", body.name)).unwrap();',
      '    let out = Command::new("ls").output().unwrap();',
      '    send(format!("/api/orders/{}", id));',
      '    Ok(Json(view))',
      '}',
      '',
    ].join('\n');
    const part = await sourcePart(rust, 'types.rs', source);
    assert.deepStrictEqual(part.declarations.map(brief), [
      { name: 'Saved', fields: ['0:i64', '1:String'], bases: [], marks: ['#[derive(Debug)]'] },
      { name: 'Kind', fields: ['New:null', 'Done:(i64)'], bases: [], marks: [] },
    ]);
    const load = functionNamed(part, 'load');
    assert.deepStrictEqual(['pool', 'body', 'id', 'view', 'other'].map((name) => defOf(load, name).type), ['PgPool', 'CreateOrderRequest', 'i64', 'OrderView', 'OrderView']);
    assert.deepStrictEqual(defOf(load, 'view').shape, { fields: ['id', 'status', 'name'], values: { status: 'new' } });
    const [read] = callsNamed(load, 'read_to_string');
    assert.deepStrictEqual(read.args[0].parts, [{ text: '/data/' }, { expr: 'body.name' }, { text: '/' }, { name: 'id' }, { text: '.json' }]);
    const [send] = callsNamed(load, 'send');
    assert.deepStrictEqual(send.args[0].parts, [{ text: '/api/orders/' }, { name: 'id' }]);
    const { ports } = findPorts(part.functions, portContext([part]));
    assert.deepStrictEqual([ports.get('std::fs').class, ports.get('Command').class], ['file', 'process']);
  },

  async 'javascript store and http port calls get their class, direction, verb and cardinality'() {
    const { ports, calls } = portsOf(await fixtureParts('js'));
    assert.deepStrictEqual([ports.get('fetch').class, ports.get('fetch').certain], ['http', true]);
    const list = portCall(calls, 'js/server/repos/orderRepo.js::listOrders', 'query');
    assert.deepStrictEqual([...movement(list), list.tables, list.port], ['store', 'read', null, 'many', ['orders'], 'js/server/db.js#query']);
    assert.strictEqual(portCall(calls, 'js/server/repos/customerRepo.js::listCustomers', 'query').port, 'js/server/db.js#query', 'query required from ../db in two files is one port, known by the file that defines it');
    assert.deepStrictEqual(movement(portCall(calls, 'js/server/repos/orderRepo.js::updateOrder', 'query')).slice(0, 3), ['store', 'write', 'update']);
    assert.deepStrictEqual(movement(portCall(calls, 'js/server/repos/orderRepo.js::deleteOrder', 'query')).slice(0, 3), ['store', 'write', 'delete']);
    const insert = portCall(calls, 'js/server/repos/orderRepo.js::insertOrder > (callback to transaction)', 'query');
    assert.deepStrictEqual([...movement(insert), insert.tables, insert.port], ['store', 'write', 'create', null, ['orders'], 'js/server/repos/orderRepo.js::insertOrder > (callback to transaction)#client'], 'reading rows from a result tells nothing about how many records it holds');
    assert.deepStrictEqual(portCall(calls, 'js/server/repos/orderRepo.js::insertOrder > (callback to transaction)', 'query', 1).tables, ['order_lines']);
    assert.ok(!calls.some((call) => call.key === 'js/server/repos/orderRepo.js::insertOrder'), 'a call is counted once, in the innermost function');
    const history = portCall(calls, 'js/client/src/pages/OrderHistory.jsx::OrderHistory > (callback to useEffect)', 'finally');
    assert.deepStrictEqual([history.port, history.class, history.direction, history.by, history.endpoint], ['fetch', 'http', 'read', 'http', '/api/orders']);
    assert.ok(!calls.some((call) => call.name === 'insertOrder'), 'calls that go to the codebase are not port calls');
  },

  async 'python store port calls get their class, direction, verb and cardinality'() {
    const { calls } = portsOf(await fixtureParts('py'));
    const list = portCall(calls, 'py/app/repos/orders.py::list_orders', 'fetch_all');
    assert.deepStrictEqual([...movement(list), list.tables, list.evidence], ['store', 'read', null, 'many', ['orders'], ['sql']]);
    const lines = ['execute', 'execute'].map((name, index) => portCall(calls, 'py/app/repos/orders.py::insert_order', name, index));
    assert.deepStrictEqual(lines.map((call) => [...movement(call).slice(0, 3), call.tables]), [['store', 'write', 'create', ['orders']], ['store', 'write', 'create', ['order_lines']]]);
    assert.deepStrictEqual(movement(portCall(calls, 'py/app/repos/orders.py::update_order', 'fetch_one')).slice(0, 3), ['store', 'write', 'update']);
    assert.deepStrictEqual(movement(portCall(calls, 'py/app/repos/orders.py::delete_order', 'execute')).slice(0, 3), ['store', 'write', 'delete']);
    const source = 'import subprocess\n\ndef copy(path):\n    with open(path) as handle:\n        text = handle.read()\n    subprocess.run(["ls", text])\n';
    const part = await sourcePart(python, 'run.py', source);
    const { ports } = findPorts(part.functions, portContext([part]));
    assert.deepStrictEqual([ports.get('open').class, ports.get('subprocess').class], ['file', 'process']);
  },

  async 'csharp store port calls find the entity behind an entity-set member'() {
    const { ports, calls } = portsOf(await fixtureParts('cs'));
    assert.deepStrictEqual([ports.get('ShopDbContext').class, ports.get('ShopDbContext').certain], ['store', true]);
    const key = 'cs/Shop.Api/Controllers/OrdersController.cs::OrdersController';
    const list = portCall(calls, `${key}.List`, 'ToListAsync');
    assert.deepStrictEqual([...movement(list), list.tables, list.entities], ['store', 'read', null, 'many', ['orders'], ['Order']]);
    const update = portCall(calls, `${key}.Update`, 'FirstOrDefaultAsync');
    assert.deepStrictEqual(movement(update), ['store', 'read', null, 'one']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}.Create`, 'Add')).slice(0, 3), ['store', 'write', 'create']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}.Delete`, 'Remove')).slice(0, 3), ['store', 'write', 'delete'], 'a record a store call read counts as data going back');
    assert.deepStrictEqual(movement(portCall(calls, `${key}.Delete`, 'SaveChangesAsync')).slice(1, 3), [null, null]);
    assert.ok(!ports.has('CreateOrderRequest'), 'a list member of a request record is not a store');
    const raw = portCall(calls, 'cs/Shop.Api/Controllers/InvoicesController.cs::InvoicesController.Create', 'ExecuteSqlRawAsync');
    assert.deepStrictEqual([...movement(raw).slice(0, 3), raw.tables], ['store', 'write', 'create', ['invoices']]);
  },

  async 'rust store port calls get their class, direction, verb and cardinality'() {
    const { ports, calls } = portsOf(await fixtureParts('rs'));
    const key = 'rs/src/repo.rs::';
    const list = portCall(calls, `${key}list_orders`, 'fetch_all');
    assert.deepStrictEqual([...movement(list), list.tables, list.entities, list.port], ['store', 'read', null, 'many', ['orders'], ['Order'], 'sqlx']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}find_order`, 'fetch_optional')), ['store', 'read', null, 'one']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}insert_order`, 'fetch_one')), ['store', 'write', 'create', 'one']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}update_order`, 'fetch_optional')).slice(0, 3), ['store', 'write', 'update']);
    assert.deepStrictEqual(movement(portCall(calls, `${key}delete_order`, 'execute')).slice(0, 3), ['store', 'write', 'delete']);
    assert.deepStrictEqual([ports.get('PgPool').certain, portCall(calls, `${key}insert_order`, 'begin').port], [true, 'PgPool']);
    assert.ok(!calls.some((call) => call.class === 'http'), 'route registrations are not HTTP calls');
  },

  async 'routes come from decorators, attributes and registrations in every language'() {
    assert.deepStrictEqual(routesOf((await fixtureParts('js')).filter((part) => part.file === 'js/server/routes/orders.js')), [
      'js/server/routes/orders.js::(callback to router.delete) DELETE /orders/:p',
      'js/server/routes/orders.js::(callback to router.get) GET /orders',
      'js/server/routes/orders.js::(callback to router.get)#2 GET /orders/:p',
      'js/server/routes/orders.js::(callback to router.patch) PATCH /orders/:p',
      'js/server/routes/orders.js::(callback to router.post) POST /orders',
    ]);
    assert.deepStrictEqual(routesOf((await fixtureParts('js')).filter((part) => part.file.includes('/store/'))), [], 'a thunk type like orders/load is not a route');
    assert.deepStrictEqual(routesOf((await fixtureParts('py')).filter((part) => part.file === 'py/app/routers/orders.py')), [
      'py/app/routers/orders.py::create_order POST /orders',
      'py/app/routers/orders.py::delete_order DELETE /orders/:p',
      'py/app/routers/orders.py::get_order GET /orders/:p',
      'py/app/routers/orders.py::list_orders GET /orders',
      'py/app/routers/orders.py::update_order PATCH /orders/:p',
    ]);
    const key = 'cs/Shop.Api/Controllers/OrdersController.cs::OrdersController';
    assert.deepStrictEqual(routesOf((await fixtureParts('cs')).filter((part) => part.file.endsWith('OrdersController.cs'))), [
      `${key}.Create POST /api/orders`,
      `${key}.Delete DELETE /api/orders/:p`,
      `${key}.Get GET /api/orders/:p`,
      `${key}.List GET /api/orders`,
      `${key}.Update PATCH /api/orders/:p`,
    ]);
    assert.deepStrictEqual(routesOf((await fixtureParts('rs')).filter((part) => part.file === 'rs/src/main.rs')).filter((route) => route.includes('orders')), [
      'DELETE /api/orders/:p -> handlers::orders::delete_order',
      'GET /api/orders -> handlers::orders::list_orders',
      'GET /api/orders/:p -> handlers::orders::get_order',
      'PATCH /api/orders/:p -> handlers::orders::update_order',
      'POST /api/orders -> handlers::orders::create_order',
    ]);
    const tokens = await sourcePart(csharp, 'Tokens.cs', '[Route("api/[controller]")]\nclass ItemsController {\n  [HttpGet("[action]/{id:int}")]\n  public int Find(int id) { return id; }\n  [HttpPost("~/items/import")]\n  public void Import() { }\n}\n');
    assert.deepStrictEqual(routesOf([tokens]), ['Tokens.cs::ItemsController.Find GET /api/[controller]/[action]/:p', 'Tokens.cs::ItemsController.Import POST /items/import'], 'the core leaves framework tokens as written');
    assert.deepStrictEqual(routesOf([tokens], httpServer.routeText), ['Tokens.cs::ItemsController.Find GET /api/items/find/:p', 'Tokens.cs::ItemsController.Import POST /items/import'], 'the http-server recognizer writes them out');
    const segment = await sourcePart(csharp, 'Segment.cs', '[Authorize(Roles = "Admin")]\n[Route("articles")]\nclass ArticlesController(IMediator mediator) : Controller {\n  [HttpGet]\n  public int List() { return 0; }\n  [HttpGet("feed")]\n  public int Feed() { return 0; }\n  public int Helper() { return 0; }\n}\n');
    assert.deepStrictEqual(routesOf([segment]), ['Segment.cs::ArticlesController.Feed GET /articles/feed', 'Segment.cs::ArticlesController.List GET /articles'], 'a class route prefix with no slash, and a named literal is not one');
    const named = await sourcePart(javascript, 'named.js', "function wire(init) {\n  router.get('/items', listItems);\n  fetch('/api/items', init);\n  app.route('/x').get(getX).post(createX);\n  app.get('/a', getA).get('/b', getB);\n}\n");
    assert.deepStrictEqual(routesOf([named]), ['GET /a -> getA', 'GET /b -> getB', 'GET /items -> listItems', 'GET /x -> getX', 'POST /x -> createX'], 'a parameter is data, not a handler; a chained call with its own route ends the chain');
  },

  async 'handlers bound by name at the top level of a file are routes in every language'() {
    const js = await sourcePart(javascript, 'top.js', "const router = express.Router();\nasync function listItems(req, res) { res.json([]); }\nrouter.get('/items', listItems);\nrouter.post('/items', async (req, res) => res.json({}));\napp.route('/things/:id').get(getThing).delete(removeThing);\nmodule.exports = router;\n");
    assert.deepStrictEqual(routesOf([js]), ['DELETE /things/:p -> removeThing', 'GET /items -> listItems', 'GET /things/:p -> getThing', 'top.js::(callback to router.post) POST /items']);
    assert.ok(!js.calls.some((fact) => fact.call.name === 'json'), 'calls inside functions are not top-level calls');
    const cs = await sourcePart(csharp, 'Program.cs', 'var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\napp.MapGet("/api/things/{id}", GetThing);\napp.MapPost("/api/things", (ThingDto dto) => Results.Ok(dto));\napp.Run();\nstatic IResult GetThing(int id) => Results.Ok(id);\n');
    assert.deepStrictEqual(routesOf([cs]), ['GET /api/things/:p -> GetThing', 'Program.cs::(callback to app.MapPost) POST /api/things']);
    const py = await sourcePart(python, 'urls.py', 'from django.urls import path\nfrom . import views\n\nurlpatterns = [\n    path("orders/", views.order_list),\n    path("orders/<int:pk>/", views.order_detail),\n    path("", views.index),\n]\n');
    assert.deepStrictEqual(routesOf([py]), ['null /orders -> views.order_list', 'null /orders/:p -> views.order_detail']);
    const rs = await sourcePart(rust, 'app.rs', 'fn app() -> Router {\n    Router::new().route("/api/orders", get(list_orders).post(create_order))\n}\n');
    assert.deepStrictEqual(routesOf([rs]), ['GET /api/orders -> list_orders', 'POST /api/orders -> create_order']);
    assert.deepStrictEqual(rs.calls, [], 'a file with only functions has no top-level calls');
  },

  async 'a port call that names several tables or record types joins none of them'() {
    const identities = buildIdentities({
      declarations: [{ name: 'ArticleRow' }, { name: 'Order' }],
      portCalls: [
        { tables: ['article', 'user', 'follow'], entities: ['ArticleRow'], endpoint: null },
        { tables: ['orders'], entities: ['Order'], endpoint: null },
        { tables: [], entities: ['Order'], endpoint: '/api/orders/:p' },
      ],
      routes: [{ path: '/api/orders' }],
    });
    assert.ok(!identities.same('type:ArticleRow', 'store:article') && !identities.same('store:article', 'store:user'), 'a join query joins nothing');
    assert.ok(identities.same('store:orders', 'endpoint:/api/orders/:p'), 'one table, one type, and one endpoint with the same type join');
    assert.ok(identities.find('endpoint:/api/orders') && identities.find('store:follow'));
  },

  async 'the identity keys of a codebase join a record type with its table and keep endpoints'() {
    for (const folder of ['cs', 'rs', 'js', 'py']) {
      const parts = await fixtureParts(folder);
      const { calls } = portsOf(parts);
      const context = portContext(parts);
      const routes = parts.flatMap((part) => part.functions.flatMap((fn) => [routeOf(fn, part.declarations), ...registrations(fn.calls, dataHolder(fn, bindersOf(fn, part.functions), context))].filter(Boolean)));
      const identities = buildIdentities({ declarations: parts.flatMap((part) => part.declarations), portCalls: calls, routes });
      assert.ok(identities.find('store:orders'), `${folder}: store:orders`);
      assert.ok(identities.find('endpoint:/api/orders') || identities.find('endpoint:/orders'), `${folder}: an orders endpoint`);
      if (folder === 'cs' || folder === 'rs') {
        assert.ok(identities.same('type:Order', 'store:orders'), `${folder}: Order is the orders table`);
        assert.ok(!identities.same('type:OrderDto', 'store:orders') && !identities.same('type:OrderView', 'store:orders'), `${folder}: a view of an order is other data`);
        assert.strictEqual(identities.entityByStem('CreateOrderRequest'), identities.find('store:orders'), `${folder}: a request stems to the order entity`);
      }
    }
  },

  async 'a path, a log message, a format string or a place to go to is not a URL called'() {
    const cases = [
      [javascript, 'text.js', "function logIt(id, file) {\n  console.log('/api/orders');\n  return path.join('/tmp', file);\n}\nfunction handler(req, res) { res.redirect('/login'); }\nfunction done(req, res) { return res.redirect('/home'); }\nfunction Nav() {\n  const navigate = useNavigate();\n  navigate('/orders');\n}\nasync function load(id) { return await apiClient.get(`/api/orders/${id}`); }\n"],
      [python, 'text.py', "def build(order_id):\n    print('/orders done')\n    logger.info(f'/orders/{order_id} loaded')\n    return os.path.join('/data', str(order_id))\n"],
      [csharp, 'Text.cs', 'class Paths {\n  string Build(int id) {\n    Console.WriteLine("/orders loaded");\n    app.UseSwaggerUI(x => x.SwaggerEndpoint("/swagger/v1/swagger.json", "v1"));\n    return string.Format("/orders/{0}", id);\n  }\n}\n'],
      [rust, 'text.rs', 'fn build(id: i64) -> String {\n    println!("/orders/{} loaded", id);\n    format!("/orders/{}", id)\n}\nasync fn get_remote(client: &reqwest::Client, id: i64) -> Result<Order, reqwest::Error> {\n    client.get(format!("https://api.example.com/orders/{}", id)).send().await?.json().await\n}\n'],
    ];
    const found = {};
    for (const [lang, file, source] of cases) {
      const part = await sourcePart(lang, file, source);
      const { ports, calls } = findPorts(part.functions, portContext([part]));
      found[file] = [[...ports.keys()], calls.filter((call) => call.class === 'http').map((call) => `${call.port} ${call.endpoint}`)];
    }
    assert.deepStrictEqual(found, {
      'text.js': [['apiClient'], ['apiClient /api/orders/:p']],
      'text.py': [[], []],
      'Text.cs': [[], []],
      'text.rs': [['Client'], ['Client https://api.example.com/orders/:p']],
    });
  },

  async 'only data records name the data a call moves'() {
    const cs = await sourcePart(csharp, 'Records.cs', [
      'public class Tag { public string Name { get; set; } }',
      'public class Query { public string Tag { get; set; } }',
      'public class Options { public string Issuer { get; set; } }',
      'public class Accessor(IHttpContextAccessor http) { public int? Id() => 1; public static Accessor Make() => null; }',
      'public class BaseContext : DbContext { public DbSet<Tag> Tags { get; set; } public void Seed() { } }',
      'public class SqlContext(DbContextOptions o) : BaseContext(o);',
      'static class Setup {',
      '  static bool Check(Query message) { return string.IsNullOrWhiteSpace(message.Tag); }',
      '  static void Add(IServiceCollection services) {',
      '    services.AddScoped<Accessor>();',
      '    services.Configure<Options>(o => o.Issuer = "x");',
      '    services.AddScoped<BaseContext>(sp => sp.GetRequiredService<SqlContext>());',
      '  }',
      '  static async Task<List<Tag>> All(BaseContext db) { return await db.Set<Tag>().ToListAsync(); }',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(cs.declarations.map((item) => [item.name, item.methods]), [['Tag', []], ['Query', []], ['Options', []], ['Accessor', ['Id']], ['BaseContext', ['Seed']], ['SqlContext', []], ['Setup', []]]);
    const csPorts = findPorts(cs.functions, portContext([cs]));
    assert.deepStrictEqual([...csPorts.ports.keys()], ['BaseContext']);
    assert.deepStrictEqual(csPorts.calls.map((call) => [call.name, call.class, call.entities, call.cardinality]), [['ToListAsync', 'store', ['Tag'], 'many']]);
    const py = await sourcePart(python, 'records.py', [
      'class Order(Base):',
      '    __tablename__ = "orders"',
      '    id = Column(Integer)',
      '    def __repr__(self):',
      '        return str(self.id)',
      '',
      'class OrderService:',
      '    def __init__(self, repo):',
      '        self.repo = repo',
      '    def load(self):',
      '        return self.repo',
      '    @staticmethod',
      '    def make():',
      '        return OrderService(None)',
      '',
      'def get_order(order_id) -> Optional[Order]:',
      '    order = session.query(Order).filter(Order.id == order_id).first()',
      '    return order',
      '',
      'def count_orders():',
      '    return session.query(Order).count()',
      '',
      'def wire(message):',
      '    container.register(OrderService)',
      '    return check(message.Order)',
      '',
    ].join('\n'));
    assert.deepStrictEqual(py.declarations.map((item) => [item.name, item.fields.map((field) => `${field.name}:${field.type}`), item.methods]), [['Order', ['id:null'], []], ['OrderService', [], ['load']]]);
    const pyPorts = findPorts(py.functions, portContext([py]));
    assert.deepStrictEqual([...pyPorts.ports.keys()], ['session']);
    assert.deepStrictEqual(pyPorts.calls.map((call) => [call.name, call.entities, call.cardinality]), [['first', ['Order'], 'one'], ['count', ['Order'], null]], 'a port call\'s own name does not decide how many records it gives');
    const js = await sourcePart(javascript, 'records.js', 'class OrderService { load() {} static make() {} }\nclass Order { id; total; }\nasync function wire(message) {\n  container.register(OrderService);\n  check(message.Order);\n  return getRepository(Order).findOne({ where: { id: 1 } });\n}\n');
    assert.deepStrictEqual(js.declarations.map((item) => [item.name, item.methods]), [['OrderService', ['load']], ['Order', []]]);
    const jsPorts = findPorts(js.functions, portContext([js]));
    assert.deepStrictEqual(jsPorts.calls.map((call) => [call.port, call.class, call.entities]), [['getRepository', 'store', ['Order']]]);
    const rs = await sourcePart(rust, 'records.rs', [
      'pub struct Timestamptz(pub OffsetDateTime);',
      'pub struct Order { pub id: i64 }',
      'impl Order { pub fn new(id: i64) -> Self { Order { id } } }',
      'pub struct Repo { pool: PgPool }',
      'impl Repo { pub fn pool(&self) -> &PgPool { &self.pool } }',
      'impl Display for Order { fn fmt(&self, f: &mut Formatter) -> Result { Ok(()) } }',
      'fn parse(text: &str) -> Result<Timestamptz, Error> {',
      '    OffsetDateTime::parse(text, &Rfc3339).map(Timestamptz)',
      '}',
      'async fn find(pool: &PgPool, id: i64) -> Result<Order, sqlx::Error> {',
      '    sqlx::query_as!(Order, "SELECT id FROM orders WHERE id = $1", id).fetch_one(pool).await',
      '}',
      'fn make() { registry.add::<Repo>(); }',
      '',
    ].join('\n'));
    assert.deepStrictEqual(rs.declarations.map((item) => [item.name, item.methods, item.bases]), [['Timestamptz', [], []], ['Order', [], ['Display']], ['Repo', ['pool'], []]]);
    const rsPorts = findPorts(rs.functions, portContext([rs]));
    assert.deepStrictEqual([...rsPorts.ports.keys()], ['sqlx']);
    assert.deepStrictEqual(rsPorts.calls.map((call) => [call.name, call.entities, call.cardinality]), [['fetch_one', ['Order'], 'one']]);
  },

  async 'a generic call that holds data in memory is not a store, but a handle or a located call named by a record is'() {
    const tsx = await sourcePart(javascript, 'hooks.tsx', 'interface Order { id: number; status: string }\nexport function OrdersPage() {\n  const [orders, setOrders] = useState<Order[]>([]);\n  const byId = new Map<number, Order>();\n  const ref = useRef<Order | null>(null);\n  const list = new Array<Order>();\n  const one = useMemo<Order>(() => pick(orders), [orders]);\n  return <div>{orders.length}</div>;\n}\nexport async function rows(db: Pool) {\n  return db.query<Order>(\'SELECT id, status FROM orders\');\n}\n');
    const tsPorts = findPorts(tsx.functions, portContext([tsx]));
    assert.deepStrictEqual([...tsPorts.ports.keys()], ['Pool']);
    assert.deepStrictEqual(tsPorts.calls.map((call) => [call.name, call.class, call.entities, call.tables]), [['query', 'store', ['Order'], ['orders']]], 'a call with a SQL text names the record it reads');
    const cs = await sourcePart(csharp, 'Lists.cs', [
      'public class Order { public int Id { get; set; } }',
      'public class AppDb : DbContext { public DbSet<Order> Orders { get; set; } }',
      'public class Builder {',
      '  private readonly AppDb _db;',
      '  public List<Order> Make() {',
      '    var list = new List<Order>();',
      '    var map = new Dictionary<int, Order>();',
      '    var empty = Enumerable.Empty<Order>();',
      '    var parsed = JsonSerializer.Deserialize<Order>(text);',
      '    return list;',
      '  }',
      '  public Task<List<Order>> All() => _db.Set<Order>().ToListAsync();',
      '}',
      '',
    ].join('\n'));
    const csPorts = findPorts(cs.functions, portContext([cs]));
    assert.deepStrictEqual([...csPorts.ports.keys()], ['AppDb']);
    assert.deepStrictEqual(csPorts.calls.map((call) => [call.name, call.class, call.certain, call.entities, call.tables]), [['ToListAsync', 'store', true, ['Order'], ['orders']]], 'Set<Order>() is a handle, and finds its table through the DbSet<Order> member');
    const rs = await sourcePart(rust, 'vecs.rs', 'pub struct Order { pub id: i64 }\nfn make() -> Vec<Order> {\n    let list = Vec::<Order>::new();\n    let parsed = serde_json::from_str::<Order>(text);\n    list\n}\n');
    assert.deepStrictEqual([...findPorts(rs.functions, portContext([rs])).ports.keys()], []);
  },

  async 'a record with methods keeps its entity and table keys, while a service holding collaborators is no record'() {
    const cs = await sourcePart(csharp, 'Rich.cs', [
      'public class Order { public int Id { get; set; } public string Status { get; set; } public void Close() { Status = "closed"; } }',
      'public class AppDb : DbContext { public DbSet<Order> Orders { get; set; } }',
      'public class OrderService {',
      '  private readonly AppDb _db;',
      '  private readonly HttpClient _http;',
      '  public async Task<List<Order>> All() { return await _db.Orders.ToListAsync(); }',
      '  public async Task<List<Order>> Typed() { return await _db.Set<Order>().ToListAsync(); }',
      '  public void Wire(IServiceProvider sp) { sp.GetRequiredService<OrderService>().Reset(); }',
      '}',
      '',
    ].join('\n'));
    const csCalls = findPorts(cs.functions, portContext([cs])).calls;
    assert.deepStrictEqual(csCalls.map((call) => [call.key.split('::').pop(), call.name, call.certain, call.tables, call.entities]), [
      ['OrderService.All', 'ToListAsync', true, ['orders'], ['Order']],
      ['OrderService.Typed', 'ToListAsync', true, ['orders'], ['Order']],
    ]);
    const py = await sourcePart(python, 'rich.py', 'class Order(Base):\n    __tablename__ = "orders"\n    id = Column(Integer)\n    status = Column(String)\n\n    def close(self):\n        self.status = "closed"\n\n\ndef all_orders(session):\n    return session.query(Order).all()\n');
    const pyCalls = findPorts(py.functions, portContext([py])).calls;
    assert.deepStrictEqual(pyCalls.map((call) => [call.name, call.class, call.certain, call.entities]), [['all', 'store', true, ['Order']]]);
    const rs = await sourcePart(rust, 'rich.rs', 'pub struct Order { pub id: i64, pub status: String }\nimpl Order {\n    pub fn close(&mut self) { self.status = String::from("closed"); }\n}\nasync fn list(pool: &PgPool) -> Result<Vec<Order>, sqlx::Error> {\n    sqlx::query_as::<_, Order>("SELECT id, status FROM orders").fetch_all(pool).await\n}\n');
    const rsCalls = findPorts(rs.functions, portContext([rs])).calls;
    assert.deepStrictEqual(rsCalls.map((call) => [call.name, call.tables, call.entities, call.cardinality]), [['fetch_all', ['orders'], ['Order'], 'many']]);
  },

  async 'a destructured name takes neither the type nor the shape of the whole value'() {
    const ts = await sourcePart(javascript, 'pick.tsx', 'interface Order { id: number; status: string }\nfunction pick(raw: unknown, { total }: Order) {\n  const { id, status } = raw as Order;\n  const [orders, setOrders] = useState<Order[]>([]);\n  const [first] = new Array<Order>();\n  const whole = raw as Order;\n  return { id, status, first, total };\n}\n');
    const pick = functionNamed(ts, 'pick');
    assert.deepStrictEqual(['total', 'id', 'status', 'orders', 'setOrders', 'first', 'whole'].map((name) => defOf(pick, name).type || null), [null, null, null, null, null, null, 'Order']);
    const py = await sourcePart(python, 'pick.py', 'def pick():\n    order_id, status = Order(id=1, status="x")\n    whole = Order(id=1, status="x")\n    return order_id\n');
    const pyPick = functionNamed(py, 'pick');
    assert.deepStrictEqual(['order_id', 'status'].map((name) => [defOf(pyPick, name).type || null, defOf(pyPick, name).shape || null]), [[null, null], [null, null]]);
    assert.deepStrictEqual([defOf(pyPick, 'whole').type, defOf(pyPick, 'whole').shape.fields], ['Order', ['id', 'status']]);
    const rs = await sourcePart(rust, 'pick.rs', 'pub struct Order { pub id: i64, pub status: String }\nfn pick(raw: Order, Order { id: other, .. }: Order) -> i64 {\n    let Order { id, status } = Order { id: 1, status: String::new() };\n    let (a, b): (Order, i64) = (raw, 2);\n    let whole = Order { id: 1, status: String::new() };\n    id\n}\n');
    const rsPick = functionNamed(rs, 'pick');
    assert.deepStrictEqual(['other', 'id', 'status', 'a', 'b'].map((name) => [defOf(rsPick, name).type || null, defOf(rsPick, name).shape || null]), [[null, null], [null, null], [null, null], [null, null], [null, null]]);
    assert.deepStrictEqual([defOf(rsPick, 'raw').type, defOf(rsPick, 'whole').type, defOf(rsPick, 'whole').shape.fields], ['Order', 'Order', ['id', 'status']]);
  },

  async 'a URL given to a call that something comes back from is port evidence whatever the call is named'() {
    const ts = await sourcePart(javascript, 'client.ts', "export function loadOrders() {\n  return apiFetch('/api/orders');\n}\nexport async function saveOrder(order: Order) {\n  const res = await api.send('/api/orders', { method: 'POST', body: JSON.stringify(order) });\n  return res.ok;\n}\n");
    const tsPorts = findPorts(ts.functions, portContext([ts]));
    assert.deepStrictEqual([...tsPorts.ports.values()].map((port) => [port.id, port.class, port.certain]), [['apiFetch', 'http', false], ['api', 'http', true]], 'a result only returned goes to the caller, so a call that names no HTTP method keeps only what its name says');
    assert.deepStrictEqual(tsPorts.calls.map((call) => [call.name, call.direction, call.verb, call.endpoint]), [['apiFetch', 'read', null, '/api/orders'], ['send', 'write', 'create', '/api/orders']]);
    const py = await sourcePart(python, 'remote.py', [
      'import httpx',
      'import requests',
      '',
      'class Order(BaseModel):',
      '    id: int',
      '    status: str',
      '',
      'def fetch_order(order_id: int) -> Order:',
      '    resp = requests.get(f"https://svc/orders/{order_id}")',
      '    return resp.json()',
      '',
      'def send_order(order: Order):',
      '    requests.post("https://svc/orders", json={"id": order.id, "status": order.status})',
      '',
      'def drop_order(order_id: int):',
      '    requests.delete(f"https://svc/orders/{order_id}")',
      '',
      'async def list_remote() -> List[Order]:',
      '    async with httpx.AsyncClient() as client:',
      '        resp = await client.get("https://svc/orders")',
      '    return resp.json()',
      '',
    ].join('\n'));
    const { ports, calls } = findPorts(py.functions, portContext([py]));
    assert.deepStrictEqual([...ports.values()].map((port) => [port.id, port.class, port.certain]), [['requests', 'http', true], ['remote.py::list_remote#client', 'http', true]]);
    assert.deepStrictEqual(calls.map((call) => [call.key.split('::').pop(), call.direction, call.verb, call.endpoint]), [
      ['fetch_order', 'read', null, 'https://svc/orders/:p'],
      ['send_order', 'write', 'create', 'https://svc/orders'],
      ['drop_order', 'write', 'delete', 'https://svc/orders/:p'],
      ['list_remote', 'read', null, 'https://svc/orders'],
    ], 'a dropped result keeps its endpoint on a port other calls show is I/O');
  },

  async 'a result returned wrapped, like Ok(rows), has the function\'s return type'() {
    const rs = await sourcePart(rust, 'wrapped.rs', [
      'pub struct Order { pub id: i64 }',
      'pub async fn list(pool: &PgPool) -> Result<Vec<Order>, sqlx::Error> {',
      '    let rows = sqlx::query_as::<_, Order>("SELECT id FROM orders").fetch_all(pool).await?;',
      '    Ok(rows)',
      '}',
      'pub async fn view(pool: &PgPool) -> Result<Json<Vec<Order>>, AppError> {',
      '    Ok(Json(sqlx::query_as::<_, Order>("SELECT id FROM orders").fetch_all(pool).await?))',
      '}',
      'pub async fn find(pool: &PgPool) -> Result<Option<Order>, sqlx::Error> {',
      '    let row = sqlx::query_as::<_, Order>("SELECT id FROM orders LIMIT 1").fetch_one(pool).await?;',
      '    Ok(Some(row))',
      '}',
      'pub async fn count(pool: &PgPool) -> Result<Vec<Order>, sqlx::Error> {',
      '    let rows = sqlx::query_as::<_, Order>("SELECT id FROM orders").fetch_all(pool).await?;',
      '    Ok(summarize(rows))',
      '}',
      '',
    ].join('\n'));
    const { calls } = findPorts(rs.functions, portContext([rs]));
    assert.deepStrictEqual(calls.map((call) => [call.key.split('::').pop(), call.name, call.cardinality]), [['list', 'fetch_all', 'many'], ['view', 'fetch_all', 'many'], ['find', 'fetch_one', 'one'], ['count', 'fetch_all', null]], 'a call that is no wrapper hides what is returned');
  },

  async 'cache and queue ports are found in every language'() {
    const cases = [
      [javascript, 'events.ts', 'interface Order { id: number }\nexport class OrderEvents {\n  constructor(private readonly cache: RedisCache, private readonly queue: JobQueue) {}\n  async remember(order: Order) { await this.cache.set(`order:${order.id}`, order); }\n  async recall(id: number) { const hit = await this.cache.get(`order:${id}`); return hit; }\n  async announce(order: Order) { await this.queue.publish(\'orders.created\', order); }\n}\n'],
      [python, 'events.py', 'class Order(BaseModel):\n    id: int\n\nasync def remember(cache, order: Order):\n    await cache.set(f"order:{order.id}", order)\n\nasync def recall(cache, order_id: int):\n    hit = await cache.get(f"order:{order_id}")\n    return hit\n\nasync def announce(order_queue, order: Order):\n    await order_queue.put(order)\n'],
      [csharp, 'Events.cs', 'public class Order { public int Id { get; set; } public string Status { get; set; } }\npublic class OrderEvents {\n  private readonly IDistributedCache _cache;\n  private readonly IMessageQueue _queue;\n  public async Task Remember(Order order) { await _cache.SetStringAsync($"order:{order.Id}", order.Status); }\n  public async Task<string> Recall(int id) { var hit = await _cache.GetStringAsync($"order:{id}"); return hit; }\n  public async Task Announce(Order order) { await _queue.SendAsync(order); }\n}\n'],
      [rust, 'events.rs', 'pub struct Order { pub id: i64 }\npub async fn remember(cache: &RedisCache, order: &Order) -> Result<(), Error> {\n    cache.set(format!("order:{}", order.id), order).await?;\n    Ok(())\n}\npub async fn recall(cache: &RedisCache, id: i64) -> Result<String, Error> {\n    let hit = cache.get(format!("order:{}", id)).await?;\n    Ok(hit)\n}\npub async fn announce(job_queue: &JobQueue, order: Order) -> Result<(), Error> {\n    job_queue.push(order).await?;\n    Ok(())\n}\n'],
    ];
    for (const [lang, file, source] of cases) {
      const part = await sourcePart(lang, file, source);
      const { ports, calls } = findPorts(part.functions, portContext([part]));
      const expected = lang === python ? [['cache', true], ['cache', true], ['queue', true]] : [['cache', true], ['queue', true]];
      assert.deepStrictEqual([...ports.values()].map((port) => [port.class, port.certain]), expected, `${lang.name} ports: an untyped parameter is a root of its own function only`);
      assert.deepStrictEqual(calls.map((call) => [call.class, call.direction]), [['cache', 'write'], ['cache', 'read'], ['queue', 'write']], `${lang.name} calls`);
    }
  },

  async 'a rust turbofish method keeps the chain before it, its record and its cardinality'() {
    const rs = await sourcePart(rust, 'fish.rs', [
      'pub struct Order { pub id: i64 }',
      'pub async fn one(client: &reqwest::Client, id: i64) -> Result<Order, reqwest::Error> {',
      '    let order = client.get(format!("https://x.example/orders/{}", id)).send().await?.json::<Order>().await?;',
      '    Ok(order)',
      '}',
      'pub async fn many(client: &reqwest::Client) -> Result<Vec<Order>, reqwest::Error> {',
      '    let list = client.get("https://x.example/orders").send().await?.json::<Vec<Order>>().await?;',
      '    Ok(list)',
      '}',
      'pub async fn plain(client: &reqwest::Client) -> Result<Vec<Order>, reqwest::Error> {',
      '    let list: Vec<Order> = client.get("https://x.example/orders").send().await?.json().await?;',
      '    Ok(list)',
      '}',
      'pub async fn held(client: &reqwest::Client) -> Result<Vec<Order>, reqwest::Error> {',
      '    let resp = client.get("https://x.example/orders").send().await?;',
      '    let list = resp.json::<Vec<Order>>().await?;',
      '    Ok(list)',
      '}',
      'pub async fn by_url(client: &reqwest::Client, url: &str) -> Result<Vec<Order>, reqwest::Error> {',
      '    let orders = client.get(url).send().await?.json::<Vec<Order>>().await?;',
      '    Ok(orders)',
      '}',
      'pub async fn walk(client: &reqwest::Client, url: &str) -> Result<(), reqwest::Error> {',
      '    let orders = client.get(url).send().await?.json::<Vec<Order>>().await?;',
      '    for order in orders.iter() { show(order); }',
      '    Ok(())',
      '}',
      '',
    ].join('\n'));
    const bySend = callsNamed(functionNamed(rs, 'by_url'), 'send')[0];
    const byJson = callsNamed(functionNamed(rs, 'by_url'), 'json')[0];
    assert.deepStrictEqual([bySend.use, bySend.into], ['receiver:method', { pos: byJson.call.pos, end: byJson.call.end, argIndex: -1 }], 'the call before a turbofish method on a URL variable goes into it');
    const send = callsNamed(functionNamed(rs, 'many'), 'send')[0];
    const json = callsNamed(functionNamed(rs, 'many'), 'json')[0];
    assert.deepStrictEqual([send.use, send.field, send.into], ['receiver:method', undefined, { pos: json.call.pos, end: json.call.end, argIndex: -1 }]);
    const resp = (functionNamed(rs, 'held').events.get('resp') || []).find((event) => event.kind === 'use');
    assert.deepStrictEqual([resp.field, resp.call && resp.call.name, resp.call && resp.call.argIndex], [undefined, 'json', -1]);
    const { calls } = findPorts(rs.functions, portContext([rs]));
    assert.deepStrictEqual(calls.filter((call) => call.port === 'Client').map((call) => [call.key.split('::').pop(), call.name, call.class, call.entities, call.cardinality]), [
      ['one', 'json', 'http', ['Order'], 'one'],
      ['many', 'json', 'http', ['Order'], 'many'],
      ['plain', 'json', 'http', [], 'many'],
      ['held', 'send', 'http', [], 'many'],
      ['by_url', 'json', 'http', ['Order'], 'many'],
      ['walk', 'json', 'http', ['Order'], 'many'],
    ], 'a turbofish method called on a variable is no field read of it, its record is kept without making the client a store, and the body it reads tells how many');
  },

  async 'SQL with values put into it is SQL in every language, and only the call that runs it is a port call'() {
    const cases = [
      [javascript, 'q.ts', 'export async function byStatus(s: string) {\n  const rows = await db.query(`SELECT * FROM orders WHERE status = ${s}`);\n  return rows;\n}\nexport async function byYear(y: number) {\n  return db.query(`SELECT * FROM orders_${y}`);\n}\nexport async function drop(id: number) {\n  await db.execute(`DELETE FROM orders WHERE id = ${id}`);\n}\n'],
      [csharp, 'Q.cs', 'public class Repo {\n  private readonly IDbConnection _conn;\n  public async Task<IEnumerable<Order>> ByStatus(string s) {\n    return await _conn.QueryAsync<Order>($"SELECT * FROM Orders WHERE Status = \'{s}\'");\n  }\n  public async Task<IEnumerable<Order>> ByYear(int y) {\n    return await _conn.QueryAsync<Order>($"SELECT * FROM Orders_{y}");\n  }\n  public async Task Drop(int id) {\n    await _conn.ExecuteAsync($@"DELETE FROM Orders WHERE Id = {id}");\n  }\n}\n'],
      [python, 'q.py', 'def by_status(conn, s):\n    return conn.execute(f"SELECT * FROM orders WHERE status = \'{s}\'").fetchall()\n\ndef by_year(conn, y):\n    return conn.execute(f"SELECT * FROM orders_{y}").fetchall()\n\ndef drop(conn, order_id):\n    conn.execute(f"DELETE FROM orders WHERE id = {order_id}")\n'],
      [rust, 'q.rs', 'pub async fn by_status(pool: &PgPool, s: &str) -> Result<Vec<PgRow>, sqlx::Error> {\n    sqlx::query(&format!("SELECT * FROM orders WHERE status = \'{}\'", s)).fetch_all(pool).await\n}\npub async fn by_year(pool: &PgPool, y: i64) -> Result<Vec<PgRow>, sqlx::Error> {\n    sqlx::query(&format!("SELECT * FROM orders_{}", y)).fetch_all(pool).await\n}\npub async fn drop(pool: &PgPool, id: i64) -> Result<(), sqlx::Error> {\n    sqlx::query(&format!("DELETE FROM orders WHERE id = {}", id)).execute(pool).await?;\n    Ok(())\n}\n'],
    ];
    for (const [lang, file, source] of cases) {
      const part = await sourcePart(lang, file, source);
      const { calls } = findPorts(part.functions, portContext([part]));
      assert.deepStrictEqual(calls.map((call) => [call.class, call.evidence.includes('sql'), call.direction, call.verb, call.by, call.tables]), [
        ['store', true, 'read', null, 'sql', ['orders']],
        ['store', true, 'read', null, 'sql', []],
        ['store', true, 'write', 'delete', 'sql', ['orders']],
      ], `${lang.name}: values put into SQL are parameters, and a value put right after a name is part of the name, so it is no table`);
    }
  },

  async 'a generic call\'s type argument does not decide how many records a variable holds'() {
    const ts = await sourcePart(javascript, 'g.ts', 'interface Order { id: number }\nexport async function list(): Promise<Order[]> {\n  const rows = await db.query<Order>(\'SELECT * FROM orders\');\n  return rows;\n}\nexport async function direct(): Promise<Order[]> {\n  return db.query<Order>(\'SELECT * FROM orders\');\n}\nexport async function one(id: number): Promise<Order> {\n  const row = await db.query<Order>(\'SELECT * FROM orders WHERE id = $1\', [id]);\n  return row;\n}\n');
    const cs = await sourcePart(csharp, 'G.cs', 'public class Order { public int Id { get; set; } }\npublic class Repo {\n  private readonly IDbConnection _conn;\n  public async Task<IEnumerable<Order>> All() {\n    var rows = await _conn.QueryAsync<Order>("SELECT * FROM Orders");\n    return rows;\n  }\n  public async Task<IEnumerable<Order>> Direct() {\n    return await _conn.QueryAsync<Order>("SELECT * FROM Orders");\n  }\n  public async Task<Order> One(int id) {\n    var row = await _conn.QuerySingleAsync<Order>("SELECT * FROM Orders WHERE Id = @id", new { id });\n    return row;\n  }\n}\n');
    for (const part of [ts, cs]) {
      const { calls } = findPorts(part.functions, portContext([part]));
      assert.deepStrictEqual(calls.map((call) => [call.key.split('::').pop().split('.').pop(), call.cardinality, call.entities]), [[part === ts ? 'list' : 'All', 'many', ['Order']], [part === ts ? 'direct' : 'Direct', 'many', ['Order']], [part === ts ? 'one' : 'One', 'one', ['Order']]], part.file);
    }
    assert.strictEqual(defOf(functionNamed(ts, 'list'), 'rows').type, undefined, 'the type argument is the entity, not the type of rows');
    assert.strictEqual(defOf(functionNamed(cs, 'Repo.All'), 'rows').type, undefined, 'the type argument is the entity, not the type of rows');
    const rs = await sourcePart(rust, 'g.rs', 'pub struct Order { pub id: i64 }\npub async fn all(pool: &PgPool) -> Result<Vec<Order>, sqlx::Error> {\n    let rows = sqlx::query_as::<_, Order>("SELECT id FROM orders").fetch_all(pool).await?;\n    Ok(rows)\n}\n');
    assert.strictEqual(defOf(functionNamed(rs, 'all'), 'rows').type, undefined, 'a turbofish type argument is not the type of rows');
    assert.deepStrictEqual(findPorts(rs.functions, portContext([rs])).calls.map((call) => [call.cardinality, call.entities]), [['many', ['Order']]]);
  },

  async 'an imported module is one port across files, while a bound root stays in its file'() {
    const parts = [];
    for (const [file, source] of [
      ['x.py', 'import requests\ndef a(oid):\n    return requests.get(f"https://x.example/orders/{oid}").json()\n'],
      ['y.py', 'import requests\ndef b(url, data):\n    r = requests.post(url, json=data)\n    return r.json()\n'],
      ['w.py', 'import requests as rq\ndef e(url):\n    rq.delete(url)\n'],
      ['z.py', 'def c(conn):\n    return conn.execute("SELECT * FROM orders").fetchall()\ndef d(url):\n    s = connect()\n    return s.get(url).json()\n'],
      ['m1.py', 'client = make_client()\ndef f(key):\n    return client.get(f"https://x.example/{key}").json()\n'],
      ['m2.py', 'client = make_client()\ndef g(key):\n    return client.get(key)\n'],
    ]) parts.push(await sourcePart(python, file, source));
    assert.deepStrictEqual(parts.find((part) => part.file === 'w.py').bindings, [{ name: 'rq', module: 'requests', member: null }, { name: 'e', module: null, member: null }]);
    const { ports, calls } = portsOf(parts);
    assert.deepStrictEqual([...ports.values()].map((port) => [port.id, port.certain]).sort(), [['m1.py#client', true], ['m2.py#client', false], ['requests', true], ['z.py::c#conn', true]], 'a module-level value is known in its own file only, so the URL in m1.py is no evidence for m2.py');
    assert.deepStrictEqual(calls.filter((call) => call.certain).map((call) => [call.key, call.port, call.class, call.direction, call.verb]), [
      ['x.py::a', 'requests', 'http', 'read', null],
      ['y.py::b', 'requests', 'http', 'write', 'create'],
      ['w.py::e', 'requests', 'http', 'write', 'delete'],
      ['z.py::c', 'z.py::c#conn', 'store', 'read', null],
      ['m1.py::f', 'm1.py#client', 'http', 'read', null],
    ]);
    const js = [];
    for (const [file, source] of [
      ['web/a/orders.ts', "import api from '../http/client';\nexport async function list() {\n  const res = await api.get('/api/orders');\n  return res.data;\n}\n"],
      ['web/b/save.ts', "import client from '../http/client.ts';\nimport { post as send } from 'axios';\nexport function save(order) {\n  client.put(`/api/orders/${order.id}`, order);\n  return send('/api/audit', order);\n}\n"],
      ['web/c/other.js', "const api = createApi();\nexport function ping() { api.get('/ping'); }\n"],
    ]) js.push(await sourcePart(javascript, file, source));
    const jsPorts = portsOf(js);
    assert.deepStrictEqual([...jsPorts.ports.values()].map((port) => [port.id, port.certain]).sort(), [['axios#post', true], ['web/c/other.js#api', false], ['web/http/client', true]], 'a module-level api in another file is not the imported one');
    assert.deepStrictEqual(jsPorts.calls.filter((call) => call.certain).map((call) => [call.key, call.port]), [
      ['web/a/orders.ts::list', 'web/http/client'],
      ['web/b/save.ts::save', 'web/http/client'],
      ['web/b/save.ts::save', 'axios#post'],
    ], 'one module imported under two names, with and without its extension, is one port');
    const rs = [];
    for (const [file, source] of [
      ['src/a.rs', 'use reqwest as rq;\npub async fn a() -> Result<String, rq::Error> {\n    rq::get("https://x.example/orders").await?.text().await\n}\n'],
      ['src/b.rs', 'use reqwest;\npub async fn b(url: &str) -> Result<String, reqwest::Error> {\n    reqwest::get(url).await?.text().await\n}\n'],
    ]) rs.push(await sourcePart(rust, file, source));
    assert.deepStrictEqual(portsOf(rs).calls.map((call) => [call.key, call.port, call.class]), [['src/a.rs::a', 'reqwest', 'http'], ['src/b.rs::b', 'reqwest', 'http']]);
  },

  async 'a module-level value is one port in the file that defines it and in every file that imports it'() {
    const sources = [
      [javascript, 'svc/db.js', "const { Pool } = require('pg');\nconst pool = new Pool();\nasync function ping() {\n  const { rows } = await pool.query('SELECT 1 AS ok FROM health');\n  return rows;\n}\nmodule.exports = { pool, ping };\n"],
      [javascript, 'svc/orders.js', "const { pool } = require('./db');\nasync function countOrders() {\n  const { rows } = await pool.query('SELECT count(*) FROM orders');\n  return rows;\n}\n"],
      [javascript, 'svc/all.ts', "import * as db from './db';\nexport async function total() {\n  return db.pool.query('SELECT count(*) FROM users');\n}\n"],
      [javascript, 'svc/client.ts', "import axios from 'axios';\nconst api = axios.create({ baseURL: '/api' });\nexport async function health() {\n  return api.get('/health');\n}\nexport default api;\n"],
      [javascript, 'svc/users.ts', "import api from './client';\nexport async function users() {\n  const res = await api.get('/users');\n  return res.data;\n}\n"],
      [javascript, 'svc/conn.js', "const pool = require('./pool');\nasync function names() {\n  const { rows } = await pool.query('SELECT name FROM customers');\n  return rows;\n}\n"],
      [javascript, 'svc/pool.js', "const { Pool } = require('pg');\nconst shared = new Pool();\nasync function ok() {\n  await shared.query('SELECT 1 FROM health');\n}\nmodule.exports = shared;\n"],
      [python, 'src/app/db.py', 'import httpx\n\nclient = httpx.Client(base_url="https://api.example.com")\n\ndef ping():\n    return client.get("/health").json()\n'],
      [python, 'src/app/orders.py', 'from app.db import client\n\ndef list_orders():\n    return client.get("/orders").json()\n'],
      [python, 'src/app/users.py', 'from .db import client as http\n\ndef users():\n    return http.get("/users").json()\n'],
      [rust, 'src/db.rs', 'pub static CLIENT: Lazy<reqwest::Client> = Lazy::new(reqwest::Client::new);\npub async fn ping() -> reqwest::Result<String> {\n    CLIENT.get("https://x.example/health").send().await?.text().await\n}\n'],
      [rust, 'src/orders.rs', 'use crate::db::CLIENT;\npub async fn orders() -> reqwest::Result<String> {\n    CLIENT.get("https://x.example/orders").send().await?.text().await\n}\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const { calls } = portsOf(parts);
    const byKey = Object.fromEntries(calls.map((call) => [call.key, call.port]));
    assert.deepStrictEqual(byKey, {
      'svc/db.js::ping': 'svc/db.js#pool',
      'svc/orders.js::countOrders': 'svc/db.js#pool',
      'svc/all.ts::total': 'svc/db.js#pool',
      'svc/client.ts::health': 'svc/client.ts#api',
      'svc/users.ts::users': 'svc/client.ts#api',
      'svc/conn.js::names': 'svc/pool.js#shared',
      'svc/pool.js::ok': 'svc/pool.js#shared',
      'src/app/db.py::ping': 'src/app/db.py#client',
      'src/app/orders.py::list_orders': 'src/app/db.py#client',
      'src/app/users.py::users': 'src/app/db.py#client',
      'src/db.rs::ping': 'src/db.rs#CLIENT',
      'src/orders.rs::orders': 'src/db.rs#CLIENT',
    }, 'named, namespace and default imports, absolute and relative Python imports and Rust crate paths all reach the defining file');
    assert.deepStrictEqual(['svc/db.js', 'svc/client/index.ts', 'app/db/__init__.py', 'app/db.py', 'src/db/mod.rs', 'crates/x/src/lib.rs', 'build.rs'].map((file) => languageOf(file).moduleOf(file)), ['svc/db', 'svc/client', 'app.db', 'app.db', 'crate::db', 'crate', null]);
    assert.strictEqual(csharp.moduleOf('Api/Db.cs'), null, 'C# binds no names by module');
  },

  async 'a variable or parameter is a root of its own function, and what an awaited call gave back is no port'() {
    const js = await sourcePart(javascript, 'routes.js', [
      "const express = require('express');",
      'const router = express.Router();',
      'async function weather(city) {',
      '  const res = await fetch(`https://api.weather.com/v1/${city}`);',
      '  const body = await res.json();',
      '  return body;',
      '}',
      'async function names(pool) {',
      '  const conn = await pool.connect();',
      "  const { rows } = await conn.query('SELECT name FROM customers');",
      '  conn.release();',
      '  return rows;',
      '}',
      "router.get('/weather/:city', async (req, res) => {",
      '  const w = await weather(req.params.city);',
      '  res.json(w);',
      '});',
      "router.delete('/cache', (req, res) => {",
      '  res.status(204).send();',
      '});',
      '',
    ].join('\n'));
    const jsPorts = findPorts(js.functions, portContext([js]));
    assert.deepStrictEqual(jsPorts.calls.map((call) => [call.key, call.name, call.port, call.class]), [
      ['routes.js::weather', 'fetch', 'fetch', 'http'],
      ['routes.js::names', 'connect', 'routes.js::names#pool', 'unknown'],
      ['routes.js::names', 'query', 'routes.js::names#conn', 'store'],
    ], 'res.json() on a fetch response is no port call, the handlers\' res is another root, and a connection a pool handed out keeps its SQL');
    const cs = await sourcePart(csharp, 'RatesController.cs', [
      'public class RatesController : ControllerBase {',
      '  private readonly HttpClient _http;',
      '  public async Task<RateDto> Rates() {',
      '    var response = await _http.GetAsync("https://api.rates.com/latest");',
      '    response.EnsureSuccessStatusCode();',
      '    return await response.Content.ReadFromJsonAsync<RateDto>();',
      '  }',
      '  public IActionResult Echo(string response) {',
      '    return Ok(response.Trim());',
      '  }',
      '}',
      'public record RateDto(decimal Rate);',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(cs.functions, portContext([cs])).calls.map((call) => [call.name, call.port]), [['GetAsync', 'HttpClient']]);
    const py = await sourcePart(python, 'remote.py', [
      'import requests',
      '',
      'def fetch_order():',
      '    r = requests.get("https://svc/orders")',
      '    r.raise_for_status()',
      '    return r.json()',
      '',
      'def count(session):',
      '    return session.execute("SELECT count(*) FROM orders").scalar()',
      '',
      'def done(session):',
      '    session.close()',
      '',
    ].join('\n'));
    const pyPorts = findPorts(py.functions, portContext([py]));
    assert.deepStrictEqual(pyPorts.calls.map((call) => [call.key, call.name, call.port, call.certain]), [
      ['remote.py::fetch_order', 'requests.get', 'requests', true],
      ['remote.py::count', 'scalar', 'remote.py::count#session', true],
      ['remote.py::done', 'close', 'remote.py::done#session', false],
    ], 'a response a call gave back is no port, and a parameter of the same name in another function shares no evidence');
    const rs = await sourcePart(rust, 'held.rs', [
      'pub struct Order { pub id: i64 }',
      'pub async fn held(client: &reqwest::Client) -> Result<Vec<Order>, reqwest::Error> {',
      '    let resp = client.get("https://x.example/orders").send().await?;',
      '    resp.error_for_status_ref()?;',
      '    let list = resp.json::<Vec<Order>>().await?;',
      '    Ok(list)',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(rs.functions, portContext([rs])).calls.map((call) => [call.name, call.port]), [['send', 'Client']]);
  },

  async 'a field read decides how many records only when it is iterated or the record declares it'() {
    const js = await sourcePart(javascript, 'repo.ts', [
      "import axios from 'axios';",
      'interface Order { id: number; total: number }',
      'export async function allOrders() {',
      "  const result = await pool.query('SELECT * FROM orders');",
      '  return result.rows;',
      '}',
      'export async function remote() {',
      "  const response = await axios.get('https://erp.example.com/orders');",
      '  return response.data;',
      '}',
      'export async function remoteIds() {',
      "  const response = await axios.get('https://erp.example.com/orders');",
      '  return response.data.map((o) => o.id);',
      '}',
      'export async function into(store) {',
      "  const res = await axios.get<Order[]>('/api/orders');",
      '  store.set(res.data);',
      '}',
      'export async function names() {',
      "  const result = await pool.query('SELECT * FROM customers');",
      '  const out = [];',
      '  for (const row of result.rows) out.push(row.name);',
      '  return out;',
      '}',
      'export async function direct() {',
      "  return (await pool.query('SELECT * FROM users')).rows.map((r) => r.id);",
      '}',
      'export async function total(id: number) {',
      "  const order = await pool.query<Order>('SELECT * FROM orders WHERE id = $1', [id]);",
      '  return order.total;',
      '}',
      '',
    ].join('\n'));
    const jsCalls = findPorts(js.functions, portContext([js])).calls;
    assert.deepStrictEqual(jsCalls.filter((call) => call.certain).map((call) => [call.key.split('::').pop(), call.cardinality]), [
      ['allOrders', null], ['remote', null], ['remoteIds', 'many'], ['into', 'many'], ['names', 'many'], ['direct', 'many'], ['total', 'one'],
    ]);
    const py = await sourcePart(python, 'items.py', [
      'import httpx',
      '',
      'async def names():',
      '    response = await httpx.get("https://x.example.com/orders")',
      '    return len(response.items)',
      '',
      'async def first():',
      '    response = await httpx.get("https://x.example.com/orders")',
      '    return response.items',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(py.functions, portContext([py])).calls.map((call) => call.cardinality), ['many', null]);
    const cs = await sourcePart(csharp, 'Remote.cs', [
      'public class OrderDto { public int Id { get; set; } }',
      'public class Remote {',
      '  private readonly HttpClient _http;',
      '  public async Task<int> Count() {',
      '    var orders = await _http.GetFromJsonAsync<List<OrderDto>>("https://x.example.com/orders");',
      '    return orders.Count;',
      '  }',
      '  public async Task<int> One() {',
      '    var order = await _http.GetFromJsonAsync<OrderDto>("https://x.example.com/orders/1");',
      '    return order.Id;',
      '  }',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(cs.functions, portContext([cs])).calls.map((call) => call.cardinality), ['many', 'one']);
  },

  async 'configured ports are custom in every language, and child processes are process ports'() {
    const cases = [
      [javascript, 'bus.js', "const { publish } = require('@acme/bus');\nfunction announce(order) {\n  publish('orders.created', order);\n}\n", 'publish'],
      [python, 'bus.py', 'from acme_bus import publish\n\ndef announce(order):\n    publish("orders.created", order)\n', 'publish'],
      [csharp, 'Bus.cs', 'public class Announcer {\n  private readonly IEventBus _bus;\n  public void Announce(Order order) { _bus.Publish("orders.created", order); }\n}\n', 'Publish'],
      [rust, 'bus.rs', 'pub fn announce(order: &Order) {\n    acme_bus::publish("orders.created", order);\n}\n', 'publish'],
    ];
    for (const [lang, file, source, name] of cases) {
      const part = await sourcePart(lang, file, source);
      const context = { ...portContext([part]), ports: ['@acme/bus', 'acme_bus', 'IEventBus'] };
      const { ports, calls } = findPorts(part.functions, context);
      assert.deepStrictEqual([...ports.values()].map((port) => [port.class, port.certain, port.evidence.includes('config')]), [['custom', true, true]], `${lang.name} ports`);
      assert.deepStrictEqual(calls.map((call) => [call.name, call.class]), [[name, 'custom']], `${lang.name} calls`);
      assert.deepStrictEqual([...findPorts(part.functions, portContext([part])).ports.keys()], [], `${lang.name}: without the configuration it is no port`);
    }
    const processes = [
      [javascript, 'run.js', "const { execSync } = require('child_process');\nconst cp = require('child_process');\nfunction build(dir) {\n  return execSync('npm run build', { cwd: dir });\n}\nfunction start(dir) {\n  return cp.spawn('npm', ['start'], { cwd: dir });\n}\n", [['execSync', 'child_process'], ['spawn', 'child_process']]],
      [csharp, 'Runner.cs', 'public class Runner {\n  public void Build(string dir) {\n    var info = new ProcessStartInfo("dotnet", "build") { WorkingDirectory = dir };\n    using var process = Process.Start(info);\n    process.WaitForExit();\n  }\n}\n', [['Start', 'Process']]],
    ];
    for (const [lang, file, source, expected] of processes) {
      const part = await sourcePart(lang, file, source);
      const { ports, calls } = findPorts(part.functions, portContext([part]));
      assert.deepStrictEqual([...ports.values()].map((port) => [port.id, port.class, port.certain]), [[expected[0][1], 'process', true]], `${lang.name} process port`);
      assert.deepStrictEqual(calls.map((call) => [call.name, call.port]), expected, `${lang.name} process calls`);
    }
  },

  async 'each language lists the names a file binds, with the module of each import'() {
    const cases = [
      [python, 'app/routers/b1.py', 'import requests as rq\nfrom subprocess import run\nfrom .db import session\nfrom ..x import y as z\nimport a.b\nCLIENT = 1\ndef f(): pass\nclass C: pass\n', [
        ['rq', 'requests', null], ['run', 'subprocess', 'run'], ['session', 'app.routers.db', 'session'], ['z', 'app.x', 'y'], ['a', 'a', null], ['CLIENT', null, null], ['f', null, null], ['C', null, null],
      ]],
      [javascript, 'p/q/b2.js', "import a, { b as c } from './m';\nconst d = require('e');\nconst { f, g: h } = require('../i');\nconst j = require('k').l;\nlet x = 1;\nfunction y() {}\n", [
        ['a', 'p/q/m', null], ['c', 'p/q/m', 'b'], ['d', 'e', null], ['f', 'p/i', 'f'], ['h', 'p/i', 'g'], ['j', 'k', 'l'], ['x', null, null], ['y', null, null],
      ]],
      [rust, 'src/b3.rs', 'use std::io::{self, Read as R};\nuse crate::db;\nuse a::b::*;\nstatic POOL: i32 = 1;\nfn main() {}\n', [
        ['io', 'std', 'io'], ['R', 'std::io', 'Read'], ['db', 'crate', 'db'], ['POOL', null, null], ['main', null, null],
      ]],
      [csharp, 'B4.cs', 'using System;\nusing Db = Dapper.SqlMapper;\nnamespace N { using H = System.Net.Http.HttpClient; class X {} }\n', [
        ['Db', 'Dapper.SqlMapper', null], ['H', 'System.Net.Http.HttpClient', null],
      ]],
    ];
    for (const [lang, file, source, expected] of cases) {
      const part = await sourcePart(lang, file, source);
      assert.deepStrictEqual(part.bindings.map((item) => [item.name, item.module, item.member]), expected, lang.name);
    }
  },

  async 'a duplication-only fingerprint reads no types, declarations, bindings, shapes or strings'() {
    const cases = [
      [javascript, 'd.ts', 'interface A { a: number }\nfunction f(a: A) { return g({ a: 1 }, `/x/${a}`); }\n'],
      [python, 'd.py', 'class A:\n    a: int\n\ndef f(a: A):\n    return g({"a": 1}, f"/x/{a}")\n'],
      [csharp, 'D.cs', 'class A { int F(A a) { return G(new { a = 1 }, $"/x/{a}"); } }'],
      [rust, 'd.rs', 'struct A { a: i64 }\nfn f(a: A) -> i64 {\n    g(A { a: 1 }, format!("/x/{}", a))\n}\n'],
    ];
    for (const [lang, file, source] of cases) {
      await prepare([file]);
      let read = 0;
      const count = (method) => (...args) => {
        read += 1;
        return lang[method](...args);
      };
      const counting = { ...lang, typeOf: count('typeOf'), declarations: count('declarations'), bindings: count('bindings'), literalShape: count('literalShape'), stringParts: count('stringParts') };
      const part = fingerprint(counting, file, source, new Map());
      assert.strictEqual(part.flow, null, lang.name);
      assert.strictEqual(read, 0, `${lang.name}: no consistency reads`);
    }
  },

  async 'a SQL text or URL kept in a variable or const is read where the call is made, in every language'() {
    const py = await sourcePart(python, 'repo.py', [
      'import sqlite3',
      '',
      'def users_by_name(name):',
      '    conn = sqlite3.connect("app.db")',
      '    sql = "SELECT id, name FROM users WHERE name = ?"',
      '    rows = conn.execute(sql, (name,)).fetchall()',
      '    return rows',
      '',
    ].join('\n'));
    assert.deepStrictEqual(defOf(functionNamed(py, 'users_by_name'), 'sql').parts, [{ text: 'SELECT id, name FROM users WHERE name = ?' }]);
    const pyCalls = findPorts(py.functions, portContext([py])).calls;
    assert.deepStrictEqual(pyCalls.map((call) => [call.name, call.class, call.direction, call.by, call.tables, call.evidence]), [['fetchall', 'store', 'read', 'sql', ['users'], ['sql']]]);
    const cs = await sourcePart(csharp, 'Repo.cs', [
      'public class Order { public int Id { get; set; } public string Status { get; set; } }',
      'public class OrderRepository {',
      '  private readonly IDbConnection _conn;',
      '  public async Task<IEnumerable<Order>> All() {',
      '    const string sql = "SELECT Id, Status FROM Orders";',
      '    return await _conn.QueryAsync<Order>(sql);',
      '  }',
      '  public async Task Insert(Order order) {',
      '    var sql = "INSERT INTO Orders (Status) VALUES (@Status)";',
      '    await _conn.ExecuteAsync(sql, order);',
      '  }',
      '  public async Task Grow(Order order) {',
      '    var sql = "SELECT Id FROM Orders";',
      '    sql += " WHERE Id = 1";',
      '    sql = "DELETE FROM Orders";',
      '    await _conn.ExecuteAsync(sql);',
      '  }',
      '}',
      '',
    ].join('\n'));
    const csCalls = findPorts(cs.functions, portContext([cs])).calls;
    assert.deepStrictEqual(csCalls.map((call) => [call.name, call.direction, call.verb, call.tables, call.cardinality]), [
      ['QueryAsync', 'read', null, ['orders'], 'many'],
      ['ExecuteAsync', 'write', 'create', ['orders'], null],
      ['ExecuteAsync', 'write', 'delete', ['orders'], null],
    ], 'the last plain assignment before the call holds the text, and += adds no text of its own');
    const rsSource = [
      'pub struct User { pub id: i64, pub name: String }',
      'pub async fn users(pool: &PgPool) -> Result<Vec<User>, sqlx::Error> {',
      '    let sql = "SELECT id, name FROM users";',
      '    sqlx::query_as::<_, User>(sql).fetch_all(pool).await',
      '}',
      'pub async fn remove(pool: &PgPool, id: i64) -> Result<(), sqlx::Error> {',
      '    const SQL: &str = "DELETE FROM users WHERE id = $1";',
      '    sqlx::query(SQL).bind(id).execute(pool).await?;',
      '    Ok(())',
      '}',
      '',
    ].join('\n');
    const rs = await sourcePart(rust, 'db.rs', rsSource);
    assert.deepStrictEqual(findPorts(rs.functions, portContext([rs])).calls.map((call) => [call.key.split('::').pop(), call.direction, call.verb, call.tables, call.entities]), [
      ['users', 'read', null, ['users'], ['User']],
      ['remove', 'write', 'delete', ['users'], []],
    ]);
    const removeNode = rust.parse('db.rs', rsSource).nodes.filter((node) => node.type === 'function_item')[1];
    assert.ok(!(rust.flowEvents(removeNode).get('SQL') || []).some((event) => event.kind === 'def'), 'a const inside a function is no definition in the duplication fingerprint');
    const js = await sourcePart(javascript, 'api.js', [
      "const BASE = '/api';",
      'async function getOrder(id) {',
      '  const url = `${BASE}/orders/${id}`;',
      '  const res = await fetch(url);',
      '  return res.json();',
      '}',
      'async function listUsers(db) {',
      "  const sql = 'SELECT id, name FROM users';",
      '  const { rows } = await db.query(sql);',
      '  return rows;',
      '}',
      'function later(db) {',
      "  const sql = 'SELECT id FROM orders';",
      '  return () => db.query(sql);',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(js.functions, portContext([js])).calls.map((call) => [call.key.split('::').pop(), call.class, call.direction, call.endpoint, call.template, call.tables]), [
      ['getOrder', 'http', 'read', '/api/orders/:p', '/api/orders/{0}', []],
      ['listUsers', 'store', 'read', null, null, ['users']],
      ['later > (anonymous)', 'store', 'read', null, null, ['orders']],
    ], 'a function written inside another reads the outer one\'s const');
  },

  async 'a call whose name says a write, or a file opened to write, is a write whether its result is returned, awaited or dropped'() {
    const js = await sourcePart(javascript, 'files.js', [
      "const fs = require('fs');",
      "const { readFile, writeFile } = require('fs/promises');",
      'function saveReport(file, rows) {',
      '  fs.writeFileSync(file, JSON.stringify(rows));',
      '}',
      'async function saveAsync(file, report) {',
      '  await writeFile(file, JSON.stringify(report));',
      '}',
      'function appendLog(file, line) {',
      "  fs.appendFileSync(file, line + '\\n');",
      '}',
      'function drop(file) {',
      '  return fs.rmSync(file);',
      '}',
      'function load(file) {',
      "  const text = fs.readFileSync(file, 'utf8');",
      '  return JSON.parse(text);',
      '}',
      'function stream(file) {',
      '  return fs.createReadStream(file);',
      '}',
      'function handle(file) {',
      "  return fs.openSync(file, 'a');",
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(js.functions, portContext([js])).calls.map((call) => [call.name, call.class, call.direction, call.verb, call.by]), [
      ['writeFileSync', 'file', 'write', null, 'name'],
      ['writeFile', 'file', 'write', null, 'name'],
      ['appendFileSync', 'file', 'write', 'create', 'name'],
      ['rmSync', 'file', 'write', 'delete', 'name'],
      ['readFileSync', 'file', 'read', null, 'flow'],
      ['createReadStream', 'file', 'read', null, 'flow'],
      ['openSync', 'file', 'write', null, 'mode'],
    ], 'create says only the verb class, so a read stream it makes stays a read');
    const py = await sourcePart(python, 'files.py', [
      'import json',
      '',
      'def read_config(path):',
      '    with open(path) as f:',
      '        return json.load(f)',
      '',
      'def write_report(path, rows):',
      '    with open(path, "w") as f:',
      '        f.write(json.dumps(rows))',
      '',
      'def read_bytes(path):',
      '    with open(path, "rb") as f:',
      '        return f.read()',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(py.functions, portContext([py])).calls.map((call) => [call.key.split('::').pop(), call.name, call.direction, call.by]), [
      ['read_config', 'open', 'read', 'flow'],
      ['write_report', 'open', 'write', 'mode'],
      ['read_bytes', 'open', 'read', 'mode'],
    ], 'the handle `with open(path) as f` binds is a result that goes on');
    const cs = await sourcePart(csharp, 'Files.cs', [
      'public class Files {',
      '  public Task SaveAsync(string path, string text) { return File.WriteAllTextAsync(path, text); }',
      '  public async Task SaveAwaited(string path, string text) { await File.WriteAllTextAsync(path, text); }',
      '  public void Save(string path, string text) { File.WriteAllText(path, text); }',
      '  public void Delete(string path) => File.Delete(path);',
      '  public string Load(string path) { return File.ReadAllText(path); }',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(cs.functions, portContext([cs])).calls.map((call) => [call.key.split('.').pop(), call.class, call.direction, call.verb]), [
      ['SaveAsync', 'file', 'write', null],
      ['SaveAwaited', 'file', 'write', null],
      ['Save', 'file', 'write', null],
      ['Delete', 'file', 'write', 'delete'],
      ['Load', 'file', 'read', null],
    ]);
    const rs = await sourcePart(rust, 'io.rs', [
      'use std::fs;',
      'pub fn save(path: &str, text: &str) -> std::io::Result<()> {',
      '    fs::write(path, text)?;',
      '    Ok(())',
      '}',
      'pub fn save_bytes(path: &str, data: &[u8]) -> std::io::Result<()> {',
      '    fs::write(path, data)',
      '}',
      'pub fn remove(path: &str) -> std::io::Result<()> {',
      '    fs::remove_file(path)',
      '}',
      'pub fn load(path: &str) -> std::io::Result<String> {',
      '    std::fs::read_to_string(path)',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(rs.functions, portContext([rs])).calls.map((call) => [call.key.split('::').pop(), call.class, call.direction, call.verb]), [
      ['save', 'file', 'write', null],
      ['save_bytes', 'file', 'write', null],
      ['remove', 'file', 'write', 'delete'],
      ['load', 'file', 'read', null],
    ], 'a write returned as the tail of a function is still a write');
  },

  async 'a response body read through a call on the response tells how many records came back'() {
    const ts = await sourcePart(javascript, 'client.ts', [
      'interface Order { id: number; status: string; total: number }',
      'export async function a3() {',
      "  const res = await fetch('/api/orders');",
      '  const list: Order[] = await res.json();',
      '  return list;',
      '}',
      'export async function a4() {',
      "  const list = await fetch('/api/orders').then((r) => r.json());",
      '  return list.length;',
      '}',
      'export async function a5(): Promise<Order[]> {',
      "  const res = await fetch('/api/orders');",
      '  return res.json();',
      '}',
      'export async function a6() {',
      "  const res = await fetch('/api/orders');",
      '  const list = await res.json();',
      '  for (const o of list) show(o);',
      '}',
      'export async function one(id: number) {',
      "  const res = await fetch('/api/orders/' + id);",
      '  const data: Order = await res.json();',
      '  return data;',
      '}',
      'export async function status() {',
      "  const res = await fetch('/api/health');",
      '  return res.json();',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(ts.functions, portContext([ts])).calls.map((call) => [call.key.split('::').pop(), call.cardinality]), [
      ['a3', 'many'], ['a4', 'many'], ['a5', 'many'], ['a6', 'many'], ['one', 'one'], ['status', null],
    ], 'res.json() and fetch(url).then((r) => r.json()) give the same read the same cardinality');
    const py = await sourcePart(python, 'orders.py', [
      'import requests',
      '',
      'def list_remote():',
      '    r = requests.get("https://api.example.com/orders")',
      '    data = r.json()',
      '    return [o["id"] for o in data]',
      '',
      'def check():',
      '    r = requests.get("https://api.example.com/health")',
      '    r.raise_for_status()',
      '    return r.json()',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(py.functions, portContext([py])).calls.map((call) => [call.key.split('::').pop(), call.cardinality]), [['list_remote', 'many'], ['check', null]]);
  },

  async 'a root whose own generic type holds a record names that record and its store'() {
    const cs = await sourcePart(csharp, 'Svc.cs', [
      'public class Order { public int Id { get; set; } public string Status { get; set; } }',
      'public class OrderService {',
      '  private readonly IRepository<Order> _orders;',
      '  private readonly ILogger<OrderService> _logger;',
      '  public OrderService(IRepository<Order> orders, ILogger<OrderService> logger) { _orders = orders; _logger = logger; }',
      '  public async Task<Order> Get(int id) { _logger.LogInformation("get"); return await _orders.GetByIdAsync(id); }',
      '  public async Task Delete(int id) { await _orders.DeleteAsync(id); }',
      '}',
      '',
    ].join('\n'));
    const csFound = findPorts(cs.functions, portContext([cs]));
    assert.deepStrictEqual([...csFound.ports.values()].map((port) => [port.id, port.class, port.certain]), [['IRepository', 'store', true]], 'a logger of a service names no record');
    assert.deepStrictEqual(csFound.calls.map((call) => [call.name, call.class, call.direction, call.verb, call.cardinality, call.entities, call.tables]), [
      ['GetByIdAsync', 'store', 'read', null, 'one', ['Order'], ['order']],
      ['DeleteAsync', 'store', 'write', 'delete', null, ['Order'], ['order']],
    ]);
    const ts = await sourcePart(javascript, 'svc.ts', [
      "import { Repository } from 'typeorm';",
      'export class Order { id!: number; status!: string; total!: number; }',
      'export class OrderService {',
      '  constructor(private readonly repo: Repository<Order>) {}',
      '  async remove(id: number) { await this.repo.delete(id); }',
      '  async drop(id: number) { return this.repo.delete(id); }',
      '  async all() { return this.repo.find(); }',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(ts.functions, portContext([ts])).calls.map((call) => [call.key.split('.').pop(), call.class, call.direction, call.verb, call.entities, call.tables]), [
      ['remove', 'store', 'write', 'delete', ['Order'], ['order']],
      ['drop', 'store', 'write', 'delete', ['Order'], ['order']],
      ['all', 'store', 'read', null, ['Order'], ['order']],
    ]);
    const rs = await sourcePart(rust, 'state.rs', [
      'pub struct AppState { pub pool: PgPool, pub client: reqwest::Client }',
      'pub async fn health(state: Data<AppState>) -> Result<(), Error> {',
      '    state.pool.acquire().await?;',
      '    Ok(())',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(rs.functions, portContext([rs])).calls.map((call) => [call.name, call.entities, call.tables]), [['acquire', [], []]], 'state that holds collaborators is no record');
  },

  async 'node built-in modules are standard-library ports with or without the node: prefix, and fs/promises is a file port'() {
    const parts = [];
    for (const [file, source] of [
      ['a.mjs', "import fs from 'node:fs';\nimport { execSync } from 'node:child_process';\nimport * as fsp from 'fs/promises';\nexport function load(file) {\n  return JSON.parse(fs.readFileSync(file, 'utf8'));\n}\nexport function head() {\n  return execSync('git rev-parse HEAD').toString();\n}\nexport async function list(dir) {\n  const names = await fsp.readdir(dir);\n  return names.filter((n) => n.endsWith('.js'));\n}\n"],
      ['b.js', "const { readFile } = require('node:fs/promises');\nasync function load(file) {\n  return readFile(file, 'utf8');\n}\n"],
    ]) parts.push(await sourcePart(javascript, file, source));
    assert.deepStrictEqual(parts[0].bindings.slice(0, 3).map((item) => [item.name, item.module, item.member]), [['fs', 'fs', null], ['execSync', 'child_process', 'execSync'], ['fsp', 'fs/promises', null]]);
    const { ports, calls } = portsOf(parts);
    assert.deepStrictEqual([...ports.values()].map((port) => [port.id, port.class, port.certain]), [['fs', 'file', true], ['child_process', 'process', true], ['fs/promises', 'file', true]]);
    assert.deepStrictEqual(calls.map((call) => [call.key, call.port, call.class, call.direction, call.cardinality]), [
      ['a.mjs::load', 'fs', 'file', 'read', null],
      ['a.mjs::head', 'child_process', 'process', 'read', null],
      ['a.mjs::list', 'fs/promises', 'file', 'read', 'many'],
      ['b.js::load', 'fs/promises', 'file', 'read', null],
    ]);
  },

  async 'a generic call on a package, type or global that is handed data converts it in memory and is no store'() {
    const cs = await sourcePart(csharp, 'P.cs', [
      'public class Order { public int Id { get; set; } public string Status { get; set; } }',
      'public class AppDb : DbContext { public DbSet<Order> Orders { get; set; } }',
      'public class P {',
      '  private readonly AppDb _db;',
      '  private readonly IMongoDatabase _mongo;',
      '  public List<int> Ids(string json) { return JsonSerializer.Deserialize<List<Order>>(json).Select(o => o.Id).ToList(); }',
      '  public Order One(string json) { return JsonSerializer.Deserialize<Order>(json); }',
      '  public Task<List<Order>> Open(string s) { return _db.Set<Order>().Where(o => o.Status == s).ToListAsync(); }',
      '  public Task<List<Order>> Docs() { return _mongo.GetCollection<Order>("orders").Find(f => true).ToListAsync(); }',
      '}',
      '',
    ].join('\n'));
    const csFound = findPorts(cs.functions, portContext([cs]));
    assert.deepStrictEqual([...csFound.ports.keys()], ['AppDb', 'IMongoDatabase'], 'JsonSerializer is no port');
    assert.deepStrictEqual(csFound.calls.map((call) => [call.key.split('.').pop(), call.name, call.class, call.entities]), [
      ['Open', 'ToListAsync', 'store', ['Order']],
      ['Docs', 'ToListAsync', 'store', ['Order']],
    ], 'a handle made on a value the codebase holds, or opened by name, is still a store');
    const rs = await sourcePart(rust, 'p.rs', [
      'pub struct Order { pub id: i64, pub status: String }',
      'pub fn a(raw: &str) -> Order {',
      '    serde_json::from_str::<Order>(raw).unwrap()',
      '}',
      'pub fn b(raw: &str) -> Result<Order, String> {',
      '    serde_json::from_str::<Order>(raw).map_err(|e| e.to_string())',
      '}',
      'pub fn c(raw: &str) -> Result<Order, serde_json::Error> {',
      '    let o = serde_json::from_str::<Order>(raw)?;',
      '    Ok(o)',
      '}',
      'async fn find(pool: &PgPool, id: i64) -> Result<Order, sqlx::Error> {',
      '    sqlx::query_as!(Order, "SELECT id, status FROM orders WHERE id = $1", id).fetch_one(pool).await',
      '}',
      '',
    ].join('\n'));
    const rsFound = findPorts(rs.functions, portContext([rs]));
    assert.deepStrictEqual([...rsFound.ports.keys()], ['sqlx'], 'serde_json is no port');
    assert.deepStrictEqual(rsFound.calls.map((call) => [call.key, call.name, call.entities, call.cardinality]), [['p.rs::find', 'fetch_one', ['Order'], 'one']], 'a record named on a call with SQL is still the record it reads');
    const ts = await sourcePart(javascript, 'p.ts', [
      "import { plainToInstance } from 'class-transformer';",
      "import { getRepository } from 'typeorm';",
      'export class Order { id: number; status: string }',
      'export function load(raw: string) {',
      '  return plainToInstance(Order, JSON.parse(raw));',
      '}',
      'export function ids(list: unknown[]) {',
      '  return new Set<Order>(list as Order[]).values();',
      '}',
      'export function one(id: number) {',
      '  return getRepository(Order).findOne({ where: { id } });',
      '}',
      '',
    ].join('\n'));
    const tsFound = findPorts(ts.functions, portContext([ts]));
    assert.deepStrictEqual([...tsFound.ports.keys()], ['typeorm#getRepository'], 'plainToInstance and Set are no ports');
    assert.deepStrictEqual(tsFound.calls.map((call) => [call.key, call.name, call.class, call.entities]), [['p.ts::one', 'findOne', 'store', ['Order']]]);
    const py = await sourcePart(python, 'get.py', 'from sqlalchemy.orm import Session\n\nclass Order:\n    id: int\n    status: str\n\ndef get_order(session: Session, order_id: int):\n    return session.get(Order, order_id)\n');
    const pyFound = findPorts(py.functions, portContext([py]));
    assert.deepStrictEqual([...pyFound.ports.values()].map((port) => [port.id, port.class, port.certain]), [['Session', 'store', true]], 'a record named on a call made on a value the codebase holds is a store whatever else the call is handed');
    assert.deepStrictEqual(pyFound.calls.map((call) => [call.name, call.direction, call.entities]), [['get', 'read', ['Order']]]);
  },

  async 'a literal object handed to a read is its query or options, not data going in'() {
    const ts = await sourcePart(javascript, 'q.ts', [
      "import { Repository } from 'typeorm';",
      "import { PrismaClient } from '@prisma/client';",
      "import { Producer } from 'kafkajs';",
      'const prisma = new PrismaClient();',
      'export class Order { id: number; status: string; total: number }',
      'export class OrderStore {',
      '  constructor(private repo: Repository<Order>, private producer: Producer) {}',
      '  async open() {',
      "    const rows = await this.repo.find({ where: { status: 'open' } });",
      '    return rows.map((r) => r.id);',
      '  }',
      '  async one(id: number) {',
      '    const row = await this.repo.findOne({ where: { id } });',
      '    return row.status;',
      '  }',
      '  async byFilter() {',
      "    const where = { status: 'open' };",
      '    return this.repo.find({ where });',
      '  }',
      '  async announce(id: number) {',
      "    await this.producer.send({ topic: 'orders', messages: [{ value: String(id) }] });",
      '  }',
      '}',
      'export async function openOrders() {',
      "  const orders = await prisma.order.findMany({ where: { status: 'open' } });",
      '  return orders.map((o) => o.id);',
      '}',
      'export async function oneOrder(id: number) {',
      '  const order = await prisma.order.findUnique({ where: { id } });',
      '  return order?.status;',
      '}',
      'export async function makeOrder(input: unknown) {',
      '  return prisma.order.create({ data: input });',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(ts.functions, portContext([ts])).calls.map((call) => [call.key.split('::').pop(), call.name, call.direction, call.verb, call.cardinality]), [
      ['OrderStore.open', 'find', 'read', null, 'many'],
      ['OrderStore.one', 'findOne', 'read', null, 'one'],
      ['OrderStore.byFilter', 'find', 'read', null, null],
      ['OrderStore.announce', 'send', 'write', null, null],
      ['openOrders', 'findMany', 'read', null, 'many'],
      ['oneOrder', 'findUnique', 'read', null, null],
      ['makeOrder', 'create', 'write', 'create', null],
    ], 'a literal object goes in as data when the names say a write or the result is dropped');
    const js = await sourcePart(javascript, 'k.js', [
      "const knex = require('./knex');",
      'async function openOrders() {',
      "  const rows = await knex('orders').where({ status: 'open' }).select('id', 'total');",
      '  return rows.map((r) => r.id);',
      '}',
      'async function oneOrder(id) {',
      "  const row = await knex('orders').where({ id }).first();",
      '  return row.total;',
      '}',
      'async function addOrder(order) {',
      "  await knex('orders').insert({ id: order.id, total: order.total });",
      '}',
      'module.exports = { openOrders, oneOrder, addOrder };',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(js.functions, portContext([js])).calls.map((call) => [call.key, call.name, call.direction, call.verb]), [
      ['k.js::openOrders', 'select', 'read', null],
      ['k.js::oneOrder', 'first', 'read', null],
      ['k.js::addOrder', 'insert', 'write', 'create'],
    ]);
  },

  async 'a statement held in a variable and handed to the call that runs it is no data going in'() {
    const py = await sourcePart(python, 'q.py', [
      'from sqlalchemy import select, insert',
      'from sqlalchemy.orm import Session',
      '',
      'class Order:',
      '    id: int',
      '    status: str',
      '    total: float',
      '',
      'def open_orders(session: Session):',
      '    stmt = select(Order).where(Order.status == "open")',
      '    return session.execute(stmt).scalars().all()',
      '',
      'def by_id(session: Session, order_id: int):',
      '    order = session.scalars(select(Order).where(Order.id == order_id)).first()',
      '    return order.status',
      '',
      'def add_order(session: Session, data):',
      '    stmt = insert(Order).values(**data)',
      '    session.execute(stmt)',
      '',
    ].join('\n'));
    const found = findPorts(py.functions, portContext([py])).calls.filter((call) => call.port === 'Session');
    assert.deepStrictEqual(found.map((call) => [call.key.split('::').pop(), call.name, call.direction]), [
      ['open_orders', 'all', 'read'],
      ['by_id', 'first', 'read'],
      ['add_order', 'execute', 'write'],
    ], 'a statement a write-named builder made is data however it is used');
    const ts = await sourcePart(javascript, 'make.ts', [
      "import { Repository } from 'typeorm';",
      'export class Order { id: number; status: string; total: number }',
      'export class OrderStore {',
      '  constructor(private repo: Repository<Order>) {}',
      '  async make(input: unknown) {',
      '    const order = this.repo.create(input);',
      '    return this.repo.save(order);',
      '  }',
      '}',
      '',
    ].join('\n'));
    assert.deepStrictEqual(findPorts(ts.functions, portContext([ts])).calls.map((call) => [call.name, call.direction]), [['create', 'read'], ['save', 'write']], 'what a create call made is data handed to save');
  },

  async 'a typed request whose result goes to a callback keeps its port an HTTP port'() {
    const axios = await sourcePart(javascript, 'src/api.ts', [
      "import axios from 'axios';",
      'export interface Order { id: number; status: string; total: number }',
      'export async function loadOrders(): Promise<Order[]> {',
      "  const res = await axios.get<Order[]>('/api/orders');",
      '  return res.data;',
      '}',
      'export async function removeOrder(id: number) {',
      '  await axios.delete(`/api/orders/${id}`);',
      '}',
      'export function loadLater(setOrders: (o: Order[]) => void) {',
      "  axios.get<Order[]>('/api/orders').then((res) => setOrders(res.data));",
      '}',
      '',
    ].join('\n'));
    const fromAxios = portsOf([axios]);
    assert.strictEqual(fromAxios.ports.get('axios').class, 'http');
    assert.deepStrictEqual(fromAxios.calls.map((call) => [call.key.split('::').pop(), call.name, call.class, call.direction, call.verb, call.endpoint]), [
      ['loadOrders', 'get', 'http', 'read', null, '/api/orders'],
      ['removeOrder', 'delete', 'http', 'write', 'delete', '/api/orders/:p'],
      ['loadLater', 'then', 'http', 'read', null, '/api/orders'],
    ], 'a result handed to .then comes back to the code');
    assert.deepStrictEqual(portCall(fromAxios.calls, 'src/api.ts::loadLater', 'then').evidence, ['entity', 'url'], 'a URL whose result goes to a callback is evidence');
    const angular = await sourcePart(javascript, 'src/order.service.ts', [
      "import { HttpClient } from '@angular/common/http';",
      "import { Observable } from 'rxjs';",
      'export interface Order { id: number; status: string; total: number }',
      'export class OrderService {',
      '  constructor(private http: HttpClient) {}',
      '  list(): Observable<Order[]> {',
      "    return this.http.get<Order[]>('/api/orders');",
      '  }',
      '  byId(id: number): Observable<Order> {',
      '    return this.http.get<Order>(`/api/orders/${id}`);',
      '  }',
      '  create(order: Order): Observable<Order> {',
      "    return this.http.post<Order>('/api/orders', order);",
      '  }',
      '  refresh(): void {',
      "    this.http.get<Order[]>('/api/orders').subscribe((orders) => console.log(':~:', orders.length));",
      '  }',
      '  send(order: Order): void {',
      "    this.http.post<Order>('/api/orders', order).subscribe();",
      '  }',
      '}',
      '',
    ].join('\n'));
    const fromAngular = portsOf([angular]);
    assert.strictEqual(fromAngular.ports.get('HttpClient').class, 'http');
    assert.deepStrictEqual(fromAngular.calls.map((call) => [call.key.split('::').pop(), call.name, call.class, call.direction, call.verb, call.endpoint]), [
      ['OrderService.list', 'get', 'http', 'read', null, '/api/orders'],
      ['OrderService.byId', 'get', 'http', 'read', null, '/api/orders/:p'],
      ['OrderService.create', 'post', 'http', 'write', 'create', '/api/orders'],
      ['OrderService.refresh', 'subscribe', 'http', 'read', null, '/api/orders'],
      ['OrderService.send', 'subscribe', 'http', 'write', 'create', '/api/orders'],
    ], 'a result handed to .subscribe comes back, and a type argument in a chain with a URL is the body even when it is dropped');
    const dropped = await sourcePart(javascript, 'src/send.ts', [
      "import { HttpClient } from '@angular/common/http';",
      'export interface Order { id: number; status: string; total: number }',
      'export class OrderSender {',
      '  constructor(private http: HttpClient) {}',
      '  send(order: Order): void {',
      "    this.http.post<Order>('/api/orders', order).subscribe();",
      '  }',
      '}',
      '',
    ].join('\n'));
    assert.strictEqual(portsOf([dropped]).ports.has('HttpClient'), false, 'a dropped typed request alone shows no store');
  },

  async 'a typed request handed to a named callback or dropped never makes an HTTP port a store, in every language'() {
    const cases = [
      ['axios', [
        [javascript, 'src/api.ts', "import axios from 'axios';\nexport interface Order { id: number; status: string; total: number }\nexport async function loadOrders(): Promise<Order[]> {\n  const res = await axios.get<Order[]>('/api/orders');\n  return res.data;\n}\nexport function loadLater(cb: (r: unknown) => void) {\n  const url = '/api/orders';\n  axios.get<Order[]>(url).then(cb);\n}\n"],
      ], 'axios', [
        ['loadOrders', 'get', 'http', 'read', null, '/api/orders', ['awaited', 'entity', 'url']],
        ['loadLater', 'then', 'http', 'read', null, '/api/orders', ['entity', 'url']],
      ]],
      ['axios instance', [
        [javascript, 'src/http.ts', "import axios from 'axios';\nexport const api = axios.create({ baseURL: '/api' });\n"],
        [javascript, 'src/orders.ts', "import { api } from './http';\nexport interface Order { id: number; status: string; total: number }\nexport async function loadOrders(): Promise<Order[]> {\n  const res = await api.get<Order[]>('/orders');\n  return res.data;\n}\nexport function loadFrom(url: string, cb: (r: unknown) => void) {\n  api.get<Order[]>(url).then(cb);\n}\nexport function fire(order: Order) {\n  api.post('/orders', order);\n}\n"],
      ], 'src/http.ts#api', [
        ['loadOrders', 'get', 'http', 'read', null, '/orders', ['awaited', 'entity', 'noun', 'url']],
        ['loadFrom', 'then', 'http', 'read', null, null, ['entity', 'noun']],
        ['fire', 'post', 'http', 'write', 'create', '/orders', ['locator', 'noun']],
      ]],
      ['angular', [
        [javascript, 'src/order.service.ts', "import { HttpClient } from '@angular/common/http';\nexport interface Order { id: number; status: string; total: number }\nexport class OrderService {\n  constructor(private http: HttpClient) {}\n  list() {\n    return this.http.get<Order[]>('/api/orders');\n  }\n  refresh(cb: (o: Order[]) => void): void {\n    this.http.get<Order[]>('/api/orders').subscribe(cb);\n  }\n  load(url: string, cb: (o: Order[]) => void): void {\n    this.http.get<Order[]>(url).subscribe(cb);\n  }\n}\n"],
      ], 'HttpClient', [
        ['OrderService.list', 'get', 'http', 'read', null, '/api/orders', ['entity', 'url']],
        ['OrderService.refresh', 'subscribe', 'http', 'read', null, '/api/orders', ['entity', 'url']],
        ['OrderService.load', 'subscribe', 'http', 'read', null, null, ['entity']],
      ]],
      ['csharp', [
        [csharp, 'OrdersApi.cs', 'public class Order { public int Id { get; set; } public string Status { get; set; } }\npublic class OrdersApi {\n  private readonly RestClient _remote;\n  public async Task<Order> One(int id) { return await _remote.GetJsonAsync<Order>($"/api/orders/{id}"); }\n  public async Task<List<Order>> All(string url) { return await _remote.GetJsonAsync<List<Order>>(url).ConfigureAwait(false); }\n  public void Fire(Order order) { _remote.PostJsonAsync("/api/orders", order); }\n}\n'],
      ], 'RestClient', [
        ['OrdersApi.One', 'GetJsonAsync', 'http', 'read', null, '/api/orders/:p', ['awaited', 'entity', 'url']],
        ['OrdersApi.All', 'ConfigureAwait', 'http', 'read', null, null, ['awaited', 'entity']],
        ['OrdersApi.Fire', 'PostJsonAsync', 'http', 'write', 'create', '/api/orders', ['locator']],
      ]],
      ['python', [
        [python, 'app/remote.py', 'import httpx\n\nclass Order(BaseModel):\n    id: int\n    status: str\n\nclass Remote:\n    http: httpx.Client\n\n    def one(self, order_id: int):\n        return self.http.get(f"/api/orders/{order_id}").json()\n\n    def fire(self, body: dict):\n        self.http.post("/api/orders", json=body)\n\n    def typed(self, url: str):\n        return self.http.fetch(Order, url).items()\n'],
      ], 'Client', [
        ['Remote.one', 'json', 'http', 'read', null, '/api/orders/:p', ['url']],
        ['Remote.fire', 'post', 'http', 'write', 'create', '/api/orders', ['locator']],
        ['Remote.typed', 'items', 'http', 'read', null, null, ['entity']],
      ]],
      ['rust', [
        [rust, 'src/orders.rs', 'pub struct Order { pub id: i64 }\npub async fn one(client: &reqwest::Client, id: i64) -> Result<Order, reqwest::Error> {\n    client.get(format!("https://x.example/orders/{}", id)).send().await?.json().await\n}\npub async fn ids(client: &reqwest::Client, url: &str) -> Result<Vec<i64>, reqwest::Error> {\n    let ids = client.get(url).send().await?.json::<Vec<Order>>().await?.into_iter().map(|o| o.id).collect();\n    Ok(ids)\n}\n'],
      ], 'Client', [
        ['one', 'json', 'http', 'read', null, 'https://x.example/orders/:p', ['awaited', 'noun', 'url']],
        ['ids', 'collect', 'http', 'read', null, null, ['awaited', 'entity', 'noun']],
      ]],
    ];
    for (const [label, sources, id, expected] of cases) {
      const parts = [];
      for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
      const { ports, calls } = portsOf(parts);
      assert.deepStrictEqual([...ports.values()].map((port) => [port.id, port.class]), [[id, 'http']], `${label}: one HTTP port`);
      assert.deepStrictEqual(calls.map((call) => [call.key.split('::').pop(), call.name, call.class, call.direction, call.verb, call.endpoint, call.evidence]), expected, `${label}: every endpoint is kept`);
    }
  },

  async 'a port takes the class most of its calls give among those with the strongest evidence'() {
    const port = async (requests, queries) => {
      const lines = ["import gw from '@acme/gateway';", 'const show = (r: unknown) => r;'];
      for (let index = 0; index < requests; index += 1) lines.push(`export function request${index}() {\n  gw.send('/api/orders').then(show);\n}`);
      for (let index = 0; index < queries; index += 1) lines.push(`export function query${index}() {\n  gw.send('SELECT id FROM orders').then(show);\n}`);
      const part = await sourcePart(javascript, 'src/gateway.ts', `${lines.join('\n')}\n`);
      return portsOf([part]).ports.get('@acme/gateway').class;
    };
    assert.strictEqual(await port(2, 1), 'http', 'two URLs outvote one SQL text');
    assert.strictEqual(await port(1, 2), 'store', 'two SQL texts outvote one URL');
    assert.strictEqual(await port(1, 1), 'store', 'a tie goes to the class listed first');
  },

  async 'a response built with a path and returned is no outgoing request, while a returned request that names its method is, in every language'() {
    const sources = [
      [javascript, 'src/actions.ts', "import { redirect } from 'next/navigation';\nimport axios from 'axios';\nexport async function save(form: FormData) {\n  await persist(form);\n  return redirect('/orders');\n}\nexport function load() {\n  return axios.get('/api/orders');\n}\n"],
      [python, 'app/views.py', 'import requests\nfrom django.shortcuts import redirect\nfrom fastapi.responses import RedirectResponse\n\ndef done(request):\n    return redirect("/orders/")\n\nasync def logout():\n    return RedirectResponse("/login", status_code=303)\n\ndef remote(order_id):\n    return requests.get(f"https://x.example/orders/{order_id}").json()\n'],
      [csharp, 'Api/OrdersController.cs', 'public class Order { public int Id { get; set; } }\n[ApiController]\n[Route("api/orders")]\npublic class OrdersController : ControllerBase {\n  private readonly HttpClient _http;\n  [HttpPost]\n  public IActionResult Create(Order order) {\n    return Created($"/api/orders/{order.Id}", order);\n  }\n  public IActionResult Old() { return Redirect("/api/orders"); }\n  public Task<List<Order>> Remote() => _http.GetFromJsonAsync<List<Order>>("/api/remote");\n}\npublic static class Min {\n  public static IResult Make(Order o) { return Results.Created($"/orders/{o.Id}", o); }\n}\n'],
      [rust, 'src/web.rs', 'use axum::response::Redirect;\npub async fn old() -> Redirect {\n    Redirect::to("/orders")\n}\npub fn remote() -> reqwest::Result<reqwest::blocking::Response> {\n    reqwest::blocking::get("https://x.example/orders")\n}\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const { ports, calls } = portsOf(parts);
    assert.deepStrictEqual([...ports.values()].filter((port) => port.class === 'http').map((port) => [port.id, port.certain]), [['axios', true], ['requests', true], ['HttpClient', true], ['reqwest', true]]);
    assert.deepStrictEqual(calls.filter((call) => call.class === 'http').map((call) => [call.key.split('::').pop(), call.direction, call.endpoint]), [
      ['load', 'read', '/api/orders'],
      ['remote', 'read', 'https://x.example/orders/:p'],
      ['OrdersController.Remote', 'read', '/api/remote'],
      ['remote', 'read', 'https://x.example/orders'],
    ], 'redirect, RedirectResponse, Created, Redirect, Results.Created and Redirect::to only build what the function returns');
  },

  async 'a call that sets a route prefix or binds a route to a function written in place is no request, in every language'() {
    const sources = [
      [csharp, 'Program.cs', 'public static class Endpoints {\n  public static void Map(WebApplication app) {\n    var orders = app.MapGroup("/api/orders");\n    orders.MapGet("/", GetAll);\n    app.MapGroup("/api/users").MapGet("/", GetUsers).RequireAuthorization(policy);\n    app.MapGet("/health", () => "ok").WithName(name);\n  }\n}\n'],
      [rust, 'src/main.rs', 'use axum::{routing::get, Router};\npub fn app(state: AppState) -> Router {\n    Router::new()\n        .route("/health", get(|| async { "ok" }))\n        .with_state(state)\n}\npub fn api() -> Router {\n    Router::new().nest("/api/orders", orders::routes()).nest_service("/static", ServeDir::new("static"))\n}\npub fn held() -> Router {\n    let api = Router::new().nest("/api/users", users::routes());\n    api.route("/ping", get(ping))\n}\n'],
      [javascript, 'src/routes.js', "const express = require('express');\nfunction build() {\n  const router = express.Router();\n  const orders = router.route('/orders');\n  orders.get(listOrders);\n  router.route('/users').get((req, res) => res.json([]));\n  return router;\n}\nmodule.exports = { build };\n"],
      [python, 'app/urls.py', 'from flask import Flask\n\ndef create_app():\n    app = Flask(__name__)\n    app.add_url_rule("/orders", view_func=lambda: "ok")\n    return app\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const { ports, calls } = portsOf(parts);
    assert.deepStrictEqual([...ports.values()].filter((port) => port.certain).map((port) => port.id), [], 'no app builder or router is a port');
    assert.deepStrictEqual(calls.filter((call) => call.endpoint).map((call) => `${call.key} ${call.name} ${call.endpoint}`), [], 'no route is a URL called');
  },

  async 'a generic data record that carries another record, like a page or an envelope, is no store in every language'() {
    const sources = [
      [javascript, 'src/page.ts', "export interface Order { id: number; status: string; total: number }\nexport interface Page<T> { items: T[]; total: number }\nexport function names(page: Page<Order>): string[] {\n  return page.items.map((o) => o.status);\n}\n"],
      [python, 'app/page.py', 'from typing import Generic, TypeVar\nT = TypeVar("T")\n\nclass Order:\n    id: int\n    status: str\n\nclass Page(Generic[T]):\n    items: list[T]\n    total: int\n\ndef names(page: Page[Order]) -> list[str]:\n    return sorted(page.items.copy(), key=lambda o: o.status)\n'],
      [csharp, 'Paged.cs', 'public class Order { public int Id { get; set; } public string Status { get; set; } }\npublic class PagedResult<T> { public List<T> Items { get; set; } public int Total { get; set; } }\npublic class Holder { public PagedResult<Order> Result { get; set; } }\npublic static class Names {\n  public static List<string> Of(PagedResult<Order> page) { return page.Items.Select(o => o.Status).ToList(); }\n  public static List<string> From(Holder holder) { return holder.Result.Items.Select(o => o.Status).ToList(); }\n}\n'],
      [rust, 'src/page.rs', 'pub struct Order { pub id: i64, pub status: String }\npub struct Page<T> { pub items: Vec<T>, pub total: i64 }\npub struct ArticleBody<T> { pub article: T }\npub struct CreateArticle { pub title: String, pub tag_list: Vec<String> }\npub fn names(page: Page<Order>) -> Vec<String> {\n    page.items.iter().map(|o| o.status.clone()).collect()\n}\npub async fn create(Json(mut req): Json<ArticleBody<CreateArticle>>) -> String {\n    req.article.tag_list.sort();\n    req.article.title\n}\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const { ports, calls } = portsOf(parts);
    assert.deepStrictEqual([...ports.keys()], [], 'Page<T>, PagedResult<T> and ArticleBody<T> only carry the record');
    assert.deepStrictEqual(calls, []);
    const repo = await sourcePart(csharp, 'Repo.cs', 'public class Order { public int Id { get; set; } public string Status { get; set; } }\npublic class OrderService {\n  private readonly IRepository<Order> _orders;\n  public async Task<Order> Get(int id) { return await _orders.GetByIdAsync(id); }\n}\n');
    assert.deepStrictEqual(portsOf([repo]).calls.map((call) => [call.port, call.class, call.entities]), [['IRepository', 'store', ['Order']]], 'a generic type the codebase does not declare as a record still names its record');
  },

  async 'a SQL text or URL kept in a module-level or class-level constant is read where the call is made, in every language'() {
    const cases = [
      ['javascript module', [
        [javascript, 'src/a.js', "const { Pool } = require('pg');\nconst pool = new Pool();\nconst FIND_ORDER = 'SELECT id, total FROM orders WHERE id = $1';\nconst ORDERS_URL = '/api/orders';\nasync function findOrder(id) {\n  const result = await pool.query(FIND_ORDER, [id]);\n  return result.rows[0];\n}\nasync function remoteOrders() {\n  const res = await fetch(ORDERS_URL);\n  return res.json();\n}\nmodule.exports = { findOrder, remoteOrders };\n"],
      ], [
        ['findOrder', 'query', 'src/a.js#pool', 'store', 'read', null, ['orders'], null],
        ['remoteOrders', 'fetch', 'fetch', 'http', 'read', null, [], '/api/orders'],
      ]],
      ['typescript imported and static', [
        [javascript, 'src/sql.ts', "export const DELETE_ORDER = 'DELETE FROM orders WHERE id = $1';\n"],
        [javascript, 'src/repo.ts', "import { Pool } from 'pg';\nimport { DELETE_ORDER } from './sql';\nimport * as queries from './sql';\nexport class OrderRepo {\n  static FIND = 'SELECT id FROM orders WHERE id = $1';\n  constructor(private pool: Pool) {}\n  async find(id: number) {\n    const res = await this.pool.query(OrderRepo.FIND, [id]);\n    return res.rows[0];\n  }\n  async remove(id: number) {\n    await this.pool.query(DELETE_ORDER, [id]);\n  }\n  async drop(id: number) {\n    await this.pool.query(queries.DELETE_ORDER, [id]);\n  }\n}\n"],
      ], [
        ['OrderRepo.find', 'query', 'Pool', 'store', 'read', null, ['orders'], null],
        ['OrderRepo.remove', 'query', 'Pool', 'store', 'write', 'delete', ['orders'], null],
        ['OrderRepo.drop', 'query', 'Pool', 'store', 'write', 'delete', ['orders'], null],
      ]],
      ['python module and class', [
        [python, 'src/b.py', 'import requests\n\nFIND_ORDER = """\n    SELECT id, total\n    FROM orders\n    WHERE id = %s\n"""\nORDERS_URL = "https://erp.example.com/orders"\n\n\ndef find_order(conn, order_id):\n    with conn.cursor() as cur:\n        cur.execute(FIND_ORDER, (order_id,))\n        return cur.fetchone()\n\n\ndef remote_orders():\n    resp = requests.get(ORDERS_URL, timeout=5)\n    return resp.json()\n\n\nclass Orders:\n    DELETE = "DELETE FROM orders WHERE id = %s"\n\n    def remove(self, cur, order_id):\n        cur.execute(self.DELETE, (order_id,))\n'],
      ], [
        ['find_order', 'execute', 'src/b.py::find_order#cur', 'store', 'read', null, ['orders'], null],
        ['remote_orders', 'requests.get', 'requests', 'http', 'read', null, [], 'https://erp.example.com/orders'],
        ['Orders.remove', 'execute', 'src/b.py::Orders.remove#cur', 'store', 'write', 'delete', ['orders'], null],
      ]],
      ['csharp class', [
        [csharp, 'src/C.cs', 'public class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic static class Sql { public const string All = "SELECT Id, Total FROM Orders"; }\npublic class OrderRepository {\n  private const string FindSql = "SELECT Id, Total FROM Orders WHERE Id = @id";\n  private static readonly string DeleteSql = "DELETE FROM Orders WHERE Id = @id";\n  private readonly IDbConnection _conn;\n  public OrderRepository(IDbConnection conn) { _conn = conn; }\n  public Task<Order> Find(int id) { return _conn.QuerySingleOrDefaultAsync<Order>(FindSql, new { id }); }\n  public Task<int> Delete(int id) { return _conn.ExecuteAsync(DeleteSql, new { id }); }\n  public Task<IEnumerable<Order>> All() { return _conn.QueryAsync<Order>(Sql.All); }\n}\n'],
      ], [
        ['OrderRepository.Find', 'QuerySingleOrDefaultAsync', 'IDbConnection', 'store', 'read', null, ['orders'], null],
        ['OrderRepository.Delete', 'ExecuteAsync', 'IDbConnection', 'store', 'write', 'delete', ['orders'], null],
        ['OrderRepository.All', 'QueryAsync', 'IDbConnection', 'store', 'read', null, ['orders'], null],
      ]],
      ['rust module and impl', [
        [rust, 'src/d.rs', 'use sqlx::PgPool;\nconst FIND_ORDER: &str = "SELECT id, total FROM orders WHERE id = $1";\npub struct Repo { pool: PgPool }\nimpl Repo {\n    const DELETE: &\'static str = "DELETE FROM orders WHERE id = $1";\n    pub async fn remove(&self, id: i64) -> Result<(), sqlx::Error> {\n        sqlx::query(Self::DELETE).bind(id).execute(&self.pool).await?;\n        Ok(())\n    }\n}\npub async fn find_order(pool: &PgPool, id: i64) -> Result<(i64, f64), sqlx::Error> {\n    sqlx::query_as(FIND_ORDER).bind(id).fetch_one(pool).await\n}\n'],
      ], [
        ['Repo::remove', 'execute', 'sqlx', 'store', 'write', 'delete', ['orders'], null],
        ['find_order', 'fetch_one', 'sqlx', 'store', 'read', null, ['orders'], null],
      ]],
    ];
    for (const [label, sources, expected] of cases) {
      const parts = [];
      for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
      const { calls } = portsOf(parts);
      assert.deepStrictEqual(calls.map((call) => [call.key.split('::').slice(1).join('::'), call.name, call.port, call.class, call.direction, call.verb, call.tables, call.endpoint]), expected, label);
    }
  },

  async 'a standard-library request is a plain GET only when it is handed nothing but its URL'() {
    const cs = await sourcePart(csharp, 'E.cs', 'public class OrderDto { public int Id { get; set; } public decimal Total { get; set; } }\npublic class ErpClient {\n  private readonly HttpClient _http;\n  public ErpClient(HttpClient http) { _http = http; }\n  public async Task Send(OrderDto order) {\n    var request = new HttpRequestMessage(HttpMethod.Post, "/api/orders") { Content = JsonContent.Create(order) };\n    var response = await _http.SendAsync(request);\n    response.EnsureSuccessStatusCode();\n  }\n  public async Task Remove(int id) {\n    await _http.SendAsync(new HttpRequestMessage(HttpMethod.Delete, $"/api/orders/{id}"));\n  }\n}\n');
    assert.deepStrictEqual(portsOf([cs]).calls.map((call) => [call.key.split('::').pop(), call.name, call.class, call.direction, call.verb, call.by, call.endpoint]), [
      ['ErpClient.Send', 'SendAsync', 'http', 'write', 'create', 'http', '/api/orders'],
      ['ErpClient.Remove', 'SendAsync', 'http', 'write', 'delete', 'http', '/api/orders/:p'],
    ], 'the request message handed to SendAsync gives its method and URL');
    const js = await sourcePart(javascript, 'src/main.js', "const http = require('http');\nconst app = require('./app');\nfunction start(port) {\n  const server = http.createServer(app);\n  server.listen(port);\n  return server;\n}\nasync function load() {\n  const res = await fetch('/api/orders');\n  return res.json();\n}\nmodule.exports = { start, load };\n");
    assert.deepStrictEqual(portsOf([js]).calls.map((call) => [call.key.split('::').pop(), call.name, call.direction, call.verb, call.by]), [
      ['start', 'createServer', 'read', null, 'flow'],
      ['load', 'fetch', 'read', null, 'http'],
    ], 'createServer(app) is handed no URL, so it is no GET');
  },

  async 'the making of a handle is no port call, and what its constructor is given counts where the handle is used, in every language'() {
    const sources = [
      [csharp, 'src/D.cs', 'public class Counter {\n  public async Task<int> CountOrders(string cs) {\n    using (var conn = new SqlConnection(cs)) {\n      await conn.OpenAsync();\n      using var cmd = new SqlCommand("SELECT COUNT(*) FROM Orders", conn);\n      return (int)await cmd.ExecuteScalarAsync();\n    }\n  }\n  public async Task Write(string path, string text) {\n    using var writer = new StreamWriter(path);\n    await writer.WriteAsync(text);\n  }\n  public async Task<string> Ping() {\n    using var client = new HttpClient();\n    return await client.GetStringAsync("https://erp.example.com/ping");\n  }\n}\n'],
      [javascript, 'src/a.ts', "import { Client } from 'pg';\nexport async function countOrders(cs: string): Promise<number> {\n  const client = new Client({ connectionString: cs });\n  const result = await client.query('SELECT COUNT(*) AS n FROM orders');\n  return result.rows[0].n;\n}\nexport function listen(onEvent: (e: unknown) => void) {\n  const source = new EventSource('/api/events');\n  source.onmessage = onEvent;\n}\n"],
      [python, 'src/b.py', 'import requests\n\n\ndef remote_orders():\n    session = requests.Session()\n    resp = session.get("https://erp.example.com/orders")\n    return resp.json()\n'],
      [rust, 'src/c.rs', 'use reqwest::Client;\npub async fn remote_orders() -> Result<String, reqwest::Error> {\n    let client = Client::new();\n    let body = client.get("https://erp.example.com/orders").send().await?.text().await?;\n    Ok(body)\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls);
    assert.deepStrictEqual(calls.map((call) => [call.key.split('::').pop(), call.name, call.port, call.class, call.direction, call.tables, call.endpoint]), [
      ['Counter.CountOrders', 'OpenAsync', 'SqlConnection', 'unknown', null, [], null],
      ['Counter.CountOrders', 'ExecuteScalarAsync', 'SqlCommand', 'store', 'read', ['orders'], null],
      ['Counter.Write', 'WriteAsync', 'StreamWriter', 'file', 'write', [], null],
      ['Counter.Ping', 'GetStringAsync', 'HttpClient', 'http', 'read', [], 'https://erp.example.com/ping'],
      ['countOrders', 'query', 'Client', 'store', 'read', ['orders'], null],
      ['listen', 'EventSource', 'EventSource', 'http', 'read', [], '/api/events'],
      ['remote_orders', 'get', 'Session', 'http', 'read', [], 'https://erp.example.com/orders'],
      ['remote_orders', 'text', 'Client', 'http', 'read', [], 'https://erp.example.com/orders'],
    ], 'no constructor call is a port call unless it shows a SQL text or URL nothing made with it carries');
  },

  async 'a call that only schedules, waits for or combines work is no port, even awaited, in every language'() {
    const sources = [
      [javascript, 'src/a.js', "async function both(a, b) {\n  const [x, y] = await Promise.all([a(), b()]);\n  await new Promise((r) => setTimeout(r, 100));\n  return x + y;\n}\nmodule.exports = { both };\n"],
      [javascript, 'src/b.ts', "import { setTimeout as wait } from 'timers/promises';\nexport async function load() {\n  await wait(100);\n  const [a, b] = await Promise.all([fetch('/api/a'), fetch('/api/b')]);\n  return [await a.json(), await b.json()];\n}\n"],
      [python, 'app/a.py', "import asyncio\nfrom asyncio import gather\n\n\nasync def both(a, b):\n    lock = asyncio.Lock()\n    await lock.acquire()\n    x, y = await gather(a(), b())\n    await asyncio.sleep(1)\n    return await y.read()\n"],
      [csharp, 'A.cs', 'public class Runner {\n  public async Task<int> Both(Func<Task<int>> a, int[] xs) {\n    var all = await Task.WhenAll(a(), a());\n    await Task.Delay(100);\n    var t = Task.Run(() => xs.Sum());\n    await t.ConfigureAwait(false);\n    return all.Sum() + await Task.Run(() => xs.Sum());\n  }\n}\n'],
      [rust, 'src/a.rs', 'use std::time::Duration;\nuse tokio::time::sleep;\npub async fn both(d: Duration) -> String {\n    tokio::time::sleep(Duration::from_millis(100)).await;\n    sleep(d).await;\n    let h = tokio::spawn(async { 1 });\n    let v = futures::future::join_all(vec![h]).await;\n    tokio::fs::read_to_string("x").await.unwrap()\n}\n'],
    ];
    const ports = [];
    const calls = [];
    for (const [lang, file, source] of sources) {
      const found = portsOf([await sourcePart(lang, file, source)]);
      ports.push(...[...found.ports.values()].map((port) => [port.id, port.class, port.certain]));
      calls.push(...found.calls.map((call) => [call.key, call.name, call.port, call.class]));
    }
    assert.deepStrictEqual(ports, [
      ['fetch', 'http', true],
      ['tokio::fs', 'file', true],
    ], 'Promise, timers, asyncio, Task and the tokio and futures runtimes are no ports, and tokio::fs is a file port');
    assert.deepStrictEqual(calls, [
      ['src/b.ts::load', 'fetch', 'fetch', 'http'],
      ['src/b.ts::load', 'fetch', 'fetch', 'http'],
      ['src/a.rs::both', 'unwrap', 'tokio::fs', 'file'],
    ], 'what Promise.all gives back to a destructured holder is data, so b.json() is no port of its own');
  },

  async 'a route builder handed on to the call that mounts it is no request, whether a prefix is chained to handlers by name or a verb route is handed a handler'() {
    const sources = [
      [rust, 'src/main.rs', 'use actix_web::{web, App, HttpServer};\nmod handlers;\n#[actix_web::main]\nasync fn main() -> std::io::Result<()> {\n    HttpServer::new(|| {\n        App::new().service(\n            web::scope("/api")\n                .service(handlers::list_orders)\n                .service(handlers::get_order),\n        )\n    })\n    .bind(("127.0.0.1", 8080))?\n    .run()\n    .await\n}\n'],
      [rust, 'src/config.rs', 'use actix_web::{web, App};\npub fn config(cfg: &mut web::ServiceConfig) {\n    cfg.service(web::resource("/orders").route(web::get().to(list_orders)).route(web::post().to(create_order)));\n    cfg.service(web::scope("/api").service(web::resource("/users").route(web::get().to(list_users))));\n}\npub fn app() -> App {\n    App::new().route("/health", web::get().to(health)).service(web::scope("/admin").configure(admin))\n}\npub async fn total(xs: Vec<i64>) -> i64 {\n    web::block(move || xs.iter().sum::<i64>()).await.unwrap()\n}\npub async fn remote(client: &reqwest::Client) -> Result<String, reqwest::Error> {\n    client.get("https://api.example.com/orders").send().await?.text().await\n}\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const { calls } = portsOf(parts);
    const builders = ['service', 'route', 'to', 'configure', 'scope', 'resource'];
    assert.deepStrictEqual(calls.filter((call) => builders.includes(call.name)).map((call) => `${call.key} ${call.name}`), [], 'no route builder is a port call, even on a port that awaited calls make certain');
    assert.deepStrictEqual(calls.filter((call) => call.endpoint).map((call) => [call.key, call.endpoint, call.direction]), [
      ['src/config.rs::remote', 'https://api.example.com/orders', 'read'],
    ], 'a request in the same file keeps its URL');
  },

  async 'record data handed to a port call through a serialize call is data going in, in every language'() {
    const sources = [
      [javascript, 'src/c.ts', "import { createClient } from 'redis';\nconst redis = createClient();\nexport interface Order { id: number; total: number }\nexport async function keep(order: Order) {\n  await redis.set(`order:${order.id}`, JSON.stringify(order));\n}\nexport function keepReturned(order: Order) {\n  return redis.set(`order:${order.id}`, JSON.stringify(order));\n}\nexport async function find(order: Order) {\n  return redis.get(String(order.id));\n}\n"],
      [python, 'app/c.py', "import json\nfrom redis.asyncio import Redis\n\nclass Order:\n    id: int\n    total: float\n\nclass OrderCache:\n    redis: Redis\n\n    async def keep(self, order: Order):\n        await self.redis.set(f'order:{order.id}', json.dumps(order.__dict__))\n\n    async def load(self, order_id: int):\n        return await self.redis.get(f'order:{order_id}')\n"],
      [csharp, 'C.cs', 'public class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class OrderCache {\n  private readonly IDistributedCache _cache;\n  public async Task Keep(Order order) { await _cache.SetStringAsync($"order:{order.Id}", JsonSerializer.Serialize(order)); }\n  public async Task<string> Load(int id) { return await _cache.GetStringAsync($"order:{id}"); }\n}\n'],
      [rust, 'src/c.rs', 'use redis::AsyncCommands;\npub struct Order { pub id: i64 }\npub async fn keep(conn: &mut redis::aio::MultiplexedConnection, order: &Order) -> redis::RedisResult<()> {\n    conn.set(format!("order:{}", order.id), serde_json::to_string(order).unwrap()).await\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction, call.verb]));
    assert.deepStrictEqual(calls, [
      ['src/c.ts::keep', 'set', 'write', 'update'],
      ['src/c.ts::keepReturned', 'set', 'write', 'update'],
      ['src/c.ts::find', 'get', 'read', null],
      ['app/c.py::OrderCache.keep', 'set', 'write', 'update'],
      ['app/c.py::OrderCache.load', 'get', 'read', null],
      ['C.cs::OrderCache.Keep', 'SetStringAsync', 'write', 'update'],
      ['C.cs::OrderCache.Load', 'GetStringAsync', 'read', null],
      ['src/c.rs::keep', 'set', 'write', 'update'],
    ], 'a key built from a record field is no data going into a read');
  },

  async 'a chain that registers routes is no port call, even on a root that awaited calls make a certain port, in every language'() {
    const sources = [
      [javascript, 'src/routes.js', "const express = require('express');\nconst handlers = require('./handlers');\nasync function build(app) {\n  const router = express.Router();\n  router.get('/orders', handlers.list);\n  router.post('/orders', auth, handlers.create);\n  router.route('/orders/:id').get(handlers.one).delete(handlers.remove);\n  app.use('/api', router);\n  app.use('/admin', requireAdmin, adminRouter);\n  app.get('/x', [auth, handlers.list]);\n  await app.listen(3000);\n  await router.ready();\n  const res = await fetch('/api/remote');\n  return res.json();\n}\nmodule.exports = { build };\n"],
      [python, 'app/routes.py', "from fastapi import FastAPI, APIRouter\nfrom . import views\n\nasync def create_app(app: FastAPI, router: APIRouter):\n    app.add_url_rule('/orders', 'list', views.list_orders)\n    app.add_url_rule('/orders/<int:id>', view_func=views.OrderView.as_view('order'))\n    app.add_api_route('/items', views.list_items, methods=['GET'])\n    router.add_api_route('/items/{id}', get_item)\n    app.include_router(views.router, prefix='/api')\n    app.mount('/static', static_files)\n    await app.router.startup()\n    await router.startup()\n    r = await app.client.get('/remote')\n    return r.json()\n"],
      [csharp, 'Program.cs', 'public static class Setup {\n  public static async Task Configure(WebApplication app) {\n    var api = app.MapGroup("/api");\n    api.MapGet("/orders", OrderHandlers.List);\n    api.MapPost("/orders", OrderHandlers.Create).WithName("create");\n    app.MapGroup("/admin").RequireAuthorization().MapDelete("/orders/{id}", Handlers.Remove);\n    app.MapMethods("/m", new[] { "GET" }, Handlers.M);\n    await app.RunAsync();\n    var s = await app.Services.GetRequiredService<HttpClient>().GetStringAsync("/remote");\n  }\n}\n'],
      [rust, 'src/main.rs', 'use axum::{routing::{get, post}, Router};\npub async fn app(listener: tokio::net::TcpListener) {\n    let router = Router::new()\n        .route("/orders", get(handlers::list).post(handlers::create))\n        .nest("/api", api::routes())\n        .merge(other::routes());\n    axum::serve(listener, router).await.unwrap();\n}\npub async fn held(listener: TcpListener) {\n    let app = Router::new().nest("/api", api::routes()).layer(cors);\n    axum::serve(listener, app).await;\n}\npub fn actix(cfg: &mut web::ServiceConfig) {\n    cfg.service(web::scope("/api").route("/x", web::get().to(handlers::x)));\n    cfg.service(web::resource("/y").to(handlers::y));\n    cfg.route("/z", web::post().to(z));\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.endpoint]));
    assert.deepStrictEqual(calls, [
      ['src/routes.js::build', 'listen', null],
      ['src/routes.js::build', 'ready', null],
      ['src/routes.js::build', 'fetch', '/api/remote'],
      ['app/routes.py::create_app', 'startup', null],
      ['app/routes.py::create_app', 'startup', null],
      ['app/routes.py::create_app', 'get', '/remote'],
      ['Program.cs::Setup.Configure', 'RunAsync', null],
      ['Program.cs::Setup.Configure', 'GetStringAsync', '/remote'],
      ['src/main.rs::app', 'unwrap', null],
      ['src/main.rs::held', 'serve', null],
    ], 'route, prefix and mount calls handed a handler, a list of handlers, a router variable or a route builder are no requests, while the awaited calls beside them stay');
  },

  async 'a serialized record handed to a call whose result goes on is data going in, while a key built from its fields is not, in every language'() {
    const sources = [
      [javascript, 'src/q.ts', "import { createClient } from 'redis';\nimport { Kafka } from 'kafkajs';\nconst redis = createClient();\nconst producer = new Kafka({ brokers: [] }).producer();\nexport interface Order { id: number; total: number }\nexport async function announce(order: Order) {\n  const n = await redis.publish('orders', JSON.stringify(order));\n  return n;\n}\nexport async function ship(order: Order) {\n  const meta = await producer.send({ topic: 'orders', messages: [{ value: JSON.stringify(order) }] });\n  return meta;\n}\nexport async function find(order: Order) {\n  const raw = await redis.get(`order:${order.id}`);\n  return raw;\n}\nexport async function watch(order: Order) {\n  const raw = await redis.get('orders', (err: Error, value: string) => console.log(order, value));\n  return raw;\n}\n"],
      [python, 'app/q.py', "import json\nfrom redis.asyncio import Redis\n\nclass Order:\n    id: int\n    total: float\n\nclass Bus:\n    redis: Redis\n\n    async def announce(self, order: Order):\n        n = await self.redis.publish('orders', json.dumps(order.__dict__))\n        return n\n\n    async def find(self, order: Order):\n        raw = await self.redis.get(f'order:{order.id}')\n        return raw\n\n    async def lookup(self, order: Order):\n        raw = await self.redis.get(str(order.id))\n        return raw\n"],
      [csharp, 'Q.cs', 'public class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class Bus {\n  private readonly ISubscriber _bus;\n  public async Task<long> Publish(Order order) { var n = await _bus.PublishAsync("orders", JsonSerializer.Serialize(order)); return n; }\n  public async Task<string> Find(Order order) { var raw = await _bus.GetAsync($"order:{order.Id}"); return raw; }\n  public async Task<string> Lookup(Order order) { var raw = await _bus.GetAsync(order.Id.ToString()); return raw; }\n}\n'],
      [rust, 'src/q.rs', 'use redis::AsyncCommands;\npub struct Order { pub id: i64 }\npub async fn announce(conn: &mut redis::aio::MultiplexedConnection, order: &Order) -> redis::RedisResult<i64> {\n    let n: i64 = conn.publish("orders", serde_json::to_string(order).unwrap()).await?;\n    Ok(n)\n}\npub async fn find(conn: &mut redis::aio::MultiplexedConnection, order: &Order) -> redis::RedisResult<String> {\n    let raw: String = conn.get(format!("order:{}", order.id)).await?;\n    Ok(raw)\n}\npub async fn lookup(conn: &mut redis::aio::MultiplexedConnection, order: &Order) -> redis::RedisResult<String> {\n    let raw: String = conn.get(order.id.to_string()).await?;\n    Ok(raw)\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction]));
    assert.deepStrictEqual(calls, [
      ['src/q.ts::announce', 'publish', 'write'],
      ['src/q.ts::ship', 'send', 'write'],
      ['src/q.ts::find', 'get', 'read'],
      ['src/q.ts::watch', 'get', 'read'],
      ['app/q.py::Bus.announce', 'publish', 'write'],
      ['app/q.py::Bus.find', 'get', 'read'],
      ['app/q.py::Bus.lookup', 'get', 'read'],
      ['Q.cs::Bus.Publish', 'PublishAsync', 'write'],
      ['Q.cs::Bus.Find', 'GetAsync', 'read'],
      ['Q.cs::Bus.Lookup', 'GetAsync', 'read'],
      ['src/q.rs::announce', 'publish', 'write'],
      ['src/q.rs::find', 'get', 'read'],
      ['src/q.rs::lookup', 'get', 'read'],
    ], 'a record read whole or through a field that is no key goes in, wherever it sits in the argument; a key and what a callback reads do not');
  },

  async 'a request handed a field, or a value of a function it is written inside, is no route registration, in every language'() {
    const sources = [
      [javascript, 'src/api.tsx', "import axios from 'axios';\nimport { useState } from 'react';\nimport { HttpClient } from '@angular/common/http';\nexport interface Order { id: number; total: number }\nexport class OrderService {\n  order: Order;\n  constructor(private http: HttpClient, private router: Router) {}\n  save() {\n    return this.http.post<Order>('/api/orders', this.order);\n  }\n  saveOrder(order: Order) {\n    return this.http.post<Order>('/api/orders', order);\n  }\n  wire() {\n    this.router.get('/orders', this.list);\n  }\n  list() {\n    return [];\n  }\n}\nexport function OrderForm({ initial }: { initial: Order }) {\n  const [order, setOrder] = useState<Order>(initial);\n  const submit = () => {\n    axios.post('/api/orders', order).then(() => setOrder(initial));\n  };\n  return submit;\n}\n"],
      [python, 'app/client.py', "import requests\n\nclass Order:\n    id: int\n    total: float\n\ndef make_sender(order: Order):\n    def send():\n        return requests.post('/api/orders', json=order.__dict__)\n    return send\n\ndef send_order(order: Order):\n    return requests.post('/api/orders', json=order.__dict__)\n"],
      [csharp, 'Client.cs', 'public class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class OrderClient {\n  private readonly HttpClient _http;\n  private Order _pending;\n  public Task<HttpResponseMessage> SavePending() => _http.PostAsJsonAsync("/api/orders", _pending);\n  public Task<HttpResponseMessage> Save(Order order) => _http.PostAsJsonAsync("/api/orders", order);\n}\n'],
      [rust, 'src/client.rs', 'use reqwest::blocking::Client;\npub struct Order { pub id: i64, pub total: f64 }\npub struct OrderClient { http: Client, pending: Order }\nimpl OrderClient {\n    pub fn save(&self) -> reqwest::Result<reqwest::blocking::Response> {\n        self.http.post("/api/orders").json(&self.pending).send()\n    }\n}\npub fn closure_send(http: &Client, order: &Order) {\n    let send = || http.post("/api/orders").json(order).send();\n    send().unwrap();\n}\n'],
    ];
    const calls = [];
    const routes = [];
    for (const [lang, file, source] of sources) {
      const part = await sourcePart(lang, file, source);
      calls.push(...portsOf([part]).calls.map((call) => [call.key, call.name, call.direction, call.endpoint]));
      routes.push(...routesOf([part]));
    }
    assert.deepStrictEqual(calls, [
      ['src/api.tsx::OrderService.save', 'post', 'write', '/api/orders'],
      ['src/api.tsx::OrderService.saveOrder', 'post', 'write', '/api/orders'],
      ['src/api.tsx::OrderForm > submit', 'then', 'write', '/api/orders'],
      ['app/client.py::make_sender > send', 'requests.post', 'write', '/api/orders'],
      ['app/client.py::send_order', 'requests.post', 'write', '/api/orders'],
      ['Client.cs::OrderClient.SavePending', 'PostAsJsonAsync', 'write', '/api/orders'],
      ['Client.cs::OrderClient.Save', 'PostAsJsonAsync', 'write', '/api/orders'],
      ['src/client.rs::OrderClient::save', 'send', 'write', '/api/orders'],
      ['src/client.rs::closure_send > send', 'send', 'write', '/api/orders'],
    ], 'a field read through this, self or its bare name, and a value bound by an outer function, are data, like a parameter');
    assert.deepStrictEqual(routes, ['GET /orders -> this.list'], 'a method of the class is still a handler, and no field or outer value is one');
  },

  async 'iterating a child collection of one loaded record leaves the record one, in every language'() {
    const sources = [
      [javascript, 'src/orders.ts', "import { Repository } from 'typeorm';\nexport class Line { id: number; price: number }\nexport class Order { id: number; lines: Line[] }\nexport class OrderService {\n  constructor(private orders: Repository<Order>) {}\n  async total(id: number) {\n    const order = await this.orders.findOne({ where: { id }, relations: ['lines'] });\n    return order.lines.map((line) => line.price);\n  }\n  async typed(id: number) {\n    const order: Order = await this.orders.findOne({ where: { id } });\n    return order.lines.length;\n  }\n  async all() {\n    const orders = await this.orders.find();\n    return orders.map((order) => order.id);\n  }\n}\n"],
      [python, 'app/orders.py', "from sqlalchemy.orm import Session\n\nclass Line:\n    id: int\n    price: float\n\nclass Order:\n    id: int\n    lines: list[Line]\n\nclass OrderService:\n    session: Session\n\n    def total(self, order_id: int) -> float:\n        order = self.session.get(Order, order_id)\n        return sum(line.price for line in order.lines)\n\n    def all(self):\n        orders = self.session.query(Order).all()\n        return [order.id for order in orders]\n"],
      [csharp, 'Orders.cs', 'public class Line { public int Id { get; set; } public decimal Price { get; set; } }\npublic class Order { public int Id { get; set; } public List<Line> Lines { get; set; } }\npublic class AppDb : DbContext { public DbSet<Order> Orders { get; set; } }\npublic class OrderService {\n  private readonly AppDb _db;\n  public async Task<decimal> Total(int id) {\n    var order = await _db.Orders.Include(o => o.Lines).FirstOrDefaultAsync(o => o.Id == id);\n    return order.Lines.Sum(l => l.Price);\n  }\n  public async Task<int> All() {\n    var orders = await _db.Orders.ToListAsync();\n    return orders.Sum(o => o.Id);\n  }\n}\n'],
      [rust, 'src/orders.rs', 'use sqlx::PgPool;\npub struct Line { pub id: i64, pub price: f64 }\npub struct Order { pub id: i64, pub lines: Vec<Line> }\npub async fn total(pool: &PgPool, id: i64) -> f64 {\n    let order: Order = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = $1").bind(id).fetch_one(pool).await.unwrap();\n    order.lines.iter().map(|l| l.price).sum()\n}\npub async fn all(pool: &PgPool) -> usize {\n    let rows = sqlx::query("SELECT id FROM orders").fetch_all(pool).await.unwrap();\n    rows.len()\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction, call.cardinality]));
    assert.deepStrictEqual(calls, [
      ['src/orders.ts::OrderService.total', 'findOne', 'read', 'one'],
      ['src/orders.ts::OrderService.typed', 'findOne', 'read', 'one'],
      ['src/orders.ts::OrderService.all', 'find', 'read', 'many'],
      ['app/orders.py::OrderService.total', 'get', 'read', 'one'],
      ['app/orders.py::OrderService.all', 'all', 'read', 'many'],
      ['Orders.cs::OrderService.Total', 'FirstOrDefaultAsync', 'read', 'one'],
      ['Orders.cs::OrderService.All', 'ToListAsync', 'read', 'many'],
      ['src/orders.rs::total', 'unwrap', 'read', 'one'],
      ['src/orders.rs::all', 'unwrap', 'read', 'many'],
    ], 'a field the record declares, iterated, is its child collection; the result itself iterated is many');
  },

  async 'a filter or key that is an enum, a UUID or another value that is no record keeps a store call a read, in every language'() {
    const sources = [
      [javascript, 'src/orders.ts', "import { Repository } from 'typeorm';\nexport enum Status { Open = 'open', Closed = 'closed' }\nexport class Customer { id: number; name: string }\nexport class Order { id: string; status: Status; customer: Customer }\nexport class OrderStore {\n  constructor(private repo: Repository<Order>) {}\n  async byStatus(status: Status) {\n    const found = await this.repo.find({ where: { status } });\n    return found;\n  }\n  async sameStatus(order: Order) {\n    const found = await this.repo.find({ where: { status: order.status } });\n    return found;\n  }\n  async sameCustomer(order: Order) {\n    const found = await this.repo.find({ where: { customer: order.customer } });\n    return found;\n  }\n}\n"],
      [python, 'app/orders.py', "from enum import Enum, auto\nfrom uuid import UUID\nfrom sqlalchemy import select\nfrom sqlalchemy.orm import Session\nfrom sqlalchemy.ext.asyncio import AsyncSession\n\nclass Status(str, Enum):\n    open = 'open'\n    closed = 'closed'\n\nclass Kind(Enum):\n    web = auto()\n    store = auto()\n\nclass Order:\n    id: UUID\n    status: Status\n    kind: Kind\n\nclass OrderRepo:\n    session: Session\n\n    def by_status(self, status: Status):\n        return self.session.query(Order).filter_by(status=status).all()\n\n    def by_kind(self, kind: Kind):\n        return self.session.query(Order).filter_by(kind=kind).all()\n\n    def by_uuid(self, order: Order):\n        return self.session.get(Order, order.id)\n\n    def same_status(self, order: Order):\n        return self.session.query(Order).filter_by(status=order.status).all()\n\nasync def list_by_status(session: AsyncSession, status: Status):\n    rows = await session.scalars(select(Order).where(Order.status == status))\n    return rows.all()\n"],
      [csharp, 'Orders.cs', 'public enum Status { Open, Closed }\npublic class Order { public Guid Id { get; set; } public Status Status { get; set; } }\npublic class OrderStore {\n  private readonly IDistributedCache _cache;\n  private readonly IOrderApi _api;\n  public async Task<string> ById(Order order) {\n    var raw = await _cache.GetStringAsync(order.Id.ToString());\n    return raw;\n  }\n  public async Task<string> ByStatus(Order order) {\n    var raw = await _cache.GetStringAsync(order.Status.ToString());\n    return raw;\n  }\n  public async Task<List<Order>> Find(Status status) {\n    var found = await _api.FindByStatusAsync(status);\n    return found;\n  }\n}\n'],
      [rust, 'src/orders.rs', 'use uuid::Uuid;\nuse redis::AsyncCommands;\nuse sea_orm::DatabaseConnection;\npub enum Status { Open, Closed }\npub struct Order { pub id: Uuid, pub status: Status }\npub struct OrderRepo { db: DatabaseConnection }\nimpl OrderRepo {\n    pub async fn by_status(&self, status: Status) -> Vec<Order> {\n        let found = self.db.find_by_status(status).await.unwrap();\n        found\n    }\n}\npub async fn by_uuid(conn: &mut redis::aio::MultiplexedConnection, order: &Order) -> redis::RedisResult<String> {\n    let raw: String = conn.get(order.id.to_string()).await?;\n    Ok(raw)\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction]));
    assert.deepStrictEqual(calls, [
      ['src/orders.ts::OrderStore.byStatus', 'find', 'read'],
      ['src/orders.ts::OrderStore.sameStatus', 'find', 'read'],
      ['src/orders.ts::OrderStore.sameCustomer', 'find', 'write'],
      ['app/orders.py::OrderRepo.by_status', 'all', 'read'],
      ['app/orders.py::OrderRepo.by_kind', 'all', 'read'],
      ['app/orders.py::OrderRepo.by_uuid', 'get', 'read'],
      ['app/orders.py::OrderRepo.same_status', 'all', 'read'],
      ['app/orders.py::list_by_status', 'scalars', 'read'],
      ['app/orders.py::list_by_status', 'where', 'read'],
      ['Orders.cs::OrderStore.ById', 'GetStringAsync', 'read'],
      ['Orders.cs::OrderStore.ByStatus', 'GetStringAsync', 'read'],
      ['Orders.cs::OrderStore.Find', 'FindByStatusAsync', 'read'],
      ['src/orders.rs::OrderRepo::by_status', 'unwrap', 'read'],
      ['src/orders.rs::by_uuid', 'get', 'read'],
    ], 'an enum, a UUID or a Guid picks what to read, while a field holding a whole record still goes in');
    const rs = await sourcePart(rust, 'src/kinds.rs', 'pub enum Status { Open, Closed }\npub enum Event { Created(Order), Closed { id: i64 } }\npub struct Order { pub id: i64 }\n');
    const py = await sourcePart(python, 'app/kinds.py', 'import enum\n\nclass Kind(enum.IntEnum):\n    a = 1\n\nclass Order:\n    id: int\n');
    assert.deepStrictEqual([...rs.declarations, ...py.declarations].map((declaration) => [declaration.name, declaration.enum]), [['Status', true], ['Event', false], ['Order', false], ['Kind', true], ['Order', false]], 'only an enum whose variants carry no data, or an Enum subclass, is a set of plain values');
  },

  async 'a key of a record a store call read earlier, held with no declared type, keeps a later store call a read, in every language'() {
    const sources = [
      [javascript, 'src/orders.ts', "import { Repository } from 'typeorm';\nimport { createClient } from 'redis';\nconst redis = createClient();\nexport class Customer { id: number; name: string }\nexport class Order { id: number; total: number; customer: Customer }\nexport class Line { id: number; orderId: number }\nexport class OrderService {\n  constructor(private orders: Repository<Order>, private lines: Repository<Line>) {}\n  async detail(id: number) {\n    const order = await this.orders.findOneBy({ id });\n    const lines = await this.lines.findBy({ orderId: order.id });\n    const raw = await redis.get(String(order.id));\n    return { order, lines, raw };\n  }\n  async byCustomer(id: number) {\n    const order = await this.orders.findOneBy({ id });\n    const others = await this.orders.find({ where: { customer: order.customer } });\n    return others;\n  }\n}\n"],
      [python, 'app/orders.py', "from sqlalchemy.orm import Session\n\nclass Order:\n    id: int\n    total: float\n\nclass Line:\n    id: int\n    order_id: int\n\ndef detail(session: Session, order_id: int):\n    order = session.get(Order, order_id)\n    lines = session.query(Line).filter_by(order_id=order.id).all()\n    return order, lines\n\ndef detail_query(session: Session, order_id: int):\n    order = session.query(Order).filter(Order.id == order_id).first()\n    lines = session.query(Line).filter(Line.order_id == order.id).all()\n    return order, lines\n"],
      [csharp, 'Orders.cs', 'public class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class Line { public int Id { get; set; } public int OrderId { get; set; } }\npublic class AppDb : DbContext { public DbSet<Order> Orders { get; set; } public DbSet<Line> Lines { get; set; } }\npublic class OrderService {\n  private readonly AppDb _db;\n  public async Task<Line> Detail(int id) {\n    var order = await _db.Orders.FindAsync(id);\n    var line = await _db.Lines.FindAsync(order.Id);\n    return line;\n  }\n}\n'],
      [rust, 'src/orders.rs', 'use redis::AsyncCommands;\npub struct Order { pub id: i64, pub customer_id: i64 }\npub async fn detail(pool: &sqlx::PgPool, conn: &mut redis::aio::MultiplexedConnection, id: i64) -> Result<String, sqlx::Error> {\n    let order = sqlx::query_as::<_, Order>("SELECT * FROM orders WHERE id = $1").bind(id).fetch_one(pool).await?;\n    let cached: String = conn.get(order.customer_id).await.unwrap();\n    Ok(cached)\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction]));
    assert.deepStrictEqual(calls, [
      ['src/orders.ts::OrderService.detail', 'findOneBy', 'read'],
      ['src/orders.ts::OrderService.detail', 'findBy', 'read'],
      ['src/orders.ts::OrderService.detail', 'get', 'read'],
      ['src/orders.ts::OrderService.byCustomer', 'findOneBy', 'read'],
      ['src/orders.ts::OrderService.byCustomer', 'find', 'write'],
      ['app/orders.py::detail', 'get', 'read'],
      ['app/orders.py::detail', 'all', 'read'],
      ['app/orders.py::detail_query', 'first', 'read'],
      ['app/orders.py::detail_query', 'all', 'read'],
      ['Orders.cs::OrderService.Detail', 'FindAsync', 'read'],
      ['Orders.cs::OrderService.Detail', 'FindAsync', 'read'],
      ['src/orders.rs::detail', 'fetch_one', 'read'],
      ['src/orders.rs::detail', 'unwrap', 'read'],
    ], 'the record the earlier store call named tells which fields are keys; a field holding a whole record still goes in');
  },

  async 'a key declared on a base type the record extends keeps a store call a read, in TypeScript, C# and Python'() {
    const sources = [
      [javascript, 'src/orders.ts', "import { Repository } from 'typeorm';\nexport class Customer { id: number; name: string }\nexport abstract class BaseEntity { id: number; createdAt: Date; owner: Customer }\nexport class Order extends BaseEntity { total: number; status: string }\nexport class Line extends BaseEntity { orderId: number; price: number }\nexport class OrderService {\n  constructor(private orders: Repository<Order>, private lines: Repository<Line>) {}\n  async linesOf(order: Order) {\n    const lines = await this.lines.findBy({ orderId: order.id });\n    return lines;\n  }\n  async sameOwner(order: Order) {\n    const found = await this.orders.find({ where: { owner: order.owner } });\n    return found;\n  }\n}\n"],
      [csharp, 'Orders.cs', 'public class Customer { public int Id { get; set; } public string Name { get; set; } }\npublic abstract class Entity { public int Id { get; set; } public DateTime CreatedAt { get; set; } }\npublic abstract class Owned : Entity { public Customer Owner { get; set; } }\npublic class Order : Owned { public decimal Total { get; set; } public string Status { get; set; } }\npublic class AppDb : DbContext { public DbSet<Order> Orders { get; set; } }\npublic class OrderService {\n  private readonly AppDb _db;\n  private readonly IOrderApi _api;\n  public async Task<Order> Reload(Order order) {\n    var found = await _db.Orders.FindAsync(order.Id);\n    return found;\n  }\n  public async Task<List<Order>> SameOwner(Order order) {\n    var found = await _api.FindByOwnerAsync(order.Owner);\n    return found;\n  }\n}\n'],
      [python, 'app/orders.py', "from sqlalchemy.orm import Session, Mapped\n\nclass Customer:\n    id: Mapped[int]\n    name: Mapped[str]\n\nclass Base:\n    id: Mapped[int]\n    owner: Customer\n\nclass Order(Base):\n    total: Mapped[float]\n\nclass Line(Base):\n    order_id: Mapped[int]\n\ndef lines_of(session: Session, order: Order):\n    return session.query(Line).filter_by(order_id=order.id).all()\n\ndef same_owner(session: Session, order: Order):\n    return session.query(Order).filter_by(owner=order.owner).all()\n"],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction]));
    assert.deepStrictEqual(calls, [
      ['src/orders.ts::OrderService.linesOf', 'findBy', 'read'],
      ['src/orders.ts::OrderService.sameOwner', 'find', 'write'],
      ['Orders.cs::OrderService.Reload', 'FindAsync', 'read'],
      ['Orders.cs::OrderService.SameOwner', 'FindByOwnerAsync', 'write'],
      ['app/orders.py::lines_of', 'all', 'read'],
      ['app/orders.py::same_owner', 'all', 'write'],
    ], 'a key the base type declares picks what to read; a base field holding a whole record still goes in');
  },

  async 'a key declared with no written type and set by a call keeps a store call a read in Python, unless the call names a record'() {
    const models = "from sqlalchemy import Column, Integer, String, ForeignKey\nfrom sqlalchemy.orm import relationship\n\nclass Customer(Base):\n    __tablename__ = 'customers'\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n    orders = relationship('Order')\n\nclass Order(Base):\n    __tablename__ = 'orders'\n    id = Column(Integer, primary_key=True)\n    customer_id = Column(Integer, ForeignKey('customers.id'))\n    customer = relationship(Customer)\n";
    const repo = "from sqlalchemy.orm import Session\nfrom app.models import Customer, Order\n\ndef orders_for(session: Session, customer: Customer):\n    return session.query(Order).filter(Order.customer_id == customer.id).all()\n\ndef by_customer(db: Session, customer_id: int):\n    customer = db.query(Customer).filter(Customer.id == customer_id).first()\n    orders = db.query(Order).filter_by(customer_id=customer.id).all()\n    return orders\n\ndef same_customer(db: Session, order: Order):\n    return db.query(Order).filter_by(customer=order.customer).all()\n";
    const parts = [await sourcePart(python, 'app/models.py', models), await sourcePart(python, 'app/repo.py', repo)];
    assert.deepStrictEqual(parts[0].declarations[1].fields.map((field) => [field.name, field.type, field.names]), [
      ['id', null, ['Column', 'Integer']],
      ['customer_id', null, ['Column', 'Integer']],
      ['customer', null, ['relationship', 'Customer']],
    ]);
    assert.deepStrictEqual(portsOf(parts).calls.map((call) => [call.key, call.name, call.direction]), [
      ['app/repo.py::orders_for', 'all', 'read'],
      ['app/repo.py::by_customer', 'first', 'read'],
      ['app/repo.py::by_customer', 'all', 'read'],
      ['app/repo.py::same_customer', 'all', 'write'],
    ], 'a column set by a call that names no record is a key; a relationship to a record still goes in');
  },

  async 'a literal argument like null, undefined, true or None names no handler, so the request stays a port call'() {
    const sources = [
      [javascript, 'src/api.js', "import axios from 'axios';\nexport function logout() {\n  return axios.post('/api/logout', null, { withCredentials: true });\n}\nexport function refresh() {\n  return axios.post('/api/auth/refresh', null).then((r) => r.data);\n}\nexport function leave() {\n  return axios.post('/api/leave', undefined);\n}\nexport function legacy(done) {\n  const xhr = new XMLHttpRequest();\n  xhr.open('GET', '/api/orders', true);\n  xhr.onload = () => done(JSON.parse(xhr.responseText));\n  xhr.send(null);\n}\n"],
      [csharp, 'Client.cs', 'public class OrdersClient {\n    private readonly HttpClient _http;\n    public Task<HttpResponseMessage> Close() => _http.PostAsync("/api/x", null);\n}\n'],
      [python, 'app/client.py', 'import requests\n\ndef close():\n    return requests.post("/api/x", None, verify=False)\n\ndef flag():\n    return requests.post("/api/y", True)\n'],
    ];
    const parts = [];
    for (const [lang, file, source] of sources) parts.push(await sourcePart(lang, file, source));
    const literals = parts.flatMap((part) => part.functions).flatMap((fn) => fn.calls).flatMap((fact) => fact.args).filter((arg) => /^(null|undefined|true|false|None|True|False)$/.test(arg.ref || ''));
    assert.deepStrictEqual(literals, [], 'no literal argument reads as a name');
    const calls = [];
    for (const part of parts) calls.push(...portsOf([part]).calls.map((call) => [call.key, call.name, call.endpoint]));
    assert.deepStrictEqual(calls, [
      ['src/api.js::logout', 'post', '/api/logout'],
      ['src/api.js::refresh', 'then', '/api/auth/refresh'],
      ['src/api.js::leave', 'post', '/api/leave'],
      ['src/api.js::legacy', 'open', '/api/orders'],
      ['src/api.js::legacy', 'send', null],
      ['Client.cs::OrdersClient.Close', 'PostAsync', '/api/x'],
      ['app/client.py::close', 'requests.post', '/api/x'],
      ['app/client.py::flag', 'requests.post', '/api/y'],
    ], 'a request with a literal argument is no route registration');
  },

  async 'a constructed object goes in only when its type is a data record, whatever the call does with its result, in every language'() {
    const sources = [
      [csharp, 'Svc.cs', 'public class Order { public int Id { get; set; } public int CustomerId { get; set; } }\npublic class OrdersByCustomerSpec : Specification<Order> { public OrdersByCustomerSpec(int id) { Query.Where(o => o.CustomerId == id); } }\npublic record OrderPlaced(int Id);\npublic class OrderService {\n  private readonly IRepository<Order> _repo;\n  private readonly IBus _bus;\n  public async Task Refresh(int id) { await _repo.RunAsync(new OrdersByCustomerSpec(id)); }\n  public async Task<List<Order>> ForCustomer(int id) { return await _repo.ListAsync(new OrdersByCustomerSpec(id)); }\n  public async Task<List<Order>> ForCustomerHeld(int id) {\n    var spec = new OrdersByCustomerSpec(id);\n    var found = await _repo.ListAsync(spec);\n    return found;\n  }\n  public async Task<List<Order>> ForOrder(Order o) { return await _repo.ListAsync(new OrdersByCustomerSpec(o.CustomerId)); }\n  public async Task<List<Order>> Like(Order o) { return await _repo.ListAsync(new SameAsSpec(o)); }\n  public async Task<Order?> One(Order o) { return await _repo.GetByIdAsync(o.Id); }\n  public async Task<Order> Store(int id, int customerId) {\n    var saved = await _repo.SaveAsync(new Order { Id = id, CustomerId = customerId });\n    return saved;\n  }\n  public async Task Announce(int id) { await _bus.Publish(new OrderPlaced(id)); }\n}\n'],
      [csharp, 'Repo.cs', 'public class Order { public string Id { get; set; } public string Status { get; set; } }\npublic class OrderRepo {\n  private readonly IMongoCollection<Order> _orders;\n  public async Task<List<Order>> All() { return await _orders.Find(new BsonDocument()).ToListAsync(); }\n  public async Task<List<Order>> Open() { return await _orders.Find(new BsonDocument("status", "open")).ToListAsync(); }\n  public async Task<Order> One(string id) { return await _orders.Find(o => o.Id == id).FirstOrDefaultAsync(); }\n  public async Task Add(Order o) { await _orders.InsertOneAsync(o); }\n}\n'],
      [csharp, 'D.cs', 'public class Order { public int Id { get; set; } }\npublic class Repo {\n  private readonly IDbConnection _conn;\n  public async Task<IEnumerable<Order>> ForCustomer(int id) { return await _conn.QueryAsync<Order>("GetOrders", new { CustomerId = id }, commandType: CommandType.StoredProcedure); }\n  public async Task<Order?> Find(int id) { return await _conn.QuerySingleOrDefaultAsync<Order>("GetOrder", new DynamicParameters(new { Id = id }), commandType: CommandType.StoredProcedure); }\n  public async Task Close(int id) { await _conn.ExecuteAsync("CloseOrder", new DynamicParameters(new { Id = id }), commandType: CommandType.StoredProcedure); }\n  public async Task Put(Order o) { await _conn.ExecuteAsync("PutOrder", new DynamicParameters(o), commandType: CommandType.StoredProcedure); }\n}\n'],
      [javascript, 'src/orders.ts', "import { Repository } from 'typeorm';\nexport class Order { id: number; total: number }\nexport class OrderService {\n  constructor(private repo: Repository<Order>) {}\n  async page(n: number) {\n    const found = await this.repo.find(new PageOptions(n));\n    return found;\n  }\n  async like(order: Order) {\n    return this.repo.find(new SameAs(order));\n  }\n  async refresh(n: number) {\n    await this.repo.query(new PageOptions(n));\n  }\n  async store(id: number, total: number) {\n    const saved = await this.repo.save(new Order(id, total));\n    return saved;\n  }\n}\n"],
      [javascript, 'src/orders.js', "export class Order {\n  id;\n  total;\n  constructor(id, total) { this.id = id; this.total = total; }\n}\nexport class OrderService {\n  constructor(repo) { this.repo = repo; }\n  async page(n) {\n    return this.repo.find(new PageOptions(n));\n  }\n  async store(id, total) {\n    const saved = await this.repo.save(new Order(id, total));\n    return saved;\n  }\n}\n"],
      [python, 'app/repo.py', "class Order(Base):\n    __tablename__ = 'orders'\n    id: int\n    total: float\n\nasync def page(repo: AsyncRepo, cid: int) -> list[Order]:\n    return await repo.list(ByCustomer(cid))\n\nasync def page_held(repo: AsyncRepo, cid: int) -> list[Order]:\n    spec = ByCustomer(cid)\n    return await repo.list(spec)\n\nasync def like(repo: AsyncRepo, o: Order) -> list[Order]:\n    return await repo.list(SameAs(o))\n\nasync def store(repo: AsyncRepo, id: int, total: float) -> Order:\n    saved = await repo.put(Order(id=id, total=total))\n    return saved\n\nasync def keep(session: AsyncSession, id: int, total: float):\n    session.add(Order(id=id, total=total))\n\nasync def sweep(repo: AsyncRepo, cid: int):\n    await repo.scan(ByCustomer(cid))\n"],
      [rust, 'src/repo.rs', 'pub struct Order { pub id: i64, pub total: f64 }\nimpl Order { pub fn new(id: i64, total: f64) -> Self { Order { id, total } } }\npub async fn page(repo: &Repo, cid: i64) -> Result<Vec<Order>, Error> {\n    let found = repo.find(ByCustomer::new(cid)).await?;\n    Ok(found)\n}\npub async fn filtered(repo: &Repo, n: i64) -> Result<Vec<Order>, Error> {\n    let found = repo.find(Filter { n }).await?;\n    Ok(found)\n}\npub async fn like(repo: &Repo, o: &Order) -> Result<Vec<Order>, Error> {\n    let found = repo.find(SameAs::new(o)).await?;\n    Ok(found)\n}\npub async fn store(repo: &Repo, id: i64, total: f64) -> Result<Order, Error> {\n    let saved = repo.put(Order::new(id, total)).await?;\n    Ok(saved)\n}\npub async fn keep(repo: &Repo, id: i64, total: f64) -> Result<Order, Error> {\n    let saved = repo.put(Order { id, total }).await?;\n    Ok(saved)\n}\npub async fn keep_held(repo: &Repo, id: i64, total: f64) -> Result<Order, Error> {\n    let order = Order::new(id, total);\n    let saved = repo.put(order).await?;\n    Ok(saved)\n}\npub async fn sweep(repo: &Repo, n: i64) -> Result<(), Error> {\n    repo.scan(Filter { n }).await?;\n    Ok(())\n}\npub async fn sweep2(repo: &Repo, cid: i64) -> Result<(), Error> {\n    repo.scan(ByCustomer::new(cid)).await?;\n    Ok(())\n}\n'],
    ];
    const calls = [];
    for (const [lang, file, source] of sources) calls.push(...portsOf([await sourcePart(lang, file, source)]).calls.map((call) => [call.key, call.name, call.direction]));
    assert.deepStrictEqual(calls, [
      ['Svc.cs::OrderService.Refresh', 'RunAsync', null],
      ['Svc.cs::OrderService.ForCustomer', 'ListAsync', 'read'],
      ['Svc.cs::OrderService.ForCustomerHeld', 'ListAsync', 'read'],
      ['Svc.cs::OrderService.ForOrder', 'ListAsync', 'read'],
      ['Svc.cs::OrderService.Like', 'ListAsync', 'write'],
      ['Svc.cs::OrderService.One', 'GetByIdAsync', 'read'],
      ['Svc.cs::OrderService.Store', 'SaveAsync', 'write'],
      ['Svc.cs::OrderService.Announce', 'Publish', 'write'],
      ['Repo.cs::OrderRepo.All', 'ToListAsync', 'read'],
      ['Repo.cs::OrderRepo.Open', 'ToListAsync', 'read'],
      ['Repo.cs::OrderRepo.One', 'FirstOrDefaultAsync', 'read'],
      ['Repo.cs::OrderRepo.Add', 'InsertOneAsync', 'write'],
      ['D.cs::Repo.ForCustomer', 'QueryAsync', 'read'],
      ['D.cs::Repo.Find', 'QuerySingleOrDefaultAsync', 'read'],
      ['D.cs::Repo.Close', 'ExecuteAsync', null],
      ['D.cs::Repo.Put', 'ExecuteAsync', 'write'],
      ['src/orders.ts::OrderService.page', 'find', 'read'],
      ['src/orders.ts::OrderService.like', 'find', 'write'],
      ['src/orders.ts::OrderService.refresh', 'query', null],
      ['src/orders.ts::OrderService.store', 'save', 'write'],
      ['src/orders.js::OrderService.page', 'find', 'read'],
      ['src/orders.js::OrderService.store', 'save', 'write'],
      ['app/repo.py::page', 'list', 'read'],
      ['app/repo.py::page_held', 'list', 'read'],
      ['app/repo.py::like', 'list', 'write'],
      ['app/repo.py::store', 'put', 'write'],
      ['app/repo.py::keep', 'add', 'write'],
      ['app/repo.py::sweep', 'scan', null],
      ['src/repo.rs::page', 'find', 'read'],
      ['src/repo.rs::filtered', 'find', 'read'],
      ['src/repo.rs::like', 'find', 'write'],
      ['src/repo.rs::store', 'put', 'write'],
      ['src/repo.rs::keep', 'put', 'write'],
      ['src/repo.rs::keep_held', 'put', 'write'],
      ['src/repo.rs::sweep', 'scan', null],
      ['src/repo.rs::sweep2', 'scan', null],
    ], 'a constructed object that is no data record, like a specification, a filter document or a parameter object, picks what the call works on unless a whole record is put into it, while a constructed record goes in');
  },
};
