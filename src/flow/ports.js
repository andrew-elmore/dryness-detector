const { verbOf, sqlOf, locatorOf, routeLiteral, isLocator } = require('./boundaries');
const { words, typeName, readType } = require('./identity');
const { tailNames, globMatch } = require('./taxonomy');
const { languageName } = require('../extract');

const PORT_NOUNS = { repo: 'store', repository: 'store', dao: 'store', db: 'store', context: 'store', session: 'store', store: 'store', client: 'http', api: 'http', cache: 'cache', queue: 'queue' };
const CALLED_NOUNS = { repo: 'store', repository: 'store', dao: 'store', db: 'store', client: 'http', api: 'http', cache: 'cache', queue: 'queue', fetch: 'http', request: 'http', ajax: 'http' };
const CERTAIN = new Set(['awaited', 'sql', 'url', 'entity', 'stdlib', 'config', 'known']);
const IN_MEMORY = new Set(['PARSE', 'SERIALIZE']);
const SELF_NAMES = new Set(['this', 'self', 'Self']);
const MAX_IMPORT_HOPS = 8;
const MAX_READ_THROUGH = 3;
const CLASS_ORDER = ['custom', 'store', 'http', 'file', 'process', 'net', 'cache', 'queue', 'unknown'];
const SQL_DIRECTIONS = { select: ['read', null], insert: ['write', 'create'], update: ['write', 'update'], merge: ['write', 'update'], delete: ['write', 'delete'] };
const HTTP_DIRECTIONS = { GET: ['read', null], HEAD: ['read', null], POST: ['write', 'create'], PUT: ['write', 'update'], PATCH: ['write', 'update'], DELETE: ['write', 'delete'] };
const WRITE_FAMILIES = {
  add: 'create', insert: 'create', create: 'create', append: 'create', update: 'update', patch: 'update', upsert: 'update', set: 'update',
  delete: 'delete', remove: 'delete', destroy: 'delete', unlink: 'delete', rm: 'delete', rmdir: 'delete', rmtree: 'delete', write: null,
};
const WRITE_WORDS = new Set(['insert', 'append', 'update', 'patch', 'upsert', 'delete', 'remove', 'destroy', 'unlink', 'rm', 'rmdir', 'rmtree', 'write']);
const OPEN_MODE = /^(?=.*[rwax])[rwaxbtU+]{1,4}$/;
const MANY_USES = new Set([
  'map', 'filter', 'foreach', 'for_each', 'reduce', 'some', 'every', 'flatmap', 'flat_map', 'find', 'findindex', 'includes',
  'contains', 'select', 'selectmany', 'where', 'any', 'all', 'count', 'sum', 'min', 'max', 'orderby', 'orderbydescending',
  'tolist', 'toarray', 'iter', 'iter_mut', 'into_iter', 'len', 'length', 'is_empty', 'isempty', 'sorted', 'list',
  'enumerate', 'sort', 'sort_by', 'first', 'last', 'slice', 'skip', 'take', 'retain', 'collect', 'zip',
]);

/**
 * What the port check needs to know about the codebase.
 * @typedef {object} PortContext
 * @property {(file: string) => import('../core').TypeVocabulary} vocabOf the type vocabulary of a file's language
 * @property {Map<string, import('../core').Declaration[]>} declarations the codebase's declarations, by name
 * @property {Map<string, Map<string, import('../core').Binding>>} bindings the names each file binds at its top level,
 *   by file and name
 * @property {(fact: import('../core').CallFact, fn: object) => boolean} [resolves] whether a call goes to code in the
 *   codebase; until calls are linked, none do
 * @property {(fact: import('../core').CallFact, fn: object) => boolean} [byName] whether a call's link to code in the
 *   codebase was found by the method's name and number of arguments alone, so located evidence outweighs it
 * @property {string[]} [ports] module, type or root names the configuration says are ports
 * @property {Map<string, string[]>} [usings] the namespaces each file's plain using directives bring in, by file
 * @property {{'store.read'?: string[], 'store.write'?: string[]}} [boundaries] receiver.name globs the configuration
 *   says read or write the store, like MyDb.Fetch*
 * @property {(file: string) => string|null} [moduleOf] the module other files import a file's top-level names from,
 *   written as a binding writes it; without it an imported root is known by its module
 * @property {(file: string, spec: string) => string|null} [resolveModule] the file of the codebase a module written in a
 *   file names, as the file's language reads it, like a relative path or a path alias; null for a package
 * @property {import('./recognizers').Recognized} [recognized] what the optional recognizers that are on tell, like
 *   what a chain on a known data-access library is
 */

/**
 * The files of the codebase by the module their top-level names are imported from, also by each end of that module
 * after a separator, so a binding of app.db can find src/app/db.py, whose module is src.app.db.
 * @typedef {{exact: Map<string, string[]>, tail: Map<string, string[]>}} ModuleIndex
 */

/**
 * One call on a port: the last call of a method chain whose root is the port.
 * @typedef {object} PortCall
 * @property {string} key the function's key
 * @property {string} file
 * @property {number} pos where the call starts
 * @property {number} end where the call ends
 * @property {string} name the name called
 * @property {string} port the port's id: the root's type, the standard-library name it matched, file#root for a root
 *   a file of the codebase defines at its top level, in that file and in every file that imports it, the module an
 *   imported root comes from with the name imported from it when no file of the codebase defines it, file#root for a
 *   root reached through this or self, the function's key with #root for a root a function binds, or the root's name
 *   for one nothing in the file binds, like a global or a type
 * @property {string} class store, http, file, process, net, cache, queue, custom or unknown
 * @property {boolean} certain false for a port with only a repository-like or client-like name
 * @property {string[]} evidence what this chain shows: awaited, sql, url, locator (a URL whose result is dropped),
 *   entity, stdlib, config, known (a data-access library a recognizer knows), noun
 * @property {'read'|'write'|null} direction
 * @property {'create'|'update'|'delete'|null} verb the write verb class
 * @property {'config'|'sql'|'known'|'http'|'mode'|'flow'|'name'|null} by what decided the direction: a configured
 *   store boundary, a SQL verb, the names of a known data-access library, an HTTP method, a file open mode, data going
 *   in or the result going on, or a name that says a write on its own
 * @property {'one'|'many'|null} cardinality how many records it gives back: as cardinalityOf tells, or else as a known
 *   data-access library says its call does, like Sequelize findByPk
 * @property {string[]} tables the store tables or entity sets the chain names
 * @property {boolean} paged whether a SQL text of the chain returns one page of rows, like one with LIMIT
 * @property {string[]} entities the declared records the chain names
 * @property {string|null} endpoint the normalized URL of an HTTP call
 * @property {string|null} template the URL of an HTTP call with {i} for parameters a caller fills in
 * @property {string|null} method the HTTP method of an HTTP call, in capitals, as requestMethod tells
 * @property {string[]} [checks] the operations the call itself does to what it gives back, as a known data-access
 *   library says, like NULL_GUARD for a read that fails when it finds nothing
 */

/**
 * The key of a call by where it is.
 * @param {{pos: number, end: number}} place
 * @returns {string}
 */
function placeKey(place) {
  return `${place.pos}:${place.end}`;
}

/**
 * The method chains of a function's calls, each from the call on the root object to the call whose result goes on,
 * like _db.Orders.Where(...).ToListAsync().
 * @param {import('../core').CallFact[]} calls
 * @returns {import('../core').CallFact[][]}
 */
function chainsOf(calls) {
  const places = new Set(calls.map((fact) => placeKey(fact.call)));
  const receiverOf = new Map();
  for (const fact of calls) if (fact.into && fact.into.argIndex === -1) receiverOf.set(placeKey(fact.into), fact);
  return calls.filter((fact) => !(fact.into && fact.into.argIndex === -1 && places.has(placeKey(fact.into)))).map((end) => {
    const chain = [end];
    for (let inner = receiverOf.get(placeKey(end.call)); inner; inner = receiverOf.get(placeKey(inner.call))) chain.unshift(inner);
    return chain;
  });
}

/**
 * Whether a chain's result is handed to another call as an argument, as a route or router is handed to the call that
 * mounts it.
 * @param {import('../core').CallFact[]} chain
 * @returns {boolean}
 */
function handedOn(chain) {
  const { into } = chain[chain.length - 1];
  return Boolean(into) && into.argIndex >= 0;
}

/**
 * Whether a chain's result is handed to another call as an argument, directly or through a variable that holds it,
 * like app in `let app = Router::new().nest("/api", routes()).layer(cors); axum::serve(listener, app)`.
 * @param {import('../core').CallFact[]} chain
 * @param {{name: string, def: import('../core').FlowEvent}|null} holder the variable that holds the chain's result
 * @param {object} fn
 * @returns {boolean}
 */
function passedOn(chain, holder, fn) {
  return handedOn(chain) || (Boolean(holder) && usesAfter(fn, holder.name, holder.def).some((use) => use.call && use.call.argIndex >= 0));
}

/**
 * Whether an argument hands a call a handler rather than data: a function written in place; a name or path that holds
 * no data, as holds tells, like list_orders, handlers::list_orders or views.list; a variable that holds routes, like
 * router once router.get('/orders', list) is called on it; or a list written in place that reads nothing but such
 * names, like [auth, handlers.list].
 * @param {import('../core').ArgumentFact} arg
 * @param {object} fn
 * @param {(ref: string) => boolean} holds whether a name or path holds data
 * @param {Set<string>} routes the variables of the function that hold routes
 * @returns {boolean}
 */
function handsOver(arg, fn, holds, routes) {
  const handler = (ref) => !holds(ref) || routes.has(ref.split(/::|\./)[0]);
  if (arg.kind === 'function') return true;
  if (arg.ref) return handler(arg.ref);
  if (arg.kind !== 'array' || !arg.span) return false;
  const read = [...fn.events].filter(([, list]) => list.some((event) => event.kind === 'use' && event.pos >= arg.span[0] && event.pos < arg.span[1]));
  return read.length > 0 && read.every(([name]) => handler(name));
}

/**
 * Whether a call hands over a handler: an argument of it does, as hands tells, or a chain handed to it as an argument
 * binds one at any depth and has a verb-named call or a function written in place, like get(handlers::list) in
 * .route("/orders", get(handlers::list)) or web::get().to(list_orders) in .route(web::get().to(list_orders)).
 * @param {import('../core').CallFact} fact
 * @param {Map<string, import('../core').CallFact[][]>} given the chains handed to each call as arguments, by place key
 * @param {(arg: import('../core').ArgumentFact) => boolean} hands whether an argument hands over a handler
 * @returns {boolean}
 */
function bindsHandler(fact, given, hands) {
  if (fact.args.some(hands)) return true;
  return (given.get(placeKey(fact.call)) || []).some((chain) => chain.some((step) => verbOf(step.call.name) || step.args.some((arg) => arg.kind === 'function')) && chain.some((step) => bindsHandler(step, given, hands)));
}

/**
 * Whether a chain that no awaited call is in registers routes rather than sends a request, given the chains and
 * variables already known to: a call with a route literal binds a handler, as bindsHandler tells, or is followed by a
 * verb-named call that does, like router.route('/orders').get(list); it is called on a variable that holds routes and
 * a call in it carries a route literal or binds a handler, or on a variable that holds a chain with a route literal
 * and a verb-named call in it binds a handler, like orders.get(list) after `const orders = router.route('/orders')`;
 * its result is held in a variable that holds routes, like api in `var api = app.MapGroup("/api")`; it only builds a
 * route and its result is passed on, as buildsRoute and passedOn tell; a call in it is handed a chain that registers
 * routes, like App::new().service(web::scope("/api").service(list)); or its result is handed to a call of a chain
 * that registers routes, like api::routes() in .nest("/api", api::routes()).
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {object} known
 * @param {Set<import('../core').CallFact[]>} known.marked the chains known to register routes
 * @param {Set<string>} known.routes the variables known to hold routes
 * @param {Set<string>} known.routed the variables that hold a chain with a route literal
 * @param {Map<import('../core').CallFact[], {name: string, def: object}|null>} known.holders the variable that holds
 *   each chain's result
 * @param {Map<string, import('../core').CallFact[][]>} known.given the chains handed to each call, by place key
 * @param {(arg: import('../core').ArgumentFact) => boolean} known.hands whether an argument hands over a handler
 * @param {(arg: import('../core').ArgumentFact) => boolean} known.named whether an argument names a handler
 * @returns {boolean}
 */
function registers(chain, fn, known) {
  const { marked, routes, routed, holders, given, hands, named } = known;
  const binds = (fact) => bindsHandler(fact, given, hands);
  const root = rootOf(chain);
  const on = root && !root.root.includes('.') ? root.root : null;
  const holder = holders.get(chain);
  const into = handedOn(chain) ? placeKey(chain[chain.length - 1].into) : null;
  return chain.some((fact, index) => routeLiteral(fact) && (binds(fact) || chain.slice(index + 1).some((step) => verbOf(step.call.name) && binds(step))))
    || (routes.has(on) && chain.some((fact) => routeLiteral(fact) || binds(fact)))
    || (routed.has(on) && chain.some((fact) => verbOf(fact.call.name) && binds(fact)))
    || (Boolean(holder) && routes.has(holder.name))
    || (passedOn(chain, holder, fn) && buildsRoute(chain, named))
    || chain.some((fact) => (given.get(placeKey(fact.call)) || []).some((inner) => marked.has(inner)))
    || (into !== null && [...marked].some((outer) => outer.some((fact) => placeKey(fact.call) === into)));
}

/**
 * The calls of a function that register routes rather than send requests: every call of each chain that registers
 * routes, as registers tells, worked out until no more chains or variables are found. A variable holds routes once a
 * chain that registers routes is called on it or held in it. A chain that a call in it is awaited never registers
 * routes.
 * @param {object} fn
 * @param {(ref: string) => boolean} holds whether a name or path holds data, as dataHolder tells
 * @returns {Set<string>} their place keys
 */
function registeringCalls(fn, holds) {
  const locals = new Set([...fn.events].filter(([, list]) => list.some((event) => event.kind === 'def')).map(([name]) => name));
  const chains = chainsOf(fn.calls);
  const routes = new Set();
  const given = new Map();
  for (const chain of chains.filter(handedOn)) {
    const key = placeKey(chain[chain.length - 1].into);
    given.set(key, [...(given.get(key) || []), chain]);
  }
  const holders = new Map(chains.map((chain) => [chain, definedBy(chain[chain.length - 1], fn)]));
  const routed = new Set(chains.filter((chain) => holders.get(chain) && chain.some((fact) => routeLiteral(fact))).map((chain) => holders.get(chain).name));
  const known = {
    marked: new Set(),
    routes,
    routed,
    holders,
    given,
    hands: (arg) => handsOver(arg, fn, holds, routes),
    named: (arg) => Boolean(arg.ref) && !holds(arg.ref),
  };
  const open = chains.filter((chain) => !chain.some((fact) => fact.call.awaited));
  for (let grown = true; grown;) {
    const found = open.filter((chain) => !known.marked.has(chain) && registers(chain, fn, known));
    found.forEach((chain) => known.marked.add(chain));
    const before = routes.size;
    for (const chain of found) {
      const root = rootOf(chain);
      if (root && locals.has(root.root)) routes.add(root.root);
      if (holders.get(chain)) routes.add(holders.get(chain).name);
    }
    grown = found.length > 0 || routes.size > before;
  }
  return new Set([...known.marked].flatMap((chain) => chain.map((fact) => placeKey(fact.call))));
}

/**
 * Whether a chain only builds a route: a verb-named call given nothing, like web::get(), is followed by a call handed
 * a handler by name, like .to(list_orders); or a call with a route literal is followed by a call named for no verb
 * that is handed nothing but handlers by name, like web::scope("/api").service(get_order),
 * web::scope("/admin").configure(admin) or Router::new().nest("/api", routes()).layer(cors). Only asked for a chain
 * that no awaited call is in.
 * @param {import('../core').CallFact[]} chain
 * @param {(arg: import('../core').ArgumentFact) => boolean} named whether an argument names a handler
 * @returns {boolean}
 */
function buildsRoute(chain, named) {
  return chain.some((fact, index) => {
    const later = chain.slice(index + 1);
    if (verbOf(fact.call.name) && !fact.args.length) return later.some((step) => step.args.some(named));
    return Boolean(routeLiteral(fact)) && later.some((step) => !verbOf(step.call.name) && step.args.length > 0 && step.args.every(named));
  });
}

/**
 * The root object or function a chain is called on, like "_db" with member "Orders" for _db.Orders.Add, or
 * "this._http" for this._http.get; null when the chain starts on something other than plain names.
 * @param {import('../core').CallFact[]} chain
 * @returns {{root: string, member: string|null, path: string[]}|null}
 */
function rootOf(chain) {
  const { path, receiver } = chain[0].call;
  if (path.length === 1) return receiver === null ? { root: path[0], member: null, path } : null;
  const head = ['this', 'self'].includes(path[0]) && path.length > 2 ? 2 : 1;
  return { root: path.slice(0, head).join('.'), member: path.length - 1 > head ? path[head] : null, path };
}

/**
 * The definitions of a variable in a function, in source order.
 * @param {object} fn
 * @param {string} name
 * @returns {import('../core').FlowEvent[]}
 */
function defsOf(fn, name) {
  return (fn.events.get(name) || []).filter((event) => event.kind === 'def').sort((a, b) => a.pos - b.pos);
}

/**
 * The declarations of the class a function belongs to, those in the function's own file first.
 * @param {object} fn
 * @param {PortContext} context
 * @returns {import('../core').Declaration[]}
 */
function ownerDeclarations(fn, context) {
  const segments = fn.name.split(' > ')[0].replace(/^<(\S+) as [^>]+>/, '$1').split(/::|\./);
  const owners = segments.length > 1 ? context.declarations.get(segments[segments.length - 2]) || [] : [];
  return [...owners.filter((declaration) => declaration.file === fn.file), ...owners.filter((declaration) => declaration.file !== fn.file)];
}

/**
 * The declared type of a field of the class a function belongs to.
 * @param {object} fn
 * @param {string} name
 * @param {PortContext} context
 * @returns {string|null}
 */
function fieldType(fn, name, context) {
  const [owner] = ownerDeclarations(fn, context);
  const field = owner && owner.fields.find((item) => item.name === name);
  return field ? field.type : null;
}

/**
 * The test of whether an argument written as plain names holds data rather than naming a handler: its first name is
 * bound by the function, or by a function it is written inside to anything but a function written in place, like
 * order in a callback of the component that holds it in state; or it reads a field of the function's class, through
 * this, self or the receiver or by its bare name, like this.order, self.pending or _pending; or it reads a member of
 * the class through this, self or the receiver that the class declares no method for.
 * @param {object} fn
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @param {PortContext} context
 * @returns {(ref: string) => boolean}
 */
function dataHolder(fn, binders, context) {
  const owners = ownerDeclarations(fn, context);
  const fields = new Set(owners.flatMap((declaration) => declaration.fields.map((field) => field.name)));
  const methods = new Set(owners.flatMap((declaration) => declaration.methods));
  const receiver = fn.facts.receiver ? fn.facts.receiver.name : null;
  return (ref) => {
    const [head, member] = ref.split(/::|\./);
    const binder = binders.get(head);
    if (binder && (binder === fn || !defsOf(binder, head).some((def) => def.what === 'function'))) return true;
    if (member && ['this', 'self', receiver].includes(head)) return fields.has(member) || (owners.length > 0 && !methods.has(member));
    return fields.has(head);
  };
}

/**
 * The type of a chain's root: a local or parameter's type, or the type of a field of the function's class when no
 * local or parameter of the function has the name, so orders in `const orders = await this.orders.find()` is not the
 * field.
 * @param {object} fn
 * @param {string} root
 * @param {PortContext} context
 * @returns {string|null}
 */
function rootType(fn, root, context) {
  const [head, field] = root.split('.');
  if (field && (head === 'this' || head === 'self')) return fieldType(fn, field, context);
  const defs = defsOf(fn, head);
  const typed = defs.find((def) => def.type);
  if (typed) return typed.type;
  const param = fn.params.find((item) => item.name === head);
  if (param || defs.length) return param ? param.type : null;
  return fieldType(fn, head, context);
}

/**
 * The declared record a type names, once its wrappers are taken off, or null when the codebase does not declare it.
 * @param {string|null} text
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @returns {string|null}
 */
function declaredName(text, vocab, context) {
  const type = typeName(text, vocab);
  return type && type.name && context.declarations.has(type.name) ? type.name : null;
}

/**
 * Whether a declared type, or a declared type it extends, has methods of its own.
 * @param {string} name
 * @param {PortContext} context
 * @param {Set<string>} [seen] the names already asked about, so a cycle of bases ends
 * @returns {boolean}
 */
function hasBehavior(name, context, seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  return (context.declarations.get(name) || []).some((declaration) => declaration.methods.length > 0 || declaration.bases.some((base) => {
    const type = readType(base.replace(/\(.*$/s, ''));
    return Boolean(type) && hasBehavior(type.name.split(/::|\./).pop(), context, seen);
  }));
}

/**
 * Whether a field holds data rather than a collaborator: it has no written type, or its type, once wrappers and
 * collections are taken off, is a primitive or a data record.
 * @param {{type: string|null}} field
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @param {Set<string>} seen the names already asked about
 * @returns {boolean}
 */
function holdsData(field, vocab, context, seen) {
  const type = typeName(field.type, vocab);
  return !type || !type.name || isRecord(type.name, context, seen);
}

/**
 * Whether the codebase declares a name as a data record: a type with fields that either has no methods and extends no
 * declared type with methods, or holds data in most of its fields, like an entity with a Close() method whose fields
 * are ids, text and other records. A service, a validator or a database context, whose fields hold collaborators like
 * a client or a database context, is not one, and neither is an enum, whose values are plain values. A type with no
 * fields or methods of its own that extends a record, like `class FeedbackCreate(FeedbackBase): pass`, is one.
 * @param {string} name
 * @param {PortContext} context
 * @param {Set<string>} [seen] the names already asked about, so a cycle of field types ends
 * @returns {boolean}
 */
function isRecord(name, context, seen = new Set()) {
  if (seen.has(name)) return false;
  seen.add(name);
  const declared = context.declarations.get(name) || [];
  if (!declared.some((declaration) => declaration.fields.length > 0 && !declaration.enum)) return declared.some((declaration) => !declaration.fields.length && !declaration.enum && !declaration.methods.length && declaration.bases.some((base) => isRecord(base.split(/[.:]/).pop().replace(/[<[(].*$/, ''), context, seen)));
  return !hasBehavior(name, context) || mostlyData(name, context, seen);
}

/**
 * Whether a declaration of a name holds data in most of its fields, like an entity whose fields are ids, text and
 * other records, rather than collaborators like a client or a database pool.
 * @param {string} name
 * @param {PortContext} context
 * @param {Set<string>} seen the names already asked about, the name included, so a cycle of field types ends
 * @returns {boolean}
 */
function mostlyData(name, context, seen) {
  return (context.declarations.get(name) || []).filter((declaration) => declaration.fields.length > 0).some((declaration) => {
    const vocab = context.vocabOf(declaration.file);
    return declaration.fields.filter((field) => holdsData(field, vocab, context, new Set(seen))).length * 2 > declaration.fields.length;
  });
}

/**
 * The data record a type stands for, once its wrappers are taken off, or null when it is not one.
 * @param {string|null} text
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @returns {string|null}
 */
function recordName(text, vocab, context) {
  const name = declaredName(text, vocab, context);
  return name && isRecord(name, context) ? name : null;
}

/**
 * The data record an argument hands a call as a type, like Order in session.query(Order) or sqlx::query_as!(Order,
 * ...). Only a language whose class names are values, or a macro, takes a type as an argument; and an argument whose
 * first name is a local, a parameter or the receiver, like message.Tag, reads a field rather than naming a type, and so
 * does one whose first name is a value a file of the codebase defines at its top level, like a TypeScript
 * `const OrderContext = createContext(...)`; a name only a type declares, like a TypeScript interface, is no value, so
 * a name handed to a call is a record only when a class or another declaration that exists at run time has it.
 * @param {import('../core').ArgumentFact} arg
 * @param {import('../core').CallDescriptor} call
 * @param {object} fn
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {string|null}
 */
function recordArgument(arg, call, fn, vocab, context, modules) {
  if (!arg.ref || !(vocab.classValues || call.macro)) return null;
  const segments = arg.ref.split(/::|\./);
  const head = segments[0];
  const receiver = fn.facts.receiver ? fn.facts.receiver.name : null;
  if (['this', 'self', receiver].includes(head) || defsOf(fn, head).length || fn.params.some((param) => param.name === head)) return null;
  const found = definitionOf(fn.file, head, null, context, modules);
  if (found && !found.binding.module && ['at', 'from', 'type', 'parts', 'shape'].some((key) => found.binding[key])) return null;
  const name = segments[segments.length - 1];
  const valued = (context.declarations.get(name) || []).some((declaration) => !declaration.typeOnly);
  return valued && isRecord(name, context) ? name : null;
}

/**
 * The parts of the string a top-level name of a file holds, or a member read from it, like FIND_ORDER in
 * `const FIND_ORDER = 'SELECT ...'` or queries.FIND_ORDER for a module imported as queries. A name the file imports is
 * followed to the file of the codebase that defines it, as bindingId follows it.
 * @param {string} file
 * @param {string} name
 * @param {string|null} member
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {import('../core').StringPart[]|null}
 */
function boundParts(file, name, member, context, modules) {
  const id = bindingId(file, name, member, context, modules);
  const at = id ? id.lastIndexOf('#') : -1;
  if (at < 0 || (member && id.slice(at + 1) !== member)) return null;
  const binding = (context.bindings.get(id.slice(0, at)) || new Map()).get(id.slice(at + 1));
  return binding && binding.parts ? binding.parts : null;
}

/**
 * The parts of the string a name that no function binds holds at module or class level: a const or class attribute
 * of the function's class, read by its name, like FindSql in C#, or through this, self or Self, like self.FIND_ORDER
 * or Self::FIND_ORDER; one of a declared type read through the type, like Queries.FindOrder; or a top-level name of a
 * file, or a member of a module the file imports, as boundParts finds it.
 * @param {string} ref
 * @param {object} fn
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {import('../core').StringPart[]|null}
 */
function constantParts(ref, fn, context, modules) {
  const segments = ref.split(/::|\./);
  if (segments.length > 2) return null;
  const [head, member] = segments;
  const own = Boolean(member) && ['this', 'self', 'Self', fn.facts.receiver ? fn.facts.receiver.name : null].includes(head);
  const owners = own || !member ? ownerDeclarations(fn, context) : context.declarations.get(head) || [];
  const name = member || head;
  const owner = owners.find((declaration) => declaration.constants && Object.prototype.hasOwnProperty.call(declaration.constants, name));
  if (owner) return owner.constants[name];
  return own ? null : boundParts(fn.file, head, member || null, context, modules);
}

/**
 * String parts with each value put into them that is a name no function binds and that holds plain text at module or
 * class level, as constantParts finds it, written out as that text, like '/api' for BASE in `${BASE}/orders` with
 * `const BASE = '/api'`.
 * @param {import('../core').StringPart[]} parts
 * @param {object} fn the function the parts are written in
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {import('../core').StringPart[]}
 */
function withConstants(parts, fn, binders, context, modules) {
  return parts.flatMap((part) => {
    if (!('name' in part) || binders.has(part.name)) return [part];
    const held = constantParts(part.name, fn, context, modules);
    return held && held.every((item) => 'text' in item) ? held : [part];
  });
}

/**
 * An argument with the string parts of the value it holds when it is a variable or const whose last definition before
 * the call is a string, like sql in `const sql = 'SELECT ...'; db.query(sql)` or url in `const url = `${BASE}/x`;
 * fetch(url)`, or a name no function binds that holds a string at module or class level, as constantParts finds it;
 * any other argument as it is. A name a function binds is looked up in that function, so a function written inside
 * another reads the outer one's const. Plain-text constants put into the string are written out, as withConstants
 * tells.
 * @param {import('../core').ArgumentFact} arg
 * @param {import('../core').CallFact} fact the call the argument is given to
 * @param {object} fn the function the call is made in
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {import('../core').ArgumentFact}
 */
function heldString(arg, fact, fn, binders, context, modules) {
  if (!arg.parts && !arg.ref) return arg;
  const binder = arg.parts || /\.|::/.test(arg.ref) ? null : binders.get(arg.ref);
  const def = binder ? defsOf(binder, arg.ref).filter((item) => item.pos < fact.call.pos).pop() : null;
  const parts = arg.parts || (binder ? def && def.parts : constantParts(arg.ref, fn, context, modules));
  return parts ? { ...arg, parts: withConstants(parts, fn, binders, context, modules) } : arg;
}

/**
 * The constructor call that made the value a variable holds where a call is made: the constructor call whose result
 * the variable's last definition before the call holds, like new SqlCommand(sql, conn) for cmd in
 * `using var cmd = new SqlCommand(sql, conn); cmd.ExecuteScalarAsync()`; null for any other value.
 * @param {string} name
 * @param {number} pos where the call is made
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @returns {import('../core').CallFact|null}
 */
function madeBy(name, pos, binders) {
  const binder = binders.get(name);
  const def = binder ? defsOf(binder, name).filter((item) => item.pos < pos).pop() : null;
  if (!def || !def.span) return null;
  return binder.calls.find((fact) => fact.call.construct && fact.top[0] === def.span[0] && fact.top[1] === def.span[1]) || null;
}

/**
 * The constructor calls that made the values a call works with: the variable it is called on, when the call is the
 * first of its chain, the variables handed to it, and the constructor calls written in place as its arguments, like
 * new HttpRequestMessage(HttpMethod.Post, "/api/orders") for _http.SendAsync(request).
 * @param {import('../core').CallFact} fact
 * @param {string|null} root the plain variable the call is made on, if any
 * @param {object} fn
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @returns {import('../core').CallFact[]}
 */
function madeWith(fact, root, fn, binders) {
  const names = [root, ...fact.args.map((arg) => arg.ref)].filter((name) => name && !/\.|::/.test(name));
  const inPlace = fn.calls.filter((item) => item.call.construct && item.into && item.into.argIndex >= 0 && placeKey(item.into) === placeKey(fact.call));
  return [...names.map((name) => madeBy(name, fact.call.pos, binders)).filter(Boolean), ...inPlace];
}

/**
 * The text of a string argument, with each value put into it written as ?, so `SELECT * FROM orders WHERE status =
 * ${s}` reads as SQL like the same text with a placeholder.
 * @param {import('../core').ArgumentFact} arg
 * @returns {string|null}
 */
function stringText(arg) {
  return arg.parts ? arg.parts.map((part) => ('text' in part ? part.text : '?')).join('') : null;
}

/**
 * The names a chain's root and path can be matched by in the standard-library and configured port lists: the root,
 * its type, the module it is imported from, and every leading part of the path.
 * @param {{root: string, path: string[], module?: string|null}} root
 * @param {string|null} typed
 * @returns {string[]}
 */
function rootNames(root, typed) {
  const names = [root.root];
  if (typed) names.push(typed);
  if (root.module) names.push(root.module);
  for (let size = 1; size < root.path.length; size += 1) names.push(root.path.slice(0, size).join('::'), root.path.slice(0, size).join('.'));
  return names;
}

/**
 * The names a chain's call goes by once an imported root is written with the module it comes from: every leading
 * part of the module, the name imported from it and the rest of the path, the whole path included, like
 * asyncio.gather for gather imported from asyncio, or tokio::spawn for tokio::spawn(...).
 * @param {{root: string, path: string[], module?: string|null, imported?: string|null}} root
 * @returns {string[]}
 */
function qualifiedNames(root) {
  const head = root.module ? [root.module, root.imported].filter(Boolean) : [root.root];
  const segments = [...head, ...root.path.slice(root.root.split('.').length)];
  const names = [];
  for (let size = 1; size <= segments.length; size += 1) names.push(segments.slice(0, size).join('::'), segments.slice(0, size).join('.'));
  return names;
}

/**
 * The name of a type with the qualification it is written with, once the wrappers typeName takes off are taken off,
 * like acme::KvClient for &acme::KvClient or sqlx::PgPool for State<sqlx::PgPool>.
 * @param {string} text the type as written
 * @param {string} typed its name as typeName gives it
 * @returns {string}
 */
function writtenType(text, typed) {
  for (let type = readType(text); type; type = type.args.length ? readType(type.args[0]) : null) {
    if (type.name.split(/::|\./).pop() === typed) return type.name;
  }
  return typed;
}

/**
 * The ways a name written in a file reads in full, each as its parts: the name as written; for a name whose first
 * part the file imports, the module and the name imported from it in that part's place, like acme, KvClient for
 * KvClient after `use acme::KvClient` or psycopg, Connection for psycopg.Connection after `import psycopg`; and for a
 * name the file does not import, the name in each namespace a plain using directive of the file brings in, like
 * Npgsql, NpgsqlConnection after `using Npgsql;`, which is not sure, since the name may be declared in any of them.
 * @param {string} name
 * @param {string} file
 * @param {PortContext} context
 * @returns {{parts: string[], sure: boolean}[]}
 */
function readings(name, file, context) {
  const parts = name.split(/::|\./);
  const binding = (context.bindings.get(file) || new Map()).get(parts[0]);
  if (binding && binding.module) return [{ parts: [...binding.module.split(/::|\./), ...(binding.member ? [binding.member] : []), ...parts.slice(1)], sure: true }];
  const usings = (context.usings && context.usings.get(file)) || [];
  return [{ parts, sure: true }, ...usings.map((space) => ({ parts: [...space.split('.'), ...parts], sure: false }))];
}

/**
 * Whether the configuration names a chain's root as a port. A configured name matches the root, its type, the module
 * it is imported from or a leading part of its path, as rootNames gives them, or the call written with the module the
 * root is imported from, as qualifiedNames gives them, like acme.kv for kv after `from acme import kv`. It also
 * matches a leading part of what readings gives for the root's declared type, like acme::KvClient or acme for
 * &acme::KvClient or for KvClient after `use acme::KvClient`; for the root's own name when no function binds it; and
 * for the type or the call a top-level variable the root stands for is set from, like psycopg for conn after
 * `conn = psycopg.connect(...)`. A reading that is not sure matches only in full, like Npgsql.NpgsqlConnection for
 * NpgsqlConnection after `using Npgsql;`, since the namespace alone does not say the type is declared in it.
 * @param {{root: string, path: string[], module: string|null, imported: string|null, type: string|null}} root
 * @param {string|null} typed the root's type name
 * @param {boolean} free whether the root is a plain name no function binds
 * @param {{file: string, binding: import('../core').Binding}|null} origin the top-level variable the root stands for
 * @param {object} fn
 * @param {PortContext} context
 * @returns {boolean}
 */
function configured(root, typed, free, origin, fn, context) {
  const ports = context.ports || [];
  if (!ports.length) return false;
  const read = [];
  if (typed) read.push(...readings(writtenType(root.type, typed), fn.file, context));
  if (free) read.push(...readings(root.root, fn.file, context));
  const made = origin && (origin.binding.type || origin.binding.from);
  if (made) read.push(...readings(made, origin.file, context));
  const names = new Set([...rootNames(root, typed), ...qualifiedNames(root)]);
  for (const { parts, sure } of read) {
    for (let size = sure ? 1 : parts.length; size <= parts.length; size += 1) names.add(parts.slice(0, size).join('::')).add(parts.slice(0, size).join('.'));
  }
  return ports.some((name) => names.has(name));
}

/**
 * The HTTP verb an argument names as a member of a method type or enum, like HttpMethod.Post or Method::POST.
 * @param {import('../core').ArgumentFact} arg
 * @returns {string|null}
 */
function methodMember(arg) {
  const segments = arg.ref ? arg.ref.split(/::|\./) : [];
  return segments.length > 1 && words(segments[segments.length - 2]).includes('method') ? verbOf(segments[segments.length - 1]) : null;
}

/**
 * The HTTP method some arguments give: a method given in an options object, like { method: 'POST' }, or as a member
 * of a method type, like HttpMethod.Post.
 * @param {import('../core').ArgumentFact[]} args
 * @returns {string|null}
 */
function givenMethod(args) {
  return args.map((arg) => (arg.shape && arg.shape.values.method) || methodMember(arg)).find(Boolean) || null;
}

/**
 * The HTTP method a chain names: a method given in the chain's arguments or in the arguments of the constructor calls
 * that made what it is handed, as givenMethod tells, or else the verb of a call made on a receiver, like get in
 * axios.get(url) or Post in client.PostAsJsonAsync(url, body).
 * @param {import('../core').CallFact[]} chain
 * @param {import('../core').ArgumentFact[]} lent the arguments of the constructor calls that made what the chain works with
 * @returns {string|null}
 */
function methodOf(chain, lent) {
  return givenMethod([...chain.flatMap((fact) => fact.args), ...lent]) || chain.map((fact) => (fact.call.path.length > 1 ? verbOf(fact.call.name) : null)).find(Boolean) || null;
}

/**
 * The HTTP method a request chain makes, in capitals: the one it names, as methodOf tells, or the GET a
 * standard-library request makes when it is handed nothing but its URL, like fetch(url); null when neither tells.
 * @param {{method: string|null, stdlib: string|null, bare: boolean}} found the chain's evidence
 * @returns {string|null}
 */
function requestMethod(found) {
  const method = found.method || (found.stdlib === 'http' && found.bare ? 'GET' : null);
  return method ? String(method).toUpperCase() : null;
}

/**
 * Whether something comes back from a chain to the code that makes it, as it does from a request: a call in it is
 * awaited, a call after the first is handed a function that the result is given to, written in place or by name,
 * like the callback of axios.get(url).then((res) => ...), axios.get(url).then(cb) or http.get(url).subscribe(cb), or
 * the result is kept in a variable, called on, read from or handed on. A result that is dropped, like that of
 * res.redirect('/login') or navigate('/orders'), only points somewhere. A result returned as it is only goes to the
 * caller, as a response built with a path does, like return redirect('/orders'), return Created($"/orders/{id}",
 * order) or Redirect::to("/orders"), so it counts only when the chain names an HTTP method, as return
 * axios.get('/orders') or return send('/audit', entry) with send imported as post does, and the chain is not made on
 * a parameter, like the response object a handler is given, whose calls only build what the handler sends.
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {{root: string, imported: string|null}} root imported is the name the root is imported under from its module
 * @param {string|null} named the HTTP method the chain names, as methodOf tells
 * @returns {boolean}
 */
function comesBack(chain, fn, root, named) {
  if (chain.some((fact) => fact.call.awaited)) return true;
  if (chain.slice(1).some((fact) => fact.args.some((arg) => arg.kind === 'function' || arg.ref))) return true;
  const end = chain[chain.length - 1];
  if (end.use !== 'return') return resultUsed(end, fn);
  const method = named || (root.imported ? verbOf(root.imported) : null);
  return Boolean(method) && !fn.params.some((param) => param.name === root.root.split('.')[0]);
}

/**
 * The data records a member holds as the type arguments of its generic type, when that type is not a plain
 * collection or wrapper, nor a data record of the codebase that only carries them, like a page or an envelope: Order
 * for DbSet<Order> Orders, but nothing for List<OrderLine> Lines or Page<Order> page.
 * @param {{type: string|null}} field
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @returns {string[]}
 */
function heldRecords(field, vocab, context) {
  const type = field.type ? readType(field.type) : null;
  const generic = type && type.name.split(/::|\./).pop();
  if (!generic || generic === 'Array' || vocab.collections.has(generic) || vocab.wrappers.has(generic) || isRecord(generic, context)) return [];
  return type.args.map((arg) => recordName(arg, vocab, context)).filter(Boolean);
}

/**
 * What a chain shows about the I/O it does: awaited, on a call of it or inside an awaited call that combines work, as
 * awaitedInside tells, a SQL text and its tables given to any call that does not only
 * build or print text (format! only builds the SQL that the call it is handed to runs, and a chain that ends in a
 * method of text, like url.startsWith('https://'), only reads text), a URL given to any call that
 * does not only build or print text, also one whose path a caller completes, like `${API_ROOT}${url}` with API_ROOT
 * 'https://api.example.com', as url when something comes back from the chain and as locator
 * when its result is dropped (the URL is kept as the chain's endpoint either way, and both say HTTP, but only url
 * shows on its own that the root is I/O, since a dropped res.redirect('/login') or navigate('/orders') only points
 * somewhere), a data record named as an argument, as the type argument of a call that
 * returns a handle further calls are made on or that carries a SQL text or URL (like Set<Order>().ToListAsync() or
 * query<Order>(sql), but not useState<Order[]>() or new List<Order>(), which hold the data themselves, nor a call in a
 * chain that names a URL, like http.post<Order>(url, order).subscribe(), whose record is the body it sends or gets
 * even when nothing comes back), where a record
 * named as an argument or as the type argument of a handle counts, in a chain with no SQL text or URL, only on a call
 * made on a value the codebase holds or handed nothing but strings and the records it names, since a call on a
 * package, type or global that is handed data,
 * like Deserialize<List<Order>>(json).Select(...), from_str::<Order>(raw).unwrap() or plainToInstance(Order, body),
 * converts that data in memory, or as the type
 * argument of the member it is called on when that member's generic type is not a plain collection (like
 * DbSet<Order> Orders, but not List<OrderLine> Lines), whose name is then the table; a record the chain names some
 * other way takes its table from the one member of the root's type that holds it, so _db.Set<Order>() finds Orders
 * like _db.Orders does. A root whose own generic type holds a record that keeps data in most of its fields, like
 * IRepository<Order> _orders or Repository<Order> repo, names that record, and its store is named after the record,
 * since no member names it; a type like State<AppState>, whose record holds collaborators like a pool, names none.
 * A record named as the type argument of a call in an awaited chain that shows none of this,
 * like Order in client.get(url).send().await?.json::<Vec<Order>>(), is kept among the entities as a hint of the data
 * that comes back, but is no evidence of a store. Also a standard-library port, or, as a heuristic
 * only, a root named like a repository, a client or a requester, unless its type is a data record of the codebase, like
 * oauthClient typed OAuthClient; a function called by itself counts only when its
 * name says a repository, a database, a client or a request, not a context, a session or a store, which a function
 * gives from memory, like useContext() or useStore(). A call given a function along with a type
 * configures that type, like Configure<Options>(o => ...), so the type it names is not data it moves. A SQL text or
 * URL kept in a variable or const before the call, or in a const or class attribute at module or class level, counts
 * as if it were written in the call. So does a SQL text, URL or HTTP method given to the constructor call that made
 * what a call works with, as madeWith finds it, like the SQL of new SqlCommand(sql, conn) for cmd.ExecuteScalarAsync()
 * or the URL and method of new HttpRequestMessage(HttpMethod.Post, "/api/orders") for _http.SendAsync(request), since
 * the making of a handle is no port call.
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {{root: string, member: string|null, path: string[], module: string|null, imported: string|null,
 *   type: string|null, object: boolean}} root module is the one the root is imported from, imported the name it is
 *   imported under from that module, type the root's declared type as written, and object whether
 *   the root is a value the codebase holds: a typed root, a member of this or self, a parameter or variable, or a
 *   top-level name of a file of the codebase
 * @param {string|null} typed the root's type name
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {{kinds: Set<string>, tables: string[], sqlVerb: string|null, paged: boolean, entities: string[],
 *   endpoint: string|null, template: string|null, stdlib: string|null, stdlibName: string|null, noun: string|null,
 *   method: string|null, bare: boolean, lent: string[], waits: boolean}} paged is whether its SQL returns one page of
 *   rows; stdlib is the kind of standard-library I/O and stdlibName the name it was matched by; method the HTTP method the chain names; bare whether the URL is the one argument of the chain's
 *   first call; lent the file and place keys of the constructor calls whose arguments were read; waits whether the
 *   chain only schedules, waits for or combines work, like Promise.all or Task.Delay, and so is no port call
 */
function evidenceOf(chain, fn, root, typed, binders, context, modules) {
  const vocab = context.vocabOf(fn.file);
  const found = { kinds: new Set(), tables: [], sqlVerb: null, paged: false, entities: [], endpoint: null, template: null, stdlib: null, stdlibName: null, noun: null, method: null, bare: false, lent: [], waits: false };
  const addEntity = (name) => name && !found.entities.includes(name) && found.entities.push(name);
  const params = fn.params.map((param) => param.name);
  const names = rootNames(root, typed);
  const stdlib = names.find((name) => vocab.stdlibPorts.has(name));
  const text = names.some((name) => vocab.textCalls.has(name)) || vocab.textMethods.has(chain[chain.length - 1].call.name);
  found.waits = [...names, ...qualifiedNames(root), root.type].some((name) => vocab.asyncCalls.has(name));
  if (stdlib) {
    found.kinds.add('stdlib');
    found.stdlib = vocab.stdlibPorts.get(stdlib);
    found.stdlibName = stdlib;
  }
  const typeArgs = [];
  const recordArgs = [];
  const made = chain.map((fact, index) => madeWith(fact, index === 0 && !root.root.includes('.') ? root.root : null, fn, binders));
  const lent = made.map((list) => list.flatMap((ctor) => ctor.args.map((arg) => heldString(arg, ctor, fn, binders, context, modules))));
  found.lent = [...new Set(made.flat().map((ctor) => `${fn.file}#${placeKey(ctor.call)}`))];
  found.method = methodOf(chain, lent.flat());
  chain.forEach((fact, index) => {
    if (fact.call.awaited) found.kinds.add('awaited');
    const configures = fact.args.some((arg) => arg.kind === 'function');
    const args = fact.args.map((arg) => heldString(arg, fact, fn, binders, context, modules));
    const records = configures ? [] : args.map((arg) => recordArgument(arg, fact.call, fn, vocab, context, modules));
    const naming = root.object || args.every((arg, at) => arg.parts || records[at]);
    if (!configures) fact.call.typeArgs.forEach((arg) => typeArgs.push({ arg, handle: naming && index < chain.length - 1 }));
    for (const arg of [...args, ...lent[index]]) {
      const sql = text ? null : sqlOf(stringText(arg));
      if (sql) {
        found.kinds.add('sql');
        found.sqlVerb = found.sqlVerb || sql.verb;
        found.paged = found.paged || sql.paged;
        sql.tables.filter((table) => !found.tables.includes(table)).forEach((table) => found.tables.push(table));
      }
    }
    records.forEach((name) => recordArgs.push({ name, naming }));
    const blocked = text || found.template;
    const own = blocked ? null : locatorOf({ ...fact, args }, params);
    const locator = own || (blocked ? null : locatorOf({ args: lent[index] }, params));
    if (locator) {
      found.template = locator.template;
      found.endpoint = locator.path;
      found.bare = index === 0 && Boolean(own) && fact.args.length === 1;
      if (locator.path || isLocator(locator.template)) found.kinds.add(comesBack(chain, fn, root, found.method) ? 'url' : 'locator');
    }
  });
  if (awaitedInside(chain[chain.length - 1], fn, vocab)) found.kinds.add('awaited');
  const located = found.kinds.has('sql') || found.kinds.has('url');
  recordArgs.filter((item) => item.naming || located).forEach((item) => addEntity(item.name));
  typeArgs.filter((item) => (item.handle && !found.endpoint) || located).forEach((item) => addEntity(recordName(item.arg, vocab, context)));
  const members = typed ? (context.declarations.get(typed) || []).flatMap((declaration) => declaration.fields) : [];
  const addTable = (field) => !found.tables.includes(field.name.toLowerCase()) && found.tables.push(field.name.toLowerCase());
  const member = root.member ? members.find((field) => field.name === root.member) : null;
  const held = member ? heldRecords(member, vocab, context) : [];
  held.forEach(addEntity);
  if (held.length) addTable(member);
  for (const entity of member ? [] : found.entities) {
    const sets = members.filter((field) => heldRecords(field, vocab, context).includes(entity));
    if (sets.length === 1) addTable(sets[0]);
  }
  const own = held.length ? [] : heldRecords({ type: root.type }, vocab, context).filter((name) => mostlyData(name, context, new Set([name])));
  own.forEach((name) => {
    addEntity(name);
    addTable({ name });
  });
  if (found.entities.length) found.kinds.add('entity');
  if (found.kinds.has('awaited')) typeArgs.forEach((item) => addEntity(recordName(item.arg, vocab, context)));
  const noun = words(root.root.split('.').pop()).pop();
  const nouns = root.path.length === 1 ? CALLED_NOUNS : PORT_NOUNS;
  if (nouns[noun] && !(typed && isRecord(typed, context))) {
    found.kinds.add('noun');
    found.noun = nouns[noun];
  }
  return found;
}

/**
 * Whether a call is made inside an awaited call that only waits for or combines work, like findOrders(id) in
 * `await Promise.all([findOrders(id), findLines(id)])`, so its result is awaited there.
 * @param {import('../core').CallFact} fact
 * @param {object} fn the function the call is made in
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function awaitedInside(fact, fn, vocab) {
  const waits = (host) => [host.call.path.join('.'), host.call.path.join('::'), host.call.path[0]].some((name) => vocab.asyncCalls.has(name));
  return fn.calls.some((host) => host !== fact && host.call.awaited && waits(host) && host.args.some((arg) => arg.span && arg.span[0] <= fact.top[0] && fact.top[1] <= arg.span[1]));
}

/**
 * The port class one chain's evidence gives, and how strong that evidence is: store for a configured store boundary,
 * custom for another configured port, the class a known data-access library gives (3); store for SQL, the
 * standard-library kind, or http for a URL, whether its result comes back or is dropped (2); store for a declared
 * record named as an argument, type argument or member type, which is only a hint next to a locator (1); or unknown
 * for a chain that is only awaited (0). Inside a chain the first of these decides, so a path given to a file call is
 * not a URL, and a record type named on a call with a URL is the body it sends or gets. The receiver-noun class is
 * left to the port, as a heuristic.
 * @param {{kinds: Set<string>, stdlib: string|null}} found
 * @returns {{name: string, strength: number}|null}
 */
function chainClass(found) {
  if (found.boundary) return { name: 'store', strength: 3 };
  if (found.kinds.has('config')) return { name: 'custom', strength: 3 };
  if (found.known && found.known.class) return { name: found.known.class, strength: 3 };
  if (found.kinds.has('sql')) return { name: 'store', strength: 2 };
  if (found.stdlib) return { name: found.stdlib, strength: 2 };
  if (found.kinds.has('url') || found.kinds.has('locator')) return { name: 'http', strength: 2 };
  if (found.kinds.has('entity')) return { name: 'store', strength: 1 };
  return found.kinds.has('awaited') ? { name: 'unknown', strength: 0 } : null;
}

/**
 * The class of a port from the classes its calls give: of the calls with the strongest evidence, the class most of
 * them give, and the first in CLASS_ORDER on a tie. So a store hint from one call's record type argument, like
 * http.get<Order[]>(url).subscribe(cb), never outweighs the URLs of the port's other calls, and one call never decides
 * for many calls of the same strength. A port whose strongest calls are only awaited, or that has none, takes the
 * class its root's name says, if any.
 * @param {{name: string, strength: number}[]} votes the class each call on the port gives
 * @param {Set<string>} nouns the classes the root's names say
 * @returns {string}
 */
function portClass(votes, nouns) {
  const strongest = votes.reduce((max, vote) => Math.max(max, vote.strength), -1);
  const counts = new Map();
  for (const vote of votes) if (vote.strength === strongest) counts.set(vote.name, (counts.get(vote.name) || 0) + 1);
  const [best] = [...counts].sort((a, b) => b[1] - a[1] || CLASS_ORDER.indexOf(a[0]) - CLASS_ORDER.indexOf(b[0]));
  return best && best[0] !== 'unknown' ? best[0] : [...nouns][0] || 'unknown';
}

/**
 * Where a definition holds a call's result: the definition whose value span is the call with its awaits and tries.
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @returns {{name: string, def: import('../core').FlowEvent}|null}
 */
function definedBy(fact, fn) {
  for (const [name, list] of fn.events) {
    const def = list.find((event) => event.kind === 'def' && event.span && event.span[0] === fact.top[0] && event.span[1] === fact.top[1]);
    if (def) return { name, def };
  }
  return null;
}

/**
 * The uses of a variable after one definition of it and before the next.
 * @param {object} fn
 * @param {string} name
 * @param {import('../core').FlowEvent} def
 * @returns {import('../core').FlowEvent[]}
 */
function usesAfter(fn, name, def) {
  const list = [...(fn.events.get(name) || [])].sort((a, b) => a.pos - b.pos);
  const next = list.find((event) => event.kind === 'def' && event.pos > def.pos);
  return list.filter((event) => event.kind === 'use' && event.pos > def.pos && (!next || event.pos < next.pos));
}

/**
 * Whether a call's result goes on: into another call, into a variable that holds it, like the handle Python's
 * `with open(path) as f` binds, or out of the expression it is in, rather than being dropped as a statement of its own.
 * @param {import('../core').CallFact} end
 * @param {object} fn
 * @returns {boolean}
 */
function resultUsed(end, fn) {
  if (end.into) return true;
  return end.use === 'use' || end.use === 'alias' ? Boolean(definedBy(end, fn)) : true;
}

/**
 * Whether a variable holds data of the codebase: a value typed as a data record, as recordName tells, like one made
 * by new Order(id, total), Order(id=id) or Order::new(id), what a store call in the function read, or a literal object
 * with no type given to a chain that is an HTTP call, or whose result is dropped or whose names say a write. A value
 * typed as an enum or any other declared type that is no record, like status: Status, is a plain value, and so is an
 * object constructed of a type that is no data record, like new OrdersByCustomerSpec(id), new BsonDocument() or
 * Filter { n }, which only picks what the call works on.
 * @param {string} name
 * @param {object} fn
 * @param {string} portClass
 * @param {boolean} query whether the chain's result goes on and its names say no write
 * @param {Map<string, string[]>} held variables that hold what a store call read, with the records the call named
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function holdsRecord(name, fn, portClass, query, held, context, vocab) {
  if (held.has(name)) return true;
  return defsOf(fn, name).some((def) => Boolean(recordName(def.type || null, vocab, context)) || (def.what === 'object' && !def.type && (portClass === 'http' || !query)));
}

/**
 * Whether an argument is an object constructed of a type: a constructor call written in its place, like
 * new OrdersByCustomerSpec(id), Order(id=id) in Python or Order::new(id) in Rust, or a literal object with a type, like
 * the Rust struct literal Order { id, total }.
 * @param {import('../core').ArgumentFact} arg
 * @param {import('../core').CallFact} fact the call the argument is given to
 * @param {object} fn
 * @returns {boolean}
 */
function constructed(arg, fact, fn) {
  if (arg.kind.startsWith('new:') || (arg.kind === 'object' && arg.type)) return true;
  return fn.calls.some((item) => item.call.construct && item.into && item.into.argIndex === arg.index && placeKey(item.into) === placeKey(fact.call));
}

/**
 * A field a declared type of the function's own language declares, or one of the declared types it extends, like Id
 * on an Entity base class that Order extends, or null when none does.
 * @param {string} name
 * @param {string} field
 * @param {import('../core').TypeVocabulary} vocab
 * @param {PortContext} context
 * @param {Set<string>} [seen] the names already asked about, so a cycle of bases ends
 * @returns {{name: string, type: string|null, names?: string[]}|null}
 */
function declaredField(name, field, vocab, context, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const declarations = (context.declarations.get(name) || []).filter((declaration) => context.vocabOf(declaration.file) === vocab);
  const own = declarations.flatMap((declaration) => declaration.fields).find((item) => item.name === field);
  if (own) return own;
  for (const base of declarations.flatMap((declaration) => declaration.bases)) {
    const type = readType(base.replace(/\(.*$/s, ''));
    const found = type ? declaredField(type.name.split(/::|\./).pop(), field, vocab, context, seen) : null;
    if (found) return found;
  }
  return null;
}

/**
 * Whether reading a field of a variable reads only a key of the record it holds, like id in order.id: the record the
 * variable is declared as, or, for a variable with no declared record that holds what a store call read, like order in
 * `const order = await repo.findOneBy({ id })`, the records that call named, in the function's own language, declares
 * the field, itself or through a declared type it extends, with a single value that is no data record, as isRecord
 * tells, like a primitive, a UUID or an enum. A field with no written type that is set by a call, like
 * id = Column(Integer), is such a value unless a name the call is made with is a data record, like
 * relationship("Order"). Any other field, like order.lines, order.customer or order.__dict__, carries the record's
 * data.
 * @param {string} name
 * @param {string} field
 * @param {object} fn
 * @param {Map<string, string[]>} held variables that hold what a store call read, with the records the call named
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function readsKey(name, field, fn, held, context, vocab) {
  const record = defsOf(fn, name).map((def) => declaredName(def.type || null, vocab, context)).find(Boolean);
  const records = record ? [record] : (held.get(name) || []).filter((item) => context.declarations.has(item));
  const declared = records.map((item) => declaredField(item, field, vocab, context)).find(Boolean);
  if (declared && !declared.type) return Boolean(declared.names) && !declared.names.some((item) => isRecord(item.split(/::|\./).pop(), context));
  const type = declared ? typeName(declared.type, vocab) : null;
  return Boolean(type) && !type.many && (!type.name || !isRecord(type.name, context));
}

/**
 * Whether the code of an argument reads data of the codebase: a variable that holds data, as holdsRecord tells, read
 * as a whole, like order in JSON.stringify(order), { value: JSON.stringify(order) } or
 * serde_json::to_string(order).unwrap(), or through any field. In a chain whose result goes on and whose names say no
 * write, a field that is a key, as readsKey tells, like order.id in `order:${order.id}` or String(order.id), only
 * picks what to read, so it is no data, while another field, like order.__dict__ in json.dumps(order.__dict__), is.
 * What a function written inside the argument reads is never data, since a callback's reads are not handed to the
 * call.
 * @param {[number, number]} span where the argument is written
 * @param {object} fn
 * @param {string} portClass
 * @param {boolean} query whether the chain's result goes on and its names say no write
 * @param {Map<string, string[]>} held variables that hold what a store call read, with the records the call named
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function readsData(span, fn, portClass, query, held, context, vocab) {
  const callbacks = fn.calls.flatMap((fact) => fact.args).filter((arg) => arg.kind === 'function' && arg.span);
  const inside = (pos) => pos >= span[0] && pos < span[1] && !callbacks.some((arg) => pos >= arg.span[0] && pos < arg.span[1]);
  return [...fn.events].some(([name, list]) => {
    const uses = list.filter((event) => event.kind === 'use' && inside(event.pos));
    if (!uses.length || !holdsRecord(name, fn, portClass, query, held, context, vocab)) return false;
    return uses.some((use) => use.what !== 'read-field' || !query || !readsKey(name, use.field, fn, held, context, vocab));
  });
}

/**
 * Whether an argument hands the call data of the codebase: an object constructed of a data record type, as
 * constructed and recordName tell, like new Order(id, total), Order(id=id), Order::new(id) or Order { id, total },
 * a literal object with no type given to a chain that is no HTTP call and whose result is dropped or whose names say a
 * write, a variable holding data as holdsRecord tells, or code that reads such data, as readsData tells, however many
 * calls wrap it. Other constructed and literal objects are the specification, options, parameters or filter of the
 * call, like new OrdersByCustomerSpec(id), new BsonDocument(), new DynamicParameters(new { Id = id }) or
 * { where: { status } } in repo.find(...), whatever the call does with its result, unless they carry data themselves,
 * like new DynamicParameters(order) or { value: JSON.stringify(order) }. A string built in place in a chain whose
 * result goes on and whose names say no write, like `order:${order.id}`, f'order:{order.id}' or
 * format!("order:{}", order.id), is the key it reads by.
 * @param {import('../core').ArgumentFact} arg
 * @param {import('../core').CallFact} fact the call the argument is given to
 * @param {object} fn
 * @param {string} portClass
 * @param {boolean} query whether the chain's result goes on and its names say no write
 * @param {Map<string, string[]>} held variables that hold what a store call read, with the records the call named
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function carriesData(arg, fact, fn, portClass, query, held, context, vocab) {
  const made = constructed(arg, fact, fn);
  if (made && recordName(arg.type || null, vocab, context)) return true;
  if (!made && arg.kind === 'object' && portClass !== 'http' && !query) return true;
  if (arg.ref && !/\.|::/.test(arg.ref)) return holdsRecord(arg.ref, fn, portClass, query, held, context, vocab);
  if (query && arg.parts) return false;
  return Boolean(arg.span) && arg.kind !== 'function' && readsData(arg.span, fn, portClass, query, held, context, vocab);
}

/**
 * The write family the names in a chain say, from the first word of the last name that has one: add, insert, create
 * or append; update, patch, upsert or set; delete, remove, destroy, unlink, rm, rmdir or rmtree; or write, which says
 * no verb class. decides is true for a word that says a write on its own, like delete, remove or write; add, create
 * and set say only the verb class once data going in has shown a write, since a call like CreateCommand(),
 * createReadStream(path) or set(key) on a builder moves no data out.
 * @param {import('../core').CallFact[]} chain
 * @returns {{verb: string|null, decides: boolean}|null}
 */
function writeFamily(chain) {
  for (const fact of [...chain].reverse()) {
    const word = words(fact.call.name.split(/::|\./).pop())[0];
    if (word in WRITE_FAMILIES) return { verb: WRITE_FAMILIES[word], decides: WRITE_WORDS.has(word) };
  }
  return null;
}

/**
 * The way a file call's open mode says data goes, like 'w' in open(path, 'w') or 'a' in fs.openSync(path, 'a'): a
 * write when the mode writes, appends, creates or updates, a read when it only reads, or null when no string after
 * the first argument is a mode.
 * @param {import('../core').CallFact[]} chain
 * @returns {'read'|'write'|null}
 */
function openMode(chain) {
  for (const fact of chain) {
    const mode = fact.call.literals.find((item) => item.kind === 'string' && item.index > 0 && OPEN_MODE.test(item.value));
    if (mode) return /[wax+]/.test(mode.value) ? 'write' : 'read';
  }
  return null;
}

/**
 * Which way data crosses a port in a chain, and the write verb class. A configured store boundary decides first, with
 * the verb class its names say for a write. Then a SQL verb, then the names of a known data-access library a recognizer
 * reads, like findMany or create in Prisma, or for an HTTP port the method the
 * chain names (as methodOf tells), or the GET a standard-library request makes when it is handed nothing but its URL,
 * like fetch(url), decides next, then a file call's open mode. Otherwise data of the codebase going into the call,
 * as carriesData tells, is a write, and so is a call whose name
 * says a write on its own, like delete, remove or write, whether its result is returned, awaited or dropped; and the
 * result going on is a read.
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {{class: string}} port
 * @param {object} found the chain's evidence
 * @param {Map<string, string[]>} held variables that hold what a store call in the function read, with the records
 * the call named
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {{direction: 'read'|'write'|null, verb: string|null, by: 'config'|'sql'|'known'|'http'|'mode'|'flow'|'name'|
 *   null}}
 */
function directionOf(chain, fn, port, found, held, context, vocab) {
  if (found.boundary) return { direction: found.boundary, verb: found.boundary === 'write' && writeFamily(chain) ? writeFamily(chain).verb : null, by: 'config' };
  if (SQL_DIRECTIONS[found.sqlVerb]) return { direction: SQL_DIRECTIONS[found.sqlVerb][0], verb: SQL_DIRECTIONS[found.sqlVerb][1], by: 'sql' };
  if (found.known && found.known.direction) return { direction: found.known.direction, verb: found.known.verb || null, by: 'known' };
  if (port.class === 'http') {
    const method = HTTP_DIRECTIONS[requestMethod(found)];
    if (method) return { direction: method[0], verb: method[1], by: 'http' };
  }
  const mode = port.class === 'file' ? openMode(chain) : null;
  if (mode) return { direction: mode, verb: null, by: 'mode' };
  const family = writeFamily(chain);
  const verb = family ? family.verb : null;
  const used = resultUsed(chain[chain.length - 1], fn);
  const query = used && !family;
  if (chain.some((fact) => fact.args.some((arg) => carriesData(arg, fact, fn, port.class, query, held, context, vocab)))) return { direction: 'write', verb, by: 'flow' };
  if (family && family.decides) return { direction: 'write', verb, by: 'name' };
  return used ? { direction: 'read', verb: null, by: 'flow' } : { direction: null, verb: null, by: null };
}

/**
 * Whether a use of a call's result, or of a variable holding it, treats it as many records: iterated, or handed to
 * or called with a method like map, Where, iter or len, or read for its length or count. Indexing tells nothing, since
 * row["id"] indexes one record, and neither does wrapping it, like Some(row) in Rust.
 * @param {{what?: string, use?: string, field?: string, call?: {name: string}}} use
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function usedAsMany(use, vocab) {
  if ((use.what || use.use) === 'iterate') return true;
  if (use.field && MANY_USES.has(use.field.toLowerCase())) return true;
  if (!use.call || vocab.wrapperCalls.has(use.call.name) || vocab.wrappers.has(use.call.name)) return false;
  return MANY_USES.has(use.call.name.toLowerCase());
}

/**
 * Whether a value handed to a call as an argument is returned wrapped: the call, and each call its result is handed
 * on to, wraps a value in one of the language's wrapper types, like Ok(rows) or Ok(Json(rows)) in Rust, and the
 * outermost one is returned.
 * @param {{pos: number, end: number, argIndex: number}|undefined} into the call the value is handed to
 * @param {object} fn
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function returnedWrapped(into, fn, vocab) {
  let place = into;
  while (place && place.argIndex >= 0) {
    const key = placeKey(place);
    const fact = fn.calls.find((item) => placeKey(item.call) === key);
    if (!fact || !(vocab.wrapperCalls.has(fact.call.name) || vocab.wrappers.has(fact.call.name))) return false;
    if (fact.use === 'return') return true;
    place = fact.into;
  }
  return false;
}

/**
 * Whether a field read from a value is then treated as many records: iterated over, like `for row in result.rows`,
 * called with a method like map, like response.data.map(...), or handed to one, like len(response.items).
 * @param {number} start where the read starts
 * @param {string} field
 * @param {string|null} ref the read as written when it is plain names, like "response.data"
 * @param {object} fn
 * @returns {boolean}
 */
function fieldUsedAsMany(start, field, ref, fn) {
  for (const list of fn.events.values()) {
    if (list.some((event) => event.kind === 'def' && event.what === 'element' && event.span && event.span[0] === start)) return true;
  }
  return fn.calls.some((fact) => {
    if (!MANY_USES.has(fact.call.name.toLowerCase())) return false;
    const last = fact.call.receiver ? fact.call.receiver.match(/[\w$]+$/) : null;
    return (fact.call.pos === start && Boolean(last) && last[0] === field) || (ref !== null && fact.args.some((arg) => arg.ref === ref));
  });
}

/**
 * Whether a field is one a record declares, so reading it shows the value is that one record rather than a response
 * or result set that holds records, like rows or data.
 * @param {string} field
 * @param {string[]} records
 * @param {PortContext} context
 * @returns {boolean}
 */
function recordField(field, records, context) {
  return records.some((name) => (context.declarations.get(name) || []).some((declaration) => declaration.fields.some((item) => item.name === field)));
}

/**
 * Whether a call names a collection as its type argument, like axios.get<Order[]>(url) or json::<Vec<Order>>().
 * @param {import('../core').CallFact} fact
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {boolean}
 */
function listedType(fact, vocab) {
  return fact.call.typeArgs.some((arg) => Boolean((typeName(arg, vocab) || {}).many));
}

/**
 * What the uses and types of a call's result say about how many records it holds: many when it, or a field read
 * from it that no record the chain names or the result is typed as declares, is iterated, handed to a collection
 * method or typed as a collection, or the call names a collection as its type argument; one when it is typed as a
 * declared record or a field a record the chain names declares is read or written on it. A field a record declares
 * that is iterated, like order.lines, is that one record's child collection. Reading any other field, like rows or
 * data, tells nothing by itself. A result the function returns,
 * as it is or wrapped like Ok(rows), has the function's return type. When the result is held in a variable and read
 * through a call on it that takes no arguments, like the body of a response read by res.json(), r.json() or
 * resp.json::<Vec<Order>>(), what that call's result says counts too, many before one.
 * @param {import('../core').CallFact} end
 * @param {object} fn
 * @param {string[]} entities the declared records the chain names
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @param {number} depth how many calls the result has been read through
 * @returns {{many: boolean, one: boolean}}
 */
function resultCount(end, fn, entities, context, vocab, depth) {
  const outer = end.into ? fn.calls.find((fact) => placeKey(fact.call) === placeKey(end.into)) : null;
  const holder = definedBy(end, fn);
  const uses = holder ? usesAfter(fn, holder.name, holder.def) : [];
  const returned = end.use === 'return' || returnedWrapped(end.into, fn, vocab) || uses.some((use) => use.what === 'return' || returnedWrapped(use.call, fn, vocab));
  const type = typeName((holder && holder.def.type) || (returned ? fn.returnType : null), vocab);
  const declared = Boolean(type && type.name && context.declarations.has(type.name));
  const records = declared ? [...entities, type.name] : entities;
  const listField = (field) => !recordField(field, records, context);
  const fieldMany = uses.some((use) => use.field && listField(use.field) && fieldUsedAsMany(use.pos, use.field, `${holder.name}.${use.field}`, fn));
  const usedMany = usedAsMany({ use: end.use, field: end.field, call: outer ? outer.call : undefined }, vocab) || (end.field && listField(end.field) && fieldUsedAsMany(end.top[0], end.field, null, fn));
  const through = depth < MAX_READ_THROUGH ? uses.filter((use) => use.call && use.call.argIndex === -1).map((use) => fn.calls.find((fact) => placeKey(fact.call) === placeKey(use.call))) : [];
  const read = through.filter((fact) => fact && !fact.args.length && !usedAsMany({ call: fact.call }, vocab)).map((fact) => resultCount(fact, fn, entities, context, vocab, depth + 1));
  const many = Boolean(usedMany || listedType(end, vocab) || fieldMany || uses.some((use) => (!use.field || listField(use.field)) && usedAsMany(use, vocab)) || (type && type.many)) || read.some((count) => count.many);
  const fields = [end.field, ...uses.filter((use) => (use.what === 'read-field' || use.what === 'write-field') && !use.call).map((use) => use.field)];
  const one = declared || fields.some((field) => field && recordField(field, entities, context)) || read.some((count) => count.one);
  return { many, one: !many && one };
}

/**
 * How many records a port call's result holds, from how it is used and its types, never from the port call's own
 * name: many when resultCount says so or a call in the chain names a collection as its type argument; one when
 * resultCount says so or its URL ends in a placeholder; null when nothing tells. A type argument that is not a
 * collection, like Order in `const rows = await db.query<Order>(sql)`, names the record but not how many, so a variable
 * holding the result has a type of its own only when one is written for it, as it would be for the call returned
 * directly.
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {string[]} entities the declared records the chain names
 * @param {string|null} endpoint
 * @param {PortContext} context
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {'one'|'many'|null}
 */
function cardinalityOf(chain, fn, entities, endpoint, context, vocab) {
  const count = resultCount(chain[chain.length - 1], fn, entities, context, vocab, 0);
  if (count.many || chain.some((fact) => listedType(fact, vocab))) return 'many';
  return count.one || (endpoint && /:p$/.test(endpoint)) ? 'one' : null;
}

/**
 * The function that binds each name a function can see as a parameter or variable: the function itself, or the
 * innermost function it is written inside that binds the name.
 * @param {object} fn
 * @param {object[]} functions the functions of the same file, in the order they are read
 * @returns {Map<string, object>}
 */
function bindersOf(fn, functions) {
  const binders = new Map();
  const outers = functions.filter((outer) => outer.startLine <= fn.startLine && outer.endLine >= fn.endLine);
  outers.sort((a, b) => (b.endLine - b.startLine) - (a.endLine - a.startLine));
  for (const outer of outers) {
    outer.params.forEach((param) => binders.set(param.name, outer));
    for (const [name, list] of outer.events) if (list.some((event) => event.kind === 'def')) binders.set(name, outer);
  }
  return binders;
}

/**
 * Indexes the files of the codebase by the module their top-level names are imported from.
 * @param {PortContext} context
 * @returns {ModuleIndex}
 */
function moduleIndex(context) {
  const index = { exact: new Map(), tail: new Map() };
  const add = (map, name, file) => map.set(name, [...(map.get(name) || []), file]);
  for (const file of context.bindings.keys()) {
    const name = context.moduleOf ? context.moduleOf(file) : null;
    if (!name) continue;
    add(index.exact, name, file);
    for (const match of name.matchAll(/\/|::|\./g)) add(index.tail, name.slice(match.index + match[0].length), file);
  }
  return index;
}

/**
 * The one file of the codebase a binding's module names: the file whose module it is, or, for a module written with
 * a separator, like app.db, the one file whose module ends with it. Null for a package or a module several files
 * could be.
 * @param {string} module
 * @param {ModuleIndex} modules
 * @returns {string|null}
 */
function moduleFile(module, modules) {
  const files = modules.exact.get(module) || (/\/|::|\./.test(module) && modules.tail.get(module)) || [];
  return files.length === 1 ? files[0] : null;
}

/**
 * Where a name a file binds at its top level is defined, or null when the file does not bind it: the file and its
 * binding there, followed through files of the codebase that import and export it again; a module no file's module
 * names, like a relative path or a path alias, is the file the importing file's language reads it as. A namespace or default import
 * is followed to the name the module exports as itself, or else to the member read from it, like pool in
 * db.pool.query(sql). An import from a package, or from a module no one file of the codebase is, stays the importing
 * file's binding. An import of a file of the codebase that does not bind the name at its top level, like a default
 * export of `ordersSlice.reducer`, keeps the import's binding and gives the file it imports.
 * @param {string} file
 * @param {string} name
 * @param {string|null} member the member read from the name
 * @param {{bindings: Map<string, Map<string, import('../core').Binding>>}} context
 * @param {ModuleIndex} modules
 * @param {number} [hops] how many imports have been followed
 * @returns {{file: string, binding: import('../core').Binding}|null}
 */
function definitionOf(file, name, member, context, modules, hops = 0) {
  const binding = (context.bindings.get(file) || new Map()).get(name);
  if (!binding) return null;
  const source = binding.module && hops < MAX_IMPORT_HOPS ? moduleFile(binding.module, modules) || (context.resolveModule ? context.resolveModule(file, binding.module) : null) : null;
  return (source && exportedBy(source, binding.member, member, context, modules, hops + 1)) || { file: source || file, binding };
}

/**
 * Where a name a file of the codebase gives other files is defined, as definitionOf follows it: the name imported
 * from the file, or, when the module itself is imported, the name it exports as itself, or else the member read from
 * it; a name imported as default, like User in `export { default as User } from "./User"`, is the name it exports as
 * itself. Null when the file binds no such name at its top level.
 * @param {string} source the file
 * @param {string|null} imported the name imported from it, or null for the module itself
 * @param {string|null} member the member read from the module
 * @param {{bindings: Map<string, Map<string, import('../core').Binding>>}} context
 * @param {ModuleIndex} modules
 * @param {number} [hops] how many imports have been followed
 * @returns {{file: string, binding: import('../core').Binding}|null}
 */
function exportedBy(source, imported, member, context, modules, hops = 0) {
  const names = context.bindings.get(source);
  const marked = names && [...names.values()].find((item) => item.default);
  const exported = names && (imported === 'default' ? marked : imported ? names.get(imported) : marked || (member && names.get(member)));
  return exported ? definitionOf(source, exported.name, null, context, modules, hops) : null;
}

/**
 * The port id of a root a file binds at its top level, or null when the file does not bind it. A root the codebase
 * defines is known by the file that defines it and its name there, as definitionOf follows it, so a module-level pool
 * is one port in the file that makes it and in every file that imports it. A root imported from a package, or from a
 * file of the codebase that does not bind it, is known by the module and the name imported from it.
 * @param {string} file
 * @param {string} name
 * @param {string|null} member the member the chain reads from the root
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {string|null}
 */
function bindingId(file, name, member, context, modules) {
  const found = definitionOf(file, name, member, context, modules);
  if (!found) return null;
  const { binding } = found;
  if (!binding.module) return `${found.file}#${binding.name}`;
  return binding.member ? `${binding.module}#${binding.member}` : binding.module;
}

/**
 * The way the configuration says a chain crosses the store boundary: read when one of its calls matches a store.read
 * glob, write when one matches a store.write glob, by its name, a dotted or scoped tail of its path, or its root's type
 * with its name, like MyDb.Fetch* for this.db.FetchOrders() with db typed MyDb; null when none matches.
 * @param {import('../core').CallFact[]} chain
 * @param {string|null} typed the root's type name, when known
 * @param {PortContext} context
 * @returns {'read'|'write'|null}
 */
function boundaryOf(chain, typed, context) {
  const configured = context.boundaries || {};
  const names = (fact) => [...tailNames(fact.call), ...(typed ? [`${typed}.${fact.call.name}`] : [])];
  const found = ['read', 'write'].find((direction) => chain.some((fact) => globMatch(configured[`store.${direction}`] || [], names(fact))));
  return found || null;
}

/**
 * Adds to a chain's evidence what a known data-access library says it is: certain evidence of its own (known), and
 * the records and tables it names.
 * @param {object} found the chain's evidence
 * @param {{class?: string, entities?: string[], tables?: string[], direction?: string, verb?: string|null}} known
 */
function knownCall(found, known) {
  found.known = known;
  found.kinds.add('known');
  for (const name of known.entities || []) if (!found.entities.includes(name)) found.entities.push(name);
  for (const table of known.tables || []) if (!found.tables.includes(table)) found.tables.push(table);
  if (found.entities.length) found.kinds.add('entity');
}

/**
 * A chain worth looking at as a possible port call: its root, the root's type and the evidence it shows, or null for
 * a chain that does not start on plain names, starts by running a function written in place or loading a module, like
 * an IIFE or import('./editor'), calls a method of the object the function runs on, like this.fetchData(), with no
 * SQL text, URL, standard-library I/O, configured port or known library to show I/O, calls a parameter, calls a declared record, is made on a value of one of
 * the language's in-memory types, like a Rust HashMap or a C# Dictionary, starts by wrapping a value
 * the way the language does, like Some(x) or Ok(x) in Rust, starts with a qualified call the language's operation
 * table names as parsing or serializing in memory, like JSON.parse or serde_json::from_str, or goes to code in the
 * codebase. A call with a SQL text is a port call whatever it goes to, and so is one linked to code in the codebase
 * only by its name that shows a URL, standard-library I/O or a configured port, and so is one the configuration names
 * as a store boundary, whatever its root is. A port is known by the root's type, else the standard-library name it
 * matched. Otherwise a root a function binds, as a parameter or variable, is known by that
 * function and the root, so variables of the same name in two functions are two roots; a root reached through this
 * or self by the file and root; a root the file binds at its top level by bindingId, so requests, or requests imported
 * as rq, is one port in every file, and a module-level client is one port in the file that makes it and in every file
 * that imports it; and a root nothing in the file binds, like a global or a type, by its name. A chain a known
 * data-access library makes on a record class of the codebase, or on a value of it, like a Sequelize Document.findAll()
 * or document.save(), is known by the file that declares the class and its name, however the class was imported. A
 * recognizer that is on
 * can say what the chain is from the data-access library it uses, as knownCall adds it, which also keeps a chain on a
 * declared type, like a Django Order.objects.filter(...), or drop one that only builds something in memory, like a
 * TypeORM create(dto).
 * @param {import('../core').CallFact[]} chain
 * @param {object} fn
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @param {PortContext} context
 * @param {ModuleIndex} modules
 * @returns {{chain: import('../core').CallFact[], id: string, found: object}|null}
 */
function candidateOf(chain, fn, binders, context, modules) {
  const root = rootOf(chain);
  if (!root || chain[0].call.inPlace) return null;
  const vocab = context.vocabOf(fn.file);
  if (root.path.length === 1 && vocab.wrapperCalls.has(root.root)) return null;
  if (tailNames(chain[0].call).some((name) => /[.:]/.test(name) && IN_MEMORY.has(vocab.opNames.get(name)))) return null;
  const head = root.root.split('.').pop();
  const named = boundaryOf(chain, null, context);
  const member = root.root.includes('.');
  const binder = member ? null : binders.get(root.root);
  const binding = member || binder ? null : (context.bindings.get(fn.file) || new Map()).get(root.root);
  const bound = binding ? bindingId(fn.file, root.root, root.member, context, modules) : null;
  const at = bound ? bound.lastIndexOf('#') : -1;
  const defined = at > 0 && context.bindings.has(bound.slice(0, at)) ? context.bindings.get(bound.slice(0, at)).get(bound.slice(at + 1)) : null;
  Object.assign(root, { module: binding ? binding.module : null, imported: binding ? binding.member : null, type: rootType(fn, root.root, context), defined: defined || binding || null });
  const known = context.recognized ? context.recognized.classifyCall(chain, root, fn) : null;
  if (known && known.skip) return null;
  if (!named && !known && ((root.path.length === 1 && fn.params.some((param) => param.name === root.root)) || context.declarations.has(head))) return null;
  const written = root.type ? readType(root.type) : null;
  if (!named && !known && written && vocab.memoryTypes.has(written.name.split(/::|\./).pop())) return null;
  const type = typeName(root.type, vocab);
  const typed = type && type.name;
  const own = member ? `${fn.file}#${root.root}` : binder && `${binder.key}#${root.root}`;
  root.object = Boolean(typed || own || (at > 0 && context.bindings.has(bound.slice(0, at))));
  const found = evidenceOf(chain, fn, root, typed, binders, context, modules);
  found.boundary = named || boundaryOf(chain, typed, context);
  if (found.boundary || configured(root, typed, !member && !binder, defined ? { file: bound.slice(0, at), binding: defined } : null, fn, context)) found.kinds.add('config');
  if (known) knownCall(found, known);
  if (SELF_NAMES.has(root.root) && !['sql', 'url', 'locator', 'stdlib', 'config', 'known'].some((kind) => found.kinds.has(kind))) return null;
  const located = found.kinds.has('sql') || found.boundary || found.known || (context.byName && context.byName(chain[0], fn) && (chainClass(found) || { strength: 0 }).strength >= 2);
  if (context.resolves && context.resolves(chain[0], fn) && !located) return null;
  return { chain, id: (known && known.port) || typed || found.stdlibName || own || bound || root.root, found };
}

/**
 * The ids the variables that hold a chain's result have as roots, as candidateOf would know a chain on them: one
 * variable, or each name a destructuring binds, like a and b in `const [a, b] = await Promise.all([...])`.
 * @param {{chain: import('../core').CallFact[]}} candidate
 * @param {object} fn the function the candidate's chain belongs to
 * @param {Map<string, object>} binders the function that binds each name the function can see
 * @returns {string[]}
 */
function holderIds(candidate, fn, binders) {
  const { top } = candidate.chain[candidate.chain.length - 1];
  const ids = [];
  for (const [name, list] of fn.events) {
    const binder = binders.get(name);
    if (binder && list.some((event) => event.kind === 'def' && event.span && event.span[0] === top[0] && event.span[1] === top[1])) ids.push(`${binder.key}#${name}`);
  }
  return ids;
}

/**
 * The chains on a variable that holds another chain's result, settled: such a variable is not a port of its own.
 * What an awaited call gave back, like the response of `await fetch(url)` or the rows of a query, is data, so a call
 * on it, like res.json() or response.EnsureSuccessStatusCode(), is kept only when it carries a SQL text or URL of its
 * own, like a query on a connection a pool handed out. So is what a call that only schedules, waits for or combines
 * work gave back, like the responses of `const [a, b] = await Promise.all([fetch(x), fetch(y)])`, a task or a lock,
 * awaited or not. What any other call that is not awaited gave back is a handle, like a query builder, a client made
 * by axios.create() or a cursor, so a call on it is kept when it shows any certain evidence. A handle a configured port
 * gave back is on a configured port too, like conn in `conn = psycopg.connect(dsn); conn.fetch_one(id)` with psycopg
 * configured. The making of a handle is no port call, so a kept call keeps the variable's own id.
 * @template {{chain: import('../core').CallFact[], id: string, found: object, holders: string[]}} T
 * @param {T[]} candidates every function's candidates, each with the ids of the variables that hold its result
 * @returns {T[]}
 */
function settleHeld(candidates) {
  const sources = new Map(candidates.flatMap((candidate) => candidate.holders.map((holder) => [holder, candidate])));
  return candidates.filter((candidate) => {
    const source = sources.get(candidate.id);
    if (!source || source === candidate) return true;
    const awaited = source.found.waits || source.chain.some((fact) => fact.call.awaited);
    if (!awaited && source.found.kinds.has('config') && !source.found.boundary) candidate.found.kinds.add('config');
    return [...candidate.found.kinds].some((kind) => (awaited ? kind === 'sql' || kind === 'url' : CERTAIN.has(kind)));
  });
}

/**
 * Whether a chain is a constructor call alone, like new SqlConnection(cs) or Client::new().
 * @param {import('../core').CallFact[]} chain
 * @returns {boolean}
 */
function constructs(chain) {
  return chain.length === 1 && Boolean(chain[0].call.construct);
}

/**
 * The candidates left once the making of handles is taken out: a constructor call alone is no port call, since it
 * only makes the object that later calls do I/O with, so it is dropped when a call that is no constructor call alone
 * reads its arguments, or when it shows no SQL text or URL of its own. One that shows a SQL text or URL that no such
 * call reads, like new EventSource('/api/events'), stays, so the text is not lost.
 * @template {{chain: import('../core').CallFact[], found: object, index: number}} T
 * @param {T[]} candidates
 * @param {object[]} functions
 * @returns {T[]}
 */
function withoutMaking(candidates, functions) {
  const lent = new Set(candidates.filter((candidate) => !constructs(candidate.chain)).flatMap((candidate) => candidate.found.lent));
  return candidates.filter((candidate) => {
    if (!constructs(candidate.chain)) return true;
    const located = candidate.found.kinds.has('sql') || candidate.found.kinds.has('url');
    return located && !lent.has(`${functions[candidate.index].file}#${placeKey(candidate.chain[0].call)}`);
  });
}

/**
 * The function each call belongs to. A function's calls include those of the functions nested in it, so a call is
 * given to the innermost one: the function with the fewest lines that holds it, and on a tie the one read later.
 * @param {object[]} functions
 * @returns {Map<string, object>} by file and place
 */
function innermostOwners(functions) {
  const owner = new Map();
  for (const fn of functions) {
    for (const fact of fn.calls) {
      const key = `${fn.file}#${placeKey(fact.call)}`;
      const held = owner.get(key);
      if (!held || fn.endLine - fn.startLine <= held.endLine - held.startLine) owner.set(key, fn);
    }
  }
  return owner;
}

/**
 * Whether a variable is only handed on as an argument to calls whose results go on, as a statement is handed to the
 * call that runs it, rather than used as data: read or written, iterated, returned, or handed to a call made only for
 * what it does.
 * @param {{name: string, def: import('../core').FlowEvent}} holder
 * @param {object} fn
 * @returns {boolean}
 */
function onlyHandedOn(holder, fn) {
  const uses = usesAfter(fn, holder.name, holder.def);
  return uses.length > 0 && uses.every((use) => {
    if (!use.call || use.call.argIndex < 0) return false;
    const fact = fn.calls.find((item) => placeKey(item.call) === placeKey(use.call));
    return Boolean(fact) && resultUsed(fact, fn);
  });
}

/**
 * The variables of a function that hold data a store call gave back: the result of a port call whose chain names a
 * table or record, unless the variable is only handed on to calls whose results go on, like stmt in
 * `stmt = select(Order).where(...); session.execute(stmt).scalars().all()`, which is the query those calls run. What a
 * chain named for a write family made, like order in `order = repo.create(dto); return repo.save(order)` or stmt in
 * `stmt = insert(Order).values(...)`, is data however it is used. Each variable keeps the records its calls named.
 * @param {{chain: import('../core').CallFact[], found: object}[]} own the function's port calls
 * @param {object} fn
 * @returns {Map<string, string[]>}
 */
function heldData(own, fn) {
  const held = new Map();
  for (const { chain, found } of own) {
    const holder = found.tables.length || found.entities.length ? definedBy(chain[chain.length - 1], fn) : null;
    if (holder && (writeFamily(chain) || !onlyHandedOn(holder, fn))) held.set(holder.name, [...(held.get(holder.name) || []), ...found.entities]);
  }
  return held;
}

/**
 * Finds the ports of a codebase and every call on them. A port is a root object or function whose calls do not go
 * to code in the codebase; it is I/O when any call on it anywhere in files of the same language shows certain evidence
 * (awaited, SQL, URL, declared record, standard library, configuration), so every call on it counts there. Roots of
 * the same name in two languages, like Path in Python and in Rust, are two ports. A port with only a repository-like or
 * client-like name is kept as a heuristic port. Its class comes from the strongest evidence most of its calls show,
 * as portClass tells. The making of a handle is no port call, as withoutMaking tells, and neither is a call that only
 * schedules, waits for or combines work, like Promise.all, asyncio.sleep, Task.WhenAll or tokio::spawn, though what it
 * gives back settles the calls made on it, as settleHeld tells. Nor is a chain that registers routes, as
 * registeringCalls finds it. Each port call gets its direction and cardinality from how its data and result are used.
 * @param {object[]} functions the functions of the consistency input
 * @param {PortContext} context
 * @returns {{ports: Map<string, {id: string, class: string, certain: boolean, evidence: string[]}>, calls: PortCall[]}}
 *   ports are by id, or by id and language, like "Path (Rust)", when ports of that id are in several languages
 */
function findPorts(functions, context) {
  const owner = innermostOwners(functions);
  const byFile = new Map();
  for (const fn of functions) byFile.set(fn.file, [...(byFile.get(fn.file) || []), fn]);
  const modules = moduleIndex(context);
  const candidates = withoutMaking(settleHeld(functions.flatMap((fn, index) => {
    const binders = bindersOf(fn, byFile.get(fn.file));
    const routing = registeringCalls(fn, dataHolder(fn, binders, context));
    const own = chainsOf(fn.calls).filter((chain) => owner.get(`${fn.file}#${placeKey(chain[chain.length - 1].call)}`) === fn && !chain.some((fact) => routing.has(placeKey(fact.call))));
    return own.map((chain) => candidateOf(chain, fn, binders, context, modules)).filter(Boolean).map((candidate) => ({ ...candidate, index, holders: holderIds(candidate, fn, binders) }));
  })).filter((candidate) => !candidate.found.waits), functions);
  const byFunction = functions.map(() => []);
  candidates.forEach((candidate) => byFunction[candidate.index].push(candidate));
  const keyOf = (candidate) => `${languageName(functions[candidate.index].file)}\n${candidate.id}`;
  const gathered = new Map();
  for (const candidate of candidates) {
    const port = gathered.get(keyOf(candidate)) || { id: candidate.id, votes: [], nouns: new Set(), evidence: new Set() };
    candidate.found.kinds.forEach((kind) => port.evidence.add(kind));
    const vote = chainClass(candidate.found);
    if (vote) port.votes.push(vote);
    if (candidate.found.noun) port.nouns.add(candidate.found.noun);
    gathered.set(keyOf(candidate), port);
  }
  const kept = new Map();
  for (const [key, port] of gathered) {
    const certain = [...port.evidence].some((kind) => CERTAIN.has(kind));
    if (certain || port.nouns.size) kept.set(key, { id: port.id, class: portClass(port.votes, port.nouns), certain, evidence: [...port.evidence].sort() });
  }
  const shared = new Set([...kept.values()].map((port) => port.id).filter((id, index, ids) => ids.indexOf(id) !== index));
  const ports = new Map([...kept].map(([key, port]) => [shared.has(port.id) ? `${port.id} (${key.split('\n')[0]})` : port.id, port]));
  const calls = [];
  functions.forEach((fn, index) => {
    const own = byFunction[index].filter((candidate) => kept.has(keyOf(candidate)));
    const vocab = context.vocabOf(fn.file);
    const held = heldData(own, fn);
    for (const candidate of own) {
      const { chain, id, found } = candidate;
      const port = kept.get(keyOf(candidate));
      const end = chain[chain.length - 1];
      calls.push({
        key: fn.key,
        file: fn.file,
        pos: end.call.pos,
        end: end.call.end,
        name: end.call.name,
        port: id,
        class: port.class,
        certain: port.certain,
        evidence: [...found.kinds].sort(),
        ...directionOf(chain, fn, port, found, held, context, vocab),
        cardinality: cardinalityOf(chain, fn, found.entities, port.class === 'http' ? found.endpoint : null, context, vocab) || (found.known && found.known.cardinality) || null,
        tables: found.tables,
        paged: found.paged,
        entities: found.entities,
        endpoint: port.class === 'http' ? found.endpoint : null,
        template: port.class === 'http' ? found.template : null,
        method: port.class === 'http' ? requestMethod(found) : null,
        ...(found.known && found.known.checks ? { checks: found.known.checks } : {}),
      });
    }
  });
  return { ports, calls };
}

module.exports = { findPorts, awaitedInside, dataHolder, bindersOf, isRecord, ownerDeclarations, innermostOwners, chainsOf, placeKey, moduleIndex, definitionOf, exportedBy, heldString, givenMethod };
