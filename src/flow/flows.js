const { languageOf } = require('../extract');
const { TRANSACTION_CALL } = require('../core');
const { findPorts, dataHolder, bindersOf, isRecord, ownerDeclarations, innermostOwners, placeKey } = require('./ports');
const { routeOf, registrations, attachmentCalls } = require('./boundaries');
const { routeMounts } = require('./mounts');
const { typeName, readType, simpleName } = require('./identity');
const { callOp, globMatch, isErrorOp, buildsError, guardOp, siteOps, tryOp, portKind, readKind, requestPart } = require('./taxonomy');
const { buildLinks } = require('./link');
const { traceFlows } = require('./trace');
const { joinStacks } = require('./join');
const { recognize } = require('./recognizers');

const RECEIVERS = new Set(['this', 'self', 'Self']);
const CONSTRUCTORS = new Set(['constructor', '__init__']);
const USE_OPS = new Set(['VALIDATE', 'AUTHORIZE', 'LOG', 'NULL_GUARD', 'TYPE_CHECK']);
const VALIDATE_FAMILY = new Set(['VALIDATE', 'NULL_GUARD', 'TYPE_CHECK']);
const CONTAINERS = new Set(['write', 'ui', 'throw']);
const PLACEHOLDERS = /\{(\w+)[^}]*\}|<(?:\w+:)?(\w+)>|:(\w+)/g;
const FLAG_LITERALS = new Set(['bool', 'null']);
const UNWRAP = 'UNWRAP';

/**
 * One local flow: a value followed inside one function from where it enters to where it leaves, with what is done to
 * it on the way. Calls to code of the codebase end a flow (sink call) and start another (source callee); trace.js
 * links them through the call's site. A value handed to a component in markup ends at a ui sink that names the
 * component and prop, and is followed into the component the same way.
 * @typedef {object} LocalFlow
 * @property {string} key the function's key
 * @property {string} function the function's qualified name
 * @property {string} file
 * @property {{kind: string, line: number, part?: string|null, param?: number, field?: string, port?: string,
 *   sql?: boolean, awaited?: boolean, callee?: string, site?: string, holder?: string, certain: boolean}} source field
 *   is the name a destructured parameter binds; sql is true for a port call whose chain carries SQL text, awaited for
 *   a port or callee call whose chain is awaited; site is where the call a callee source is the result of is, as pos:end
 * @property {{op: string, confidence: string, by?: string, conditionalOnParam?: number, conditionTruthy?: boolean}[]}
 *   ops in the order they are done, repeats collapsed; conditionTruthy tells whether an op done under a test of a
 *   parameter is done when that parameter is truthy or when it is falsy
 * @property {{kind: string, line: number, port?: string, sql?: boolean, callee?: string, argIndex?: number,
 *   keyword?: string, site?: string, literals?: object[], tag?: string, prop?: string|null, holder?: string,
 *   fields?: string[], certain: boolean}} sink keyword is the name an argument is passed by; site is where the call a
 *   call sink hands the value to is, as pos:end; literals are the true, false and null literal arguments of that call;
 *   fields are the field names of the value a response, a returned value or a port write is handed, when the code
 *   shows them
 * @property {'one'|'many'|null} cardinality how many records the source holds
 * @property {string[]} identity the strong identity keys the source names, like store:orders or type:Order
 * @property {boolean} [unwrapped] whether the value goes on as a field read from the result of the call the source is,
 *   like res.data from `const res = await http.get(url)`
 */

/**
 * What the configuration says about how data crosses the process edge and what is done to it, so in-house layers and
 * validators need no code change; config matches count as certain.
 * @typedef {object} FlowOptions
 * @property {string[]} [ports] module, type or root names that are ports
 * @property {{'store.read'?: string[], 'store.write'?: string[], entry?: string[]}} [boundaries] receiver.name globs of
 *   calls that read or write the store, and globs of functions that are entries: a name, or @ and an attachment name
 * @property {Object<string, string[]>} [ops] receiver.name globs of calls that do an operation, by operation
 * @property {string[]} [recognizers] the optional recognizers to turn on; when left out, each one whose signals the
 *   codebase shows is on, and an empty list turns them all off
 */

/**
 * The context the port check and the flows read the codebase through: declarations by name, top-level bindings and
 * the namespaces plain using directives bring in by file, each file's language, the links of calls between functions, whether a call goes to code of the codebase,
 * which it does when it has a link of any kind, and whether that link was found by the method's name alone, what
 * the configuration says: the ports, the store boundaries and the operations it names, and what the optional
 * recognizers that are on tell.
 * @param {object[]} parts the consistency input of every file
 * @param {FlowOptions} options
 * @returns {import('./ports').PortContext & {links: ReturnType<typeof buildLinks>, ops: Object<string, string[]>,
 *   recognized: import('./recognizers').Recognized}}
 */
function flowContext(parts, options) {
  const declarations = new Map();
  for (const declaration of parts.flatMap((part) => part.declarations)) declarations.set(declaration.name, [...(declarations.get(declaration.name) || []), declaration]);
  const bindings = new Map(parts.map((part) => [part.file, new Map(part.bindings.map((binding) => [binding.name, binding]))]));
  const usings = new Map(parts.map((part) => [part.file, (part.module && part.module.usings) || []]));
  const moduleOf = (file) => languageOf(file).moduleOf(file);
  const recognized = recognize({ parts, bindings, declarations, moduleOf }, options.recognizers);
  const context = { vocabOf: (file) => languageOf(file).vocab, moduleOf, declarations, bindings, usings, ports: options.ports || [], boundaries: options.boundaries || {}, ops: options.ops || {}, recognized };
  context.links = buildLinks(parts, parts.flatMap((part) => part.functions), context);
  context.resolves = context.links.resolves;
  context.byName = context.links.byName;
  return context;
}

/**
 * The parameter names the routes in some strings bind, like id in '/orders/{id}', '/orders/<int:id>' or
 * '/orders/:id'.
 * @param {(string|null)[]} strings
 * @returns {string[]}
 */
function placeholderNames(strings) {
  return strings.filter((text) => typeof text === 'string' && /[/{<:]/.test(text)).flatMap((text) => [...text.matchAll(PLACEHOLDERS)].map((match) => match[1] || match[2] || match[3]));
}

/**
 * The function a registration names, like list_orders for handlers::orders::list_orders: the function the name links
 * to from where it is written, or else the one function of the codebase with that simple name, or, among several,
 * those in a file whose path holds the segment before it.
 * @param {string} target
 * @param {object|null} fn the function the registration is written in, or null at the top level of a file
 * @param {string} file
 * @param {import('./ports').PortContext & {links: object}} context
 * @param {Map<string, object[]>} byName functions by simple name
 * @returns {object[]}
 */
function registered(target, fn, file, context, byName) {
  const link = context.links.path(target.split(/::|\./), fn, file);
  if (link && link.targets.length) return link.targets;
  const candidates = byName.get(simpleName(target)) || [];
  if (candidates.length < 2) return candidates;
  const segments = target.split(/::|\./);
  const folder = segments.length > 1 ? segments[segments.length - 2] : null;
  return folder ? candidates.filter((fn) => fn.file.split(/[/.]/).includes(folder)) : [];
}

/**
 * The route of a function the configured entry globs name: one written as @ and a name matches an attachment of that
 * name, like @Endpoint for [Endpoint("/orders")], and its path is the attachment's literal, else its text; any other
 * matches the function's simple or qualified name, and its path is that name.
 * @param {{name: string, attachments: string[]}} fn
 * @param {string[]} configured
 * @returns {{verb: null, path: string}|null}
 */
function configuredEntry(fn, configured) {
  const marks = configured.filter((pattern) => pattern.startsWith('@')).map((pattern) => pattern.slice(1));
  for (const text of fn.attachments) {
    const call = attachmentCalls(text).find((item) => globMatch(marks, [item.name, item.name.split('.').pop()]));
    if (call) return { verb: null, path: call.literal === null ? text.trim() : call.literal };
  }
  const names = configured.filter((pattern) => !pattern.startsWith('@'));
  return globMatch(names, [fn.name, simpleName(fn.name)]) ? { verb: null, path: fn.name } : null;
}

/**
 * The plain names the call a function written in place is passed to is also given, like requireAuth in
 * router.post('/orders', requireAuth, async (req, res) => ...).
 * @param {object} fn
 * @param {object} part the consistency input of the function's file
 * @returns {string[]}
 */
function registrationMarks(fn, part) {
  const at = fn.facts.registration;
  if (!at) return [];
  const host = [...part.calls, ...part.functions.flatMap((other) => other.calls)].find((fact) => fact.call.pos === at.pos && fact.call.end === at.end);
  return host ? host.args.filter((arg) => arg.ref).map((arg) => arg.ref) : [];
}

/**
 * The entry functions of the codebase, those a string binds to a route, with their route and the parameter names the
 * route binds: a function whose decorators or attributes carry a route, one passed with a route literal to the call
 * that registers it, and one a registration elsewhere names, like get(list_orders) in .route("/orders", ...). A
 * function the configured entry globs name is an entry too, as configuredEntry tells. An entry registered by a call
 * written in code an ignore comment leaves out of the consistency check is marked ignored, with that comment's reason.
 * A route a string binds is put under the literal prefixes it is mounted under, as routeMounts tells, like
 * /api/orders for router.get('/orders', ...) with app.use('/api', router).
 * @param {object[]} parts
 * @param {import('./ports').PortContext} context
 * @param {string[]} configured entry globs from the configuration
 * @returns {Map<string, {verb: string|null, path: string, names: string[], marks?: string[],
 *   ignored?: {reason: string|null}}>} by function key; marks are the other plain names the registering call is given,
 *   like requireAuth in app.post('/orders', requireAuth, create)
 */
function entryRoutes(parts, context, configured) {
  const entries = new Map();
  const byName = new Map();
  for (const fn of parts.flatMap((part) => part.functions)) byName.set(simpleName(fn.name), [...(byName.get(simpleName(fn.name)) || []), fn]);
  const mounts = routeMounts(parts, context);
  for (const part of parts) {
    for (const fn of part.functions) {
      const found = routeOf(fn, part.declarations, context.recognized.routeText);
      const route = found ? { ...found, path: mounts.ofFunction(fn, found.path) } : configuredEntry(fn, configured);
      const written = [...fn.attachments.flatMap((text) => attachmentCalls(text).map((call) => call.literal)), ...(fn.facts.registration ? fn.facts.registration.literals.map((literal) => literal.value) : [])];
      if (route) entries.set(fn.key, { ...route, names: placeholderNames(written), marks: registrationMarks(fn, part) });
    }
  }
  for (const part of parts) {
    const found = [
      ...registrations(part.calls, () => false).map((item) => ({ item, calls: part.calls, at: null })),
      ...part.functions.flatMap((fn) => registrations(fn.calls, dataHolder(fn, bindersOf(fn, part.functions), context)).map((item) => ({ item, calls: fn.calls, at: fn }))),
    ];
    for (const { item, calls, at } of found) {
      const host = calls.find((fact) => fact.call.pos === item.at.pos && fact.call.end === item.at.end);
      const names = placeholderNames(host ? host.call.literals.map((literal) => literal.value) : []);
      const marks = host ? host.args.filter((arg) => arg.ref && arg.ref !== item.target).map((arg) => arg.ref) : [];
      const range = part.ignoredRanges.find((covered) => covered.start < item.at.end && item.at.end <= covered.end);
      const ignored = range ? { ignored: { reason: range.reason } } : {};
      for (const fn of registered(item.target, at, part.file, context, byName)) if (!entries.has(fn.key)) entries.set(fn.key, { verb: item.verb, path: mounts.ofCall(part.file, item.at, item.path), names, marks, ...ignored });
    }
  }
  return entries;
}

/**
 * Whether a position lies in a span.
 * @param {number} pos
 * @param {[number, number]|{start: number, end: number}} span
 * @returns {boolean}
 */
function inside(pos, span) {
  return Array.isArray(span) ? pos >= span[0] && pos < span[1] : pos >= span.start && pos < span.end;
}

/**
 * The places of a function a value can go to, smallest first, and calls before definitions of the same size: each
 * argument of a call, each call as the receiver of what it is called on (a constructor call as what it is built from),
 * each definition's value, each field write, each value put into markup or thrown, and each value the function returns.
 * @param {object} fn
 * @param {object[]} defs
 * @returns {object[]}
 */
function containersOf(fn, defs) {
  const list = [];
  for (const fact of fn.calls) {
    list.push({ type: 'call', fact, index: fact.call.construct ? 0 : -1, start: fact.call.pos, end: fact.call.end });
    for (const arg of fact.args) if (arg.span) list.push({ type: 'call', fact, index: arg.index, arg, start: arg.span[0], end: arg.span[1] });
  }
  for (const def of defs) if (def.span) list.push({ type: 'def', def, start: def.span[0], end: def.span[1] });
  for (const site of fn.facts.sites) if (CONTAINERS.has(site.kind)) list.push({ type: site.kind, site, start: site.start, end: site.end });
  for (const item of fn.facts.returns) if (typeof item.end === 'number') list.push({ type: 'return', start: item.pos, end: item.end });
  const rank = (item) => (item.type === 'call' ? 0 : 1);
  return list.sort((a, b) => (a.end - a.start) - (b.end - b.start) || rank(a) - rank(b));
}

/**
 * Everything the walk of one function needs: its definitions, also by the value they are bound from, and uses with the
 * definition each use reads, the places
 * values go to, its calls by place, the spans of the functions written inside it, and its own parameters.
 * @param {object} fn
 * @param {object} env
 * @returns {object}
 */
function functionScope(fn, env) {
  const defs = [];
  const uses = [];
  for (const [name, list] of fn.events) for (const event of list) (event.kind === 'def' ? defs : uses).push({ ...event, name });
  defs.sort((a, b) => a.pos - b.pos);
  uses.sort((a, b) => a.pos - b.pos);
  defs.forEach((def, index) => { def.id = index; });
  const nested = [...fn.calls.flatMap((fact) => fact.args.filter((arg) => arg.kind === 'function' && arg.span).map((arg) => arg.span)), ...defs.filter((def) => def.what === 'function' && def.span).map((def) => def.span)];
  const ownNames = [...fn.params.map((param) => param.name), ...(fn.facts.receiver ? [fn.facts.receiver.name] : [])];
  const ownParams = new Map();
  for (const def of defs) if (def.what === 'param' && ownNames.includes(def.name) && !ownParams.has(def.name) && !nested.some((span) => inside(def.pos, span))) ownParams.set(def.name, def);
  const picked = defs.filter((def) => def.what === 'param' && !ownNames.includes(def.name) && !nested.some((span) => inside(def.pos, span)));
  const comprehensions = fn.facts.sites.filter((site) => site.kind === 'comprehension');
  for (const def of defs) {
    const spans = def.what === 'element' ? comprehensions : def.what === 'param' && ![...ownParams.values()].includes(def) ? nested.map(([start, end]) => ({ start, end })) : [];
    const around = spans.filter((span) => inside(def.pos, span)).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    if (around) def.scope = { start: around.start, end: around.end, unordered: def.what === 'element' };
  }
  const byName = new Map();
  const bySpan = new Map();
  for (const def of defs) {
    byName.set(def.name, [...(byName.get(def.name) || []), def]);
    if (def.span) bySpan.set(`${def.span[0]}:${def.span[1]}`, [...(bySpan.get(`${def.span[0]}:${def.span[1]}`) || []), def]);
  }
  const usesOf = new Map();
  for (const use of uses) {
    const reaching = (byName.get(use.name) || []).filter((def) => {
      if (def.span && inside(use.pos, def.span)) return false;
      if (def.scope) return inside(use.pos, def.scope) && (def.scope.unordered || def.pos < use.pos);
      return def.pos < use.pos;
    }).pop();
    use.def = reaching || null;
    if (reaching) usesOf.set(reaching.id, [...(usesOf.get(reaching.id) || []), use]);
  }
  const receiverOf = new Map(fn.calls.filter((fact) => fact.into && fact.into.argIndex === -1).map((fact) => [placeKey(fact.into), fact]));
  return {
    fn,
    env,
    vocab: env.context.vocabOf(fn.file),
    defs,
    bySpan,
    uses,
    usesOf,
    nested,
    ownParams,
    picked,
    containers: containersOf(fn, defs),
    calls: new Map(fn.calls.map((fact) => [placeKey(fact.call), fact])),
    receiverOf,
    binders: bindersOf(fn, env.files.get(fn.file).functions),
    entry: env.entries.get(fn.key) || null,
    handles: new Set(),
    partReads: new Set(),
  };
}

/**
 * The innermost place a value written from start to end goes to, leaving out the call the value is the result of, and
 * a call as receiver when the value is in one of its arguments.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @param {import('../core').CallFact|null} exclude the call whose result the value is
 * @returns {object|null}
 */
function containerAt(scope, start, end, exclude) {
  return scope.containers.find((item) => item.start <= start && end <= item.end && !(exclude && item.fact === exclude)
    && !(item.type === 'call' && item.index < 1 && !item.arg && item.fact.args.some((arg) => arg.span && inside(start, arg.span)))) || null;
}

/**
 * The place for a call a value is handed to directly: the argument it is, or the call as receiver.
 * @param {import('../core').CallFact} fact
 * @param {number} index
 * @returns {object}
 */
function callContainer(fact, index) {
  const arg = fact.args.find((item) => item.index === index && item.span);
  return arg ? { type: 'call', fact, index, arg, start: arg.span[0], end: arg.span[1] } : { type: 'call', fact, index, start: fact.call.pos, end: fact.call.end };
}

/**
 * The operations the sites between a value and the place it goes to do to it, innermost first: a spread, slice,
 * comprehension or ? around the value, and MAP when a field read from it is put into a literal object. Of two sites
 * around the same span, the one whose operation is written first is done first, so the comprehension in
 * `[row for row in rows if ok][:10]` filters before the slice pages. A site around the call a value is the receiver
 * of belongs to that call's result, not to the value.
 * @param {object} scope
 * @param {number} start where the value starts: a variable's position, or where the call whose result it is starts
 * @param {number} end where the value ends: just past a variable's position, or where the call ends, so a site must
 *   wrap the call itself, like ? around map_err(...), and not only start where it starts
 * @param {object} container
 * @param {boolean} fieldRead whether the value is a field read from a variable
 * @returns {import('./taxonomy').Op[]}
 */
function passOps(scope, start, end, container, fieldRead) {
  const sites = scope.fn.facts.sites.filter((site) => site.start <= start && end <= site.end && site.start >= container.start && site.end <= container.end
    && !(container.type === 'call' && container.index === -1 && site.end >= container.fact.call.end));
  const written = (site) => (site.at === undefined ? site.start : site.at);
  sites.sort((a, b) => (a.end - a.start) - (b.end - b.start) || written(a) - written(b));
  return sites.flatMap((site) => (site.kind === 'object' ? (fieldRead ? [{ op: 'MAP', confidence: 'certain', pos: site.start }] : []) : siteOps(site)));
}

/**
 * The call at the end of the method chain a call is in, like ToListAsync for Where in _db.Orders.Where(...).ToListAsync().
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {import('../core').CallFact}
 */
function chainEnd(scope, fact) {
  let end = fact;
  while (end.into && end.into.argIndex === -1 && scope.calls.has(placeKey(end.into))) end = scope.calls.get(placeKey(end.into));
  return end;
}

/**
 * The calls of the method chain that ends in a call, first to last.
 * @param {object} scope
 * @param {import('../core').CallFact} end
 * @returns {import('../core').CallFact[]}
 */
function chainTo(scope, end) {
  const chain = [end];
  for (let inner = scope.receiverOf.get(placeKey(end.call)); inner; inner = scope.receiverOf.get(placeKey(inner.call))) chain.unshift(inner);
  return chain;
}

/**
 * The port call a call belongs to, as the call itself or as an earlier call of the chain that ends in it.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {object|null}
 */
function portCallOf(scope, fact) {
  return scope.env.ports.get(`${scope.fn.file}#${placeKey(chainEnd(scope, fact).call)}`) || null;
}

/**
 * What surrounds a call that data leaves through, a port call that writes or a call to code of the codebase: a
 * transaction it runs in, the handler of a try around it, ?, an assertion or a dropped result around it, and the error
 * calls chained after the call the data goes into, like .catch(...) or .map_err(...).
 * @param {object} scope
 * @param {import('../core').CallFact} fact the call the data goes into
 * @returns {import('./taxonomy').Op[]}
 */
function sinkOps(scope, fact) {
  const { facts } = scope.fn;
  const end = chainEnd(scope, fact);
  const ops = facts.scopes.filter((item) => inside(fact.call.pos, item)).slice(0, 1).map((item) => ({ op: 'TRANSACTION', confidence: 'certain', pos: item.start }));
  const handled = facts.tries.filter((item) => inside(fact.call.pos, item)).sort((a, b) => b.start - a.start)[0];
  const policy = handled ? tryOp(handled) : null;
  if (policy) ops.push(policy);
  for (let step = fact; step !== end;) {
    step = scope.calls.get(placeKey(step.into));
    const op = callOp(step.call, scope.vocab, scope.env.context.ops);
    if (op && isErrorOp(op.op)) ops.push(op);
  }
  facts.sites.filter((site) => site.start <= end.call.pos && end.call.end <= site.end).sort((a, b) => (a.end - a.start) - (b.end - b.start)).forEach((site) => ops.push(...siteOps(site).filter((op) => isErrorOp(op.op))));
  return ops;
}

/**
 * The name of a holder obtained from a call that goes neither to the codebase nor to a port, like useState or
 * useSelector: the name a recognizer that is on gives it, or else external and the call's name.
 * @param {object} scope
 * @param {import('../core').CallFact} origin the call the holder comes from
 * @param {object} binder the function that makes that call
 * @param {import('../core').CallFact|null} site the call that hands data to the holder, if any
 * @returns {string}
 */
function externalHolder(scope, origin, binder, site) {
  const named = scope.env.context.recognized.holderName({ name: origin.call.name, fact: origin, fn: binder }, site ? { fact: site, fn: scope.fn } : null);
  return named || `external ${origin.call.name}`;
}

/**
 * The holder a call keeps data in when the function it calls is a value obtained from a call that goes neither to the
 * codebase nor to a port, like setOrders from useState or dispatch from useDispatch, named as externalHolder tells; or
 * null.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {string|null}
 */
function holderOf(scope, fact) {
  if (fact.call.receiver !== null || fact.call.path.length !== 1) return null;
  const binder = scope.binders.get(fact.call.name);
  const def = binder ? (binder.events.get(fact.call.name) || []).filter((event) => event.kind === 'def' && event.span).pop() : null;
  const origin = def ? binder.calls.find((item) => item.top[0] === def.span[0] && item.top[1] === def.span[1]) : null;
  if (!origin || origin.call.construct || origin.call.receiver !== null || scope.env.context.resolves(origin, binder)) return null;
  return scope.env.ports.has(`${binder.file}#${placeKey(chainEnd({ calls: new Map(binder.calls.map((item) => [placeKey(item.call), item])) }, origin).call)}`) ? null : externalHolder(scope, origin, binder, fact);
}

/**
 * Whether a call sends a response: the function is an entry and the call's chain is made on a parameter that carries
 * no request data, like res in res.status(201).json(view). A call that is also handed a function, written in place or
 * named as one of the codebase by a name the function does not bind itself, hands work on to be done later, like
 * background_tasks.add_task(send_report, report), and sends nothing.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {boolean}
 */
function responds(scope, fact) {
  if (!scope.entry) return false;
  const local = (ref) => (scope.fn.events.get(ref.split(/::|\./)[0]) || []).some((event) => event.kind === 'def');
  if (fact.args.some((arg) => arg.kind === 'function' || (arg.ref && !local(arg.ref) && scope.env.functionNames.has(simpleName(arg.ref))))) return false;
  const [first] = chainTo(scope, fact);
  return first.call.path.length > 1 && scope.handles.has(first.call.path[0]);
}

/**
 * Whether a definition writes a field of the function's class by its bare name, like `_cache = orders` in C#, outside
 * a constructor.
 * @param {object} scope
 * @param {object} def
 * @returns {boolean}
 */
function writesField(scope, def) {
  const { fn, env } = scope;
  if (!scope.vocab.bareFields || def.what === 'param' || CONSTRUCTORS.has(simpleName(fn.name)) || fn.params.some((param) => param.name === def.name)) return false;
  return ownerDeclarations(fn, env.context).some((declaration) => declaration.fields.some((field) => field.name === def.name));
}

/**
 * The first parameter of a function written in place, given where it is written.
 * @param {object} scope
 * @param {[number, number]} span
 * @returns {object|null}
 */
function firstParam(scope, span) {
  const inner = scope.nested.filter((other) => other !== span && other[0] >= span[0] && other[1] <= span[1] && (other[0] > span[0] || other[1] < span[1]));
  return scope.defs.find((def) => def.what === 'param' && inside(def.pos, span) && !inner.some((other) => inside(def.pos, other))) || null;
}

/**
 * The mark a source or sink at a port call gets when the call's chain carries SQL text: sql true, or nothing.
 * @param {import('./ports').PortCall} port
 * @returns {{sql?: true}}
 */
function sqlMark(port) {
  return port.evidence.includes('sql') ? { sql: true } : {};
}

/**
 * The mark a source at a port call gets when the call's chain is awaited: awaited true, or nothing.
 * @param {import('./ports').PortCall} port
 * @returns {{awaited?: true}}
 */
function awaitMark(port) {
  return port.evidence.includes('awaited') ? { awaited: true } : {};
}

/**
 * The mark the result of a call to code of the codebase gets when it is awaited where it is made, on the call itself
 * or on a call chained after it: awaited true, or nothing.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {{awaited?: true}}
 */
function awaitedResult(scope, fact) {
  const end = chainEnd(scope, fact);
  for (let step = fact; ; step = scope.calls.get(placeKey(step.into))) {
    if (step.call.awaited) return { awaited: true };
    if (step === end) return {};
  }
}

/**
 * The field names a value written somewhere shows, and whether a literal shows them: those of the literal object,
 * dictionary, initializer or struct expression it is, or of the one the local variable it is set from holds, or else
 * of the record the codebase declares for its type or the variable's, without the fields a recognizer that is on says
 * are never sent when it is serialized, like [JsonIgnore] ones; null when it shows none. hides is set when such fields
 * were left out.
 * @param {object} scope
 * @param {{shape?: import('../core').LiteralShape, type?: string, ref?: string, pos: number}} value
 * @returns {{fields: string[], literal: boolean, hides?: true}|null}
 */
function valueFields(scope, value) {
  if (value.shape && value.shape.fields.length) return { fields: value.shape.fields, literal: true };
  const use = scope.uses.find((item) => item.pos === value.pos && item.def);
  const def = use ? use.def : null;
  if (def && def.shape && def.shape.fields.length) return { fields: def.shape.fields, literal: true };
  const read = typeName(value.type || (def && def.type) || null, scope.vocab);
  const declared = read && read.name ? scope.env.context.declarations.get(read.name) : null;
  if (!declared || !declared[0].fields.length) return null;
  const hidden = scope.env.context.recognized.hiddenFields(declared[0]);
  return { fields: declared[0].fields.map((field) => field.name).filter((name) => !hidden.includes(name)), literal: false, ...(hidden.length ? { hides: true } : {}) };
}

/**
 * The fields of the value a sink is handed, read from the outermost value written from start to end that shows them:
 * the returned value itself, or an argument written there, like the anonymous object in Ok(new { o.Id, o.Total });
 * literal is set when a literal object shows them rather than a declared type, and hides when the declared type keeps
 * fields out of what is sent.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @returns {{fields?: string[], literal?: true, hides?: true}}
 */
function sinkFields(scope, start, end) {
  const { fn } = scope;
  const returned = fn.facts.returns.filter((item) => item.pos === start && item.end === end).map((item) => ({ ...item, size: item.end - item.pos }));
  const args = fn.calls.flatMap((fact) => fact.args).filter((arg) => arg.span && start <= arg.span[0] && arg.span[1] <= end).map((arg) => ({ ...arg, pos: arg.span[0], size: arg.span[1] - arg.span[0] }));
  const found = [...returned, ...args].sort((a, b) => b.size - a.size).map((value) => valueFields(scope, value)).find(Boolean);
  return found ? { fields: [...new Set(found.fields)], ...(found.literal ? { literal: true } : {}), ...(found.hides ? { hides: true } : {}) } : {};
}

/**
 * The fields of the value a sink other than a response is handed, as sinkFields tells, without saying whether its
 * declared type keeps fields out of what is sent.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @returns {{fields?: string[], literal?: true}}
 */
function shownFields(scope, start, end) {
  const { hides, ...shown } = sinkFields(scope, start, end);
  return shown;
}

/**
 * Records that a value reaches a response, with the fields it shows. The value counts as mapped when the code
 * declares the shape it is sent in: the entry declares its response shape, like response_model in FastAPI, or the
 * value's declared type keeps fields out of what is sent, like [JsonIgnore] or #[serde(skip)], as a recognizer that is
 * on tells.
 * @param {object} scope
 * @param {object} run
 * @param {import('./taxonomy').Op[]} ops
 * @param {number} pos
 * @param {number} start where the value handed to the response starts
 * @param {number} end where it ends
 */
function emitResponse(scope, run, ops, pos, start, end) {
  const { hides, ...shown } = sinkFields(scope, start, end);
  const declared = hides || scope.env.context.recognized.mapsResponse(scope.fn);
  emit(run, declared && !ops.some((item) => item.op === 'MAP') ? [...ops, { op: 'MAP', confidence: 'certain', pos }] : ops, { kind: 'response', pos, certain: true, ...shown });
}

/**
 * Records that a value reaches a sink.
 * @param {object} run the walk of one source
 * @param {import('./taxonomy').Op[]} ops
 * @param {object} sink
 */
function emit(run, ops, sink) {
  run.flows.push({ ops, sink });
}

/**
 * The operations the uses of a variable do to it without moving it on: a guard whose test reads it, and a call that
 * validates, authorizes, checks or logs it.
 * @param {object} scope
 * @param {object} use
 * @returns {import('./taxonomy').Op[]}
 */
function usedOps(scope, use) {
  const ops = [];
  for (const guard of scope.fn.facts.guards) {
    const op = guard.test && inside(use.pos, guard.test) ? guardOp(guard) : null;
    if (op) ops.push({ ...op, pos: use.pos });
  }
  const op = use.call && use.call.argIndex >= 0 ? callOp(use.call, scope.vocab, scope.env.context.ops) : null;
  if (op && USE_OPS.has(op.op)) ops.push({ ...op, pos: use.pos });
  return ops;
}

/**
 * Follows a variable's value to every place its uses take it, with the operations of its earlier uses in front.
 * @param {object} scope
 * @param {object} run
 * @param {object} def
 * @param {import('./taxonomy').Op[]} ops
 * @param {number} [after] only uses after this position, for a variable whose field was just written
 * @param {boolean} [picked] whether the variable was bound from a field of the value, by destructuring or unpacking
 */
function followDef(scope, run, def, ops, after = -1, picked = false) {
  const key = `d${def.id}:${after}:${picked}`;
  if (run.seen.has(key)) return;
  run.seen.add(key);
  const uses = (scope.usesOf.get(def.id) || []).filter((use) => use.pos > after);
  const earlier = uses.flatMap((use) => usedOps(scope, use));
  for (const use of uses) followUse(scope, run, use, [...ops, ...earlier.filter((op) => op.pos < use.pos), ...testedWhole(scope, use)], picked);
}

/**
 * The operations of the guards whose test, or one element of whose tested tuple, is a value read whole from a use of
 * a variable, like a match on body or body.email, or a let-else bound from (body.name, body.email), so the value that
 * use takes on has passed the guard. The use is the root of the value: the first read written in it.
 * @param {object} scope
 * @param {object} use
 * @returns {import('./taxonomy').Op[]}
 */
function testedWhole(scope, use) {
  return scope.fn.facts.guards.filter((guard) => guard.binds && guard.values.some((range) => inside(use.pos, range) && !scope.uses.some((other) => other.pos < use.pos && inside(other.pos, range))))
    .map(guardOp).filter(Boolean).map((op) => ({ ...op, pos: use.pos }));
}

/**
 * Whether a use is only read in the condition of a guard that the place found for it holds whole, like user in
 * `return user ? res.json(user) : res.status(404).end()`, whose returned value is what a branch gives, not user.
 * @param {object} scope
 * @param {object} use
 * @param {object} container
 * @returns {boolean}
 */
function onlyTested(scope, use, container) {
  return scope.fn.facts.guards.some((guard) => !guard.binds && inside(use.pos, guard.test) && container.start <= guard.pos && guard.end <= container.end);
}

/**
 * Follows one use of a variable to the place it goes to. A use of a variable bound from a field of a value, by
 * destructuring or tuple unpacking, counts as a field read, like name in `const { name } = req.body`. A field read of
 * a name the source's call result is bound to unwraps that result, like res.data, and marks the way it goes on with an
 * UNWRAP entry that localFlows takes out of the operations.
 * @param {object} scope
 * @param {object} run
 * @param {object} use
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} [picked] whether the variable was bound from a field of the value
 */
function followUse(scope, run, use, ops, picked = false) {
  const fieldRead = picked || use.what === 'read-field' || use.what === 'index-into';
  const direct = use.call ? scope.calls.get(placeKey(use.call)) : null;
  const container = direct ? callContainer(direct, use.call.argIndex) : containerAt(scope, use.pos, use.pos + 1, null);
  const unwrapped = (picked || use.what === 'read-field') && use.def && run.bound && run.bound.has(use.def.id) ? [{ op: UNWRAP, pos: use.pos }] : [];
  if (container && !onlyTested(scope, use, container)) step(scope, run, container, [...ops, ...unwrapped, ...passOps(scope, use.pos, use.pos + 1, container, fieldRead)], fieldRead);
}

/**
 * Follows the result of a call to the place it goes to. When the call is the one whose result the walk's source is,
 * a field read from it on the way, like .data in (await http.get(url)).data, unwraps it and marks the way it goes on
 * with an UNWRAP entry that localFlows takes out of the operations; and when that result is bound to names, those
 * names are the ones a field read unwraps it from.
 * @param {object} scope
 * @param {object} run
 * @param {import('../core').CallFact} fact
 * @param {import('./taxonomy').Op[]} ops
 */
function followResult(scope, run, fact, ops) {
  const key = `c${placeKey(fact.call)}`;
  if (run.seen.has(key)) return;
  run.seen.add(key);
  const next = fact.into ? scope.calls.get(placeKey(fact.into)) : null;
  const container = next ? callContainer(next, fact.into.argIndex) : containerAt(scope, fact.top[0], fact.top[1], fact);
  if (!container) return;
  const own = fact === run.end;
  if (own && container.type === 'def') run.bound = new Set(boundTogether(scope, container.def).map((def) => def.id));
  const read = own && scope.fn.facts.sites.some((site) => site.kind === 'field' && site.start <= fact.call.pos && fact.call.end <= site.end && site.start >= container.start && site.end <= container.end);
  step(scope, run, container, [...ops, ...(read ? [{ op: UNWRAP, pos: fact.call.pos }] : []), ...passOps(scope, fact.call.pos, fact.call.end, container, false), ...testedResult(scope, fact, container)], false);
}

/**
 * The operations of the guards whose test holds a call's result and that the result passes through on its way to the
 * place it goes to, like `?? throw` after FindAsync(id), a let-else bound from fetch_optional(..).await? or a match on
 * it, so the value the result takes on has passed the guard. A result handed to another call inside the test has not
 * passed it yet.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @param {object} container
 * @returns {import('./taxonomy').Op[]}
 */
function testedResult(scope, fact, container) {
  return scope.fn.facts.guards.filter((guard) => guard.test && guard.test[0] <= fact.top[0] && fact.top[1] <= guard.test[1] && container.start <= guard.test[0] && guard.test[1] <= container.end
    && !(container.type === 'call' && guard.test[0] === container.start && container.end === guard.test[1]))
    .map(guardOp).filter(Boolean).map((op) => ({ ...op, pos: fact.top[0] }));
}

/**
 * Follows a value written from start to end, like a member read, to the place it goes to.
 * @param {object} scope
 * @param {object} run
 * @param {number} start
 * @param {number} end
 */
function followRange(scope, run, start, end) {
  const container = containerAt(scope, start, end, null);
  if (container) step(scope, run, container, passOps(scope, start, end, container, false), false);
}

/**
 * The definitions one value is bound to at once: every name a destructuring or a tuple assignment binds from it, like
 * name and email in `const { name, email } = req.body` or `name, email = payload.name, payload.email`.
 * @param {object} scope
 * @param {object} def
 * @returns {object[]}
 */
function boundTogether(scope, def) {
  return def.span ? scope.bySpan.get(`${def.span[0]}:${def.span[1]}`) : [def];
}

/**
 * Takes a value on from the place it reached: into a call, into a variable, into a field, out of the function as its
 * returned value (a response from an entry function), into markup or into an error, into each name it is bound to. A
 * name bound by destructuring or unpacking holds a field of the value.
 * @param {object} scope
 * @param {object} run
 * @param {object} container
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} fieldRead
 */
function step(scope, run, container, ops, fieldRead) {
  const pos = container.start;
  if (container.type === 'call') stepCall(scope, run, container, ops, fieldRead);
  else if (container.type === 'def') {
    for (const def of boundTogether(scope, container.def)) {
      if (writesField(scope, def)) emit(run, ops, { kind: 'held', pos: def.pos, holder: `instance ${def.name}`, certain: true });
      else followDef(scope, run, def, ops, -1, def.what.startsWith('unpack:'));
    }
  } else if (container.type === 'write') stepWrite(scope, run, container, ops, fieldRead);
  else if (container.type === 'return' && scope.entry) emitResponse(scope, run, ops, pos, container.start, container.end);
  else if (container.type === 'return') emit(run, ops, { kind: 'return', pos, certain: true, ...shownFields(scope, container.start, container.end) });
  else if (container.type === 'ui') emit(run, ops, { kind: 'ui', pos, certain: true, ...(container.site.tag ? { tag: container.site.tag, prop: container.site.prop } : {}) });
  else if (container.type === 'throw') emit(run, ops, { kind: 'error', pos, certain: true });
}

/**
 * Takes a value written into a field on: into the holder of the function's class when the field is read through this
 * or self outside a constructor, into a module-level value, or into the local variable or parameter whose field it is.
 * @param {object} scope
 * @param {object} run
 * @param {object} container
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} fieldRead
 */
function stepWrite(scope, run, container, ops, fieldRead) {
  const { fn } = scope;
  const { target } = container.site;
  const root = target.split(/[.[(?!:]/)[0];
  const mapped = fieldRead ? [...ops, { op: 'MAP', confidence: 'certain', pos: container.start }] : ops;
  if (RECEIVERS.has(root) || (fn.facts.receiver && fn.facts.receiver.name === root)) {
    if (!CONSTRUCTORS.has(simpleName(fn.name))) emit(run, ops, { kind: 'held', pos: container.start, holder: `instance ${target}`, certain: true });
    return;
  }
  const local = scope.defs.filter((def) => def.name === root && def.pos < container.start).pop();
  if (local) followDef(scope, run, local, mapped, container.end);
  else if (scope.binders.has(root)) return;
  else if (scope.env.context.bindings.get(fn.file).has(root)) emit(run, ops, { kind: 'held', pos: container.start, holder: `module ${root}`, certain: true });
}

/**
 * Takes a value handed to a call on. A port call that writes is a sink, and one that reads only takes the value as a
 * key; a call to code of the codebase is a sink to be linked later, unless it was linked only by its name and sends
 * the response of an entry function; a call of a holder's setter keeps the value; a
 * call on the response object of an entry sends it; a log call logs it; Err(...) makes it an error. Any other call does
 * what its name says to the value, if anything, and its result takes the value on; a function written in place as an
 * argument of a call made on the value is given it as its first parameter, like order in orders.map((order) => ...).
 * A field read handed to the constructor of a declared record is mapped into it. A default given for a missing value,
 * like unwrap_or(20), swallows an error only for a value that can fail, one a port or a call gave back. The calls of a
 * source's own port chain only do what their names say. A function handed to a call that continues with the result
 * of the source's own call, like then in http.get(url).then((res) => res.data), gets that result as its first
 * parameter, so a field read from that parameter unwraps it.
 * @param {object} scope
 * @param {object} run
 * @param {object} container
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} fieldRead
 */
function stepCall(scope, run, container, ops, fieldRead) {
  const { fact, index, arg } = container;
  const { env, fn, vocab } = scope;
  const pos = fact.call.pos;
  const port = run.chain && run.chain.has(fact) ? null : portCallOf(scope, fact);
  const callback = Boolean(arg) && arg.kind === 'function';
  if (port) {
    if (index >= 0 && !callback && port.direction === 'write') emit(run, [...ops, ...sinkOps(scope, fact)], { kind: portKind(port), pos, port: port.port, ...sqlMark(port), certain: port.certain, ...shownFields(scope, container.start, container.end) });
    return;
  }
  const op = callOp(fact.call, vocab, env.context.ops);
  if (env.context.resolves(fact, fn) && !(env.context.byName(fact, fn) && responds(scope, fact))) {
    const flags = fact.call.literals.filter((literal) => FLAG_LITERALS.has(literal.kind));
    if (!callback) emit(run, [...ops, ...(op ? [op] : []), ...sinkOps(scope, fact)], { kind: 'call', pos, callee: fact.call.name, argIndex: index, ...(arg && arg.keyword ? { keyword: arg.keyword } : {}), site: placeKey(fact.call), ...(flags.length ? { literals: flags } : {}), certain: true });
    return;
  }
  if (index >= 0 && !callback) {
    const holder = holderOf(scope, fact);
    if (holder) return emit(run, ops, { kind: 'held', pos, holder, certain: true });
    if (responds(scope, fact)) return emitResponse(scope, run, ops, pos, container.start, container.end);
    if (buildsError(fact.call)) return emit(run, ops, { kind: 'error', pos, certain: true });
    if (op && op.op === 'LOG') return emit(run, ops, { kind: 'log', pos, certain: true });
  }
  if (op && op.op === 'LOG') return undefined;
  const by = fact.args.find((item) => item.ref && env.functionNames.has(simpleName(item.ref)));
  const done = op && (run.fallible || op.op !== 'SWALLOW') ? [{ ...op, ...(by ? { by: by.ref } : {}) }] : [];
  const mapped = fact.call.construct && fieldRead && index >= 0 && env.context.declarations.has(simpleName(fact.call.name)) ? [{ op: 'MAP', confidence: 'certain', pos }] : [];
  const next = [...ops, ...done, ...mapped];
  if (index === -1) {
    const continues = vocab.continuations.has(fact.call.name) && ((run.chain && run.chain.has(fact)) || scope.receiverOf.get(placeKey(fact.call)) === run.end);
    for (const lambda of fact.args.filter((item) => item.kind === 'function' && item.span)) {
      const param = firstParam(scope, lambda.span);
      if (param && continues) run.bound = new Set([...(run.bound || []), param.id]);
      if (param) followDef(scope, run, param, next);
    }
  }
  followResult(scope, run, fact, next);
}

/**
 * The cardinality and identity keys a declared type gives a value: many for a collection, one for a declared record,
 * and type:Name for a record the codebase declares.
 * @param {string|null} type
 * @param {object} scope
 * @returns {{cardinality: 'one'|'many'|null, identity: string[]}}
 */
function typed(type, scope) {
  const read = typeName(type, scope.vocab);
  const declared = Boolean(read && read.name && scope.env.context.declarations.has(read.name));
  return { cardinality: read && read.many ? 'many' : declared ? 'one' : null, identity: declared ? [`type:${read.name}`] : [] };
}

/**
 * How an entry function's parameter carries request data: the request parts read from it as fields or zero-argument
 * calls, like req.body, req.query or await request.json(); or the whole parameter, as the body when it is typed as a
 * declared record, as a route value when it is a plain value the route names, as a query value when it is any other
 * plain value, or of unknown part when it has no type and is used for more than calls on it; or null when it carries
 * none, like the response object of a handler or an injected pool. A recognizer that is on can tell the part from the
 * framework's binding names first, like [FromQuery] or Query<T>, or say the parameter carries none, like
 * [FromServices].
 * @param {object} scope
 * @param {object} def
 * @param {{name: string, type: string|null, attrs: string[], default: string|null}} param
 * @returns {{parts: {use: object, fact?: object, part: string}[]}|{part: string|null}|null}
 */
function requestData(scope, def, param) {
  const told = scope.env.context.recognized.requestPart(param, scope.fn);
  if (told === false) return null;
  if (told) return { part: told };
  const uses = scope.usesOf.get(def.id) || [];
  const parts = uses.map((use) => {
    if (use.what === 'read-field' && requestPart(use.field)) return { use, part: requestPart(use.field) };
    const fact = use.call && use.call.argIndex === -1 && requestPart(use.call.name) ? scope.calls.get(placeKey(use.call)) : null;
    return fact && !fact.args.length ? { use, fact, part: requestPart(use.call.name) } : null;
  }).filter(Boolean);
  if (parts.length) return { parts };
  const read = typeName(param.type, scope.vocab);
  if (!read) return uses.some((use) => use.what !== 'invoke' && !(use.call && use.call.argIndex === -1)) ? { part: null } : null;
  if (!read.name) return { part: scope.entry.names.includes(param.name) ? 'route' : 'query' };
  return isRecord(read.name, scope.env.context) ? { part: 'body' } : null;
}

/**
 * The validation the framework does to the body an entry's parameter is bound from before the entry runs, against
 * the rules the parameter's declared record sets, as a recognizer that is on tells, like a pydantic model in FastAPI
 * or data annotations in an [ApiController]: VALIDATE, certain, done by that record; or nothing.
 * @param {object} scope
 * @param {{name: string, type: string|null}} param
 * @param {object} def the parameter's definition
 * @returns {import('./taxonomy').Op[]}
 */
function declaredChecks(scope, param, def) {
  const name = declaredRecord(param.type, scope);
  const declared = name ? scope.env.context.declarations.get(name) : null;
  if (!declared || !scope.env.context.recognized.declaredValidation(param, scope.fn, declared[0])) return [];
  return [{ op: 'VALIDATE', confidence: 'certain', by: name, pos: def.pos }];
}

/**
 * The record the codebase declares that a written type holds: the type itself, or else the first type argument that
 * holds one, through any wrapper, like NewOrder in ValidatedJson<NewOrder> or Valid<Json<NewOrder>>.
 * @param {string|null} text
 * @param {object} scope
 * @returns {string|null}
 */
function declaredRecord(text, scope) {
  for (let type = text ? readType(text) : null; type; type = type.args.length ? readType(type.args[0]) : null) {
    const name = type.name.split(/::|\./).pop();
    if (scope.env.context.declarations.has(name)) return name;
  }
  return null;
}

/**
 * The field a name a destructuring pattern binds is read from: the key it is renamed from, like orders in
 * { orders: list }, or the name itself.
 * @param {string} pattern the pattern as written
 * @param {string} name
 * @returns {string}
 */
function boundField(pattern, name) {
  const renamed = [...pattern.matchAll(/([\w$]+)\s*:\s*([\w$]+)/g)].find((match) => match[2] === name);
  return renamed ? renamed[1] : name;
}

/**
 * The parameters of a function as sources: request data for an entry function, as requestData tells, and, for any
 * other function, each parameter that can hold data, as param, so its summary can be linked to its callers. A
 * parameter typed as something that is neither a record nor a plain value, like a pool, a client or a logger, holds
 * none. A destructured parameter of a function that is no entry, like { orders } in a component, gives one source per
 * name it binds, with the field the name is bound from. Each read of a request part is its own source and starts with
 * what the earlier reads of the same part did to it, so a guard on req.body.email counts for the reads of req.body
 * after it. A whole body parameter starts with the validation the framework does to it, as declaredChecks tells.
 * @param {object} scope
 * @returns {object[]}
 */
function paramSources(scope) {
  const { fn, env } = scope;
  return fn.params.flatMap((param, index) => {
    const def = scope.ownParams.get(param.name);
    const read = typeName(param.type, scope.vocab);
    const holds = !read || !read.name || isRecord(read.name, env.context);
    if (!def && !scope.entry && holds) return scope.picked.filter((item) => param.name.split(/[^\w$]+/).includes(item.name)).map((item) => ({ source: { kind: 'param', param: index, field: boundField(param.name, item.name), pos: item.pos, certain: true }, cardinality: null, identity: [], start: { def: item } }));
    if (!def) return [];
    const { cardinality, identity } = typed(param.type, scope);
    if (!scope.entry) return holds ? [{ source: { kind: 'param', param: index, pos: def.pos, certain: true }, cardinality, identity, start: { def } }] : [];
    const data = requestData(scope, def, param);
    if (!data) {
      scope.handles.add(param.name);
      return [];
    }
    if (!data.parts) return [{ source: { kind: data.part ? `external.${data.part}` : 'external', part: data.part, param: index, pos: def.pos, certain: true }, cardinality, identity, start: { def, ops: data.part === 'body' ? declaredChecks(scope, param, def) : [] } }];
    return data.parts.map((item) => {
      if (item.fact) scope.partReads.add(item.fact);
      const ops = data.parts.filter((other) => other.part === item.part).flatMap((other) => usedOps(scope, other.use)).filter((op) => op.pos < item.use.pos);
      return { source: { kind: `external.${item.part}`, part: item.part, param: index, pos: item.use.pos, certain: true }, cardinality: null, identity: [], start: item.fact ? { result: item.fact, ops } : { use: item.use, ops } };
    });
  });
}

/**
 * Whether a position is in the function itself rather than in a function written inside it.
 * @param {object} scope
 * @param {number} pos
 * @returns {boolean}
 */
function ownPlace(scope, pos) {
  return !scope.nested.some((span) => inside(pos, span));
}

/**
 * The port reads and calls to code of the codebase the function makes itself, as sources: the result of a port call
 * that reads, followed from the first call of its chain so the chain's own calls, like Where or OrderBy, count; and
 * the result of a call to code of the codebase, marked awaited when it is awaited there. Either one made inside a try
 * starts with the error policy the try's handler shows, so a caller that catches what a shared reader throws handles
 * the error for every flow through it. A read whose SQL returns one
 * page of rows, like one with LIMIT, is
 * paginated where it starts. A call that opens a transaction gives a handle rather than data, and
 * a request part read through a call, like await request.json(), is request data rather than a port read.
 * @param {object} scope
 * @returns {object[]}
 */
function callSources(scope) {
  const { fn, env } = scope;
  const found = [];
  for (const fact of fn.calls) {
    if (env.owners.get(`${fn.file}#${placeKey(fact.call)}`) !== fn) continue;
    const port = env.ports.get(`${fn.file}#${placeKey(fact.call)}`);
    const chain = port ? chainTo(scope, fact) : [];
    const handled = fn.facts.tries.filter((item) => inside(fact.call.pos, item)).sort((a, b) => b.start - a.start)[0];
    if (port && port.direction === 'read' && !chain.some((item) => scope.partReads.has(item) || TRANSACTION_CALL.test(item.call.name))) {
      const first = callOp(chain[0].call, scope.vocab, scope.env.context.ops);
      const ops = [...(handled && tryOp(handled) ? [tryOp(handled)] : []), ...(first && first.op !== 'LOG' ? [first] : []), ...(port.paged ? [{ op: 'PAGINATE', confidence: 'certain', pos: chain[0].call.pos }] : [])];
      const identity = [...port.tables.map((table) => `store:${table}`), ...port.entities.map((name) => `type:${name}`), ...(port.endpoint ? [`endpoint:${port.endpoint}`] : [])];
      found.push({ source: { kind: portKind(port), port: port.port, pos: chain[0].call.pos, ...sqlMark(port), ...awaitMark(port), certain: port.certain }, cardinality: port.cardinality, identity, start: { result: chain[0], chain: new Set(chain), ops, end: fact } });
    } else if (!port && env.context.resolves(fact, fn)) {
      found.push({ source: { kind: 'callee', callee: fact.call.name, site: placeKey(fact.call), pos: fact.call.pos, ...awaitedResult(scope, fact), certain: true }, cardinality: null, identity: [], start: { result: fact, end: fact, ops: handled && tryOp(handled) ? [tryOp(handled)] : [] } });
    }
  }
  return found;
}

/**
 * The kind of source a read of names the function does not bind gives: the process environment or the command line,
 * like process.env.PORT, os.getenv("X") or sys.argv; or, in an entry function, a part of the request read from a
 * module-level request object, as a recognizer that is on tells, like request.get_json() in Flask.
 * @param {object} scope
 * @param {string[]} names the read as plain names
 * @returns {string|null}
 */
function readOf(scope, names) {
  const kind = readKind(names);
  if (kind || !scope.entry) return kind;
  const part = scope.env.context.recognized.requestRead(names, scope.fn);
  return part ? `external.${part}` : null;
}

/**
 * The reads of the process environment, the command line and module-level request objects the function makes itself,
 * as sources, as readOf tells.
 * @param {object} scope
 * @returns {object[]}
 */
function readSources(scope) {
  const { fn } = scope;
  const found = [];
  const taken = new Set();
  for (const use of scope.uses) {
    if (use.def || !ownPlace(scope, use.pos)) continue;
    const fact = use.call && use.call.argIndex === -1 ? scope.calls.get(placeKey(use.call)) : null;
    const kind = fact ? readOf(scope, fact.call.path) : readOf(scope, [use.name, use.field].filter(Boolean));
    if (!kind) continue;
    if (fact) taken.add(fact);
    found.push({ source: { kind, pos: use.pos, certain: true }, cardinality: null, identity: [], start: fact ? { result: fact } : { use } });
  }
  for (const fact of fn.calls) {
    const kind = !taken.has(fact) && ownPlace(scope, fact.call.pos) && !fact.call.receiver ? readKind(fact.call.path) : null;
    if (kind) found.push({ source: { kind, pos: fact.call.pos, certain: true }, cardinality: null, identity: [], start: { result: fact } });
  }
  return found;
}

/**
 * Whether a field of the function's class holds data: it is not what a call is made on, like this.http or _db, and
 * its declared type, if any, is a record, a plain value or a collection of them.
 * @param {object} scope
 * @param {string} written the read as written, like this.orders, self.pending or _orders
 * @returns {boolean}
 */
function heldData(scope, written) {
  const { fn, env } = scope;
  if (fn.calls.some((fact) => fact.call.receiver && (fact.call.receiver === written || fact.call.receiver.startsWith(`${written}.`) || fact.call.receiver.startsWith(`${written}?.`)))) return false;
  const name = written.split('.').pop();
  const field = ownerDeclarations(fn, env.context).flatMap((declaration) => declaration.fields).find((item) => item.name === name);
  const read = field ? typeName(field.type, scope.vocab) : null;
  return !read || !read.name || isRecord(read.name, env.context);
}

/**
 * The held values the function reads itself, as sources: a field of its class read through this or self, or by its
 * bare name where the language reads fields that way, outside a constructor; and a value obtained from a call that
 * goes neither to the codebase nor to a port and is handed a function, like the result of useSelector(...), or that
 * comes with a setter the function calls, like orders from `const [orders, setOrders] = useState([])`, named as
 * externalHolder tells.
 * @param {object} scope
 * @returns {object[]}
 */
function heldSources(scope) {
  const { fn, env } = scope;
  if (CONSTRUCTORS.has(simpleName(fn.name))) return [];
  const found = [];
  const held = (holder, pos, start) => found.push({ source: { kind: 'held', holder, pos, certain: true }, cardinality: null, identity: [], start });
  for (const site of fn.facts.sites) {
    if (site.kind === 'member' && ownPlace(scope, site.start) && heldData(scope, site.target)) held(`instance ${site.target}`, site.start, { range: [site.start, site.end] });
  }
  if (scope.vocab.bareFields) {
    const fields = new Set(ownerDeclarations(fn, env.context).flatMap((declaration) => declaration.fields.map((field) => field.name)));
    for (const use of scope.uses) if (!use.def && fields.has(use.name) && !scope.binders.has(use.name) && ownPlace(scope, use.pos) && heldData(scope, use.name)) held(`instance ${use.name}`, use.pos, { use });
  }
  const invoked = new Set(scope.uses.filter((use) => use.what === 'invoke').map((use) => use.name));
  for (const def of scope.defs) {
    const origin = def.span && ownPlace(scope, def.pos) ? fn.calls.find((fact) => fact.top[0] === def.span[0] && fact.top[1] === def.span[1]) : null;
    if (!origin || origin.call.construct || origin.call.receiver !== null || env.context.resolves(origin, fn) || env.ports.has(`${fn.file}#${placeKey(chainEnd(scope, origin).call)}`)) continue;
    const selects = origin.args.some((arg) => arg.kind === 'function');
    const paired = def.what.startsWith('unpack:') && scope.defs.some((other) => other !== def && other.span && other.span[0] === def.span[0] && invoked.has(other.name));
    if (selects || paired) held(externalHolder(scope, origin, fn, null), def.pos, { def });
  }
  return found;
}

/**
 * The guard with a parameter test that an operation is done under, outside the guard's own test, if any.
 * @param {object} fn
 * @param {number} pos
 * @returns {object|undefined}
 */
function conditionOf(fn, pos) {
  return fn.facts.guards.filter((item) => item.conditionalOnParam !== null && pos >= item.pos && pos < item.end && !(item.test && inside(pos, item.test))).pop();
}

/**
 * The operations of a flow as reported: repeats in a row collapsed, each marked with the parameter whose test it is
 * done under, if any, and whether it is done when that parameter is truthy or falsy, when the test tells.
 * @param {object} fn
 * @param {import('./taxonomy').Op[]} ops
 * @returns {{op: string, confidence: string, by?: string, conditionalOnParam?: number, conditionTruthy?: boolean}[]}
 */
function reported(fn, ops) {
  const out = [];
  for (const item of ops) {
    if (out.length && out[out.length - 1].op === item.op) continue;
    const shown = { op: item.op, confidence: item.confidence };
    if (item.by) shown.by = item.by;
    const guard = conditionOf(fn, item.pos);
    if (guard) shown.conditionalOnParam = guard.conditionalOnParam;
    if (guard && typeof guard.paramTruthy === 'boolean') shown.conditionTruthy = guard.paramTruthy;
    out.push(shown);
  }
  return out;
}

/**
 * Starts the walk of one source.
 * @param {object} scope
 * @param {object} run
 * @param {object} start
 */
function walk(scope, run, start) {
  if (start.def) followDef(scope, run, start.def, start.ops || []);
  else if (start.use) followUse(scope, run, start.use, start.ops || []);
  else if (start.result) followResult(scope, run, start.result, start.ops || []);
  else if (start.range) followRange(scope, run, start.range[0], start.range[1]);
}

/**
 * The local flows of one function: every source it has, followed to every sink it reaches inside the function, one
 * flow per source and sink place. Of several ways from one source to one sink, the one with the most operations is
 * kept, since a way with fewer usually only reads the value in a test, like response.status in
 * `return response.status === 204 ? null : response.json()`, and leaves out what the value itself goes through.
 * @param {object} fn
 * @param {object} env
 * @returns {LocalFlow[]}
 */
function localFlows(fn, env) {
  const scope = functionScope(fn, env);
  const lineAt = env.files.get(fn.file).lineAt;
  const sources = [...paramSources(scope), ...callSources(scope), ...readSources(scope), ...heldSources(scope)];
  const kept = new Map();
  for (const { source, cardinality, identity, start } of sources) {
    const run = { flows: [], seen: new Set(), chain: start.chain || null, end: start.end || null, bound: null, fallible: Boolean(source.port || source.callee) };
    walk(scope, run, start);
    for (const { ops, sink } of run.flows) {
      const { pos: sourcePos, ...sourceRest } = source;
      const { pos: sinkPos, ...sinkRest } = sink;
      const unwrapped = ops.some((item) => item.op === UNWRAP);
      const flow = { key: fn.key, function: fn.name, file: fn.file, source: { ...sourceRest, line: lineAt(sourcePos) }, ops: reported(fn, ops.filter((item) => item.op !== UNWRAP)), sink: { ...sinkRest, line: lineAt(sinkPos) }, cardinality, identity, ...(unwrapped ? { unwrapped: true } : {}) };
      const place = `${source.kind}@${sourcePos}>${sink.kind}@${sinkPos}`;
      if (!kept.has(place) || kept.get(place).ops.length < flow.ops.length) kept.set(place, flow);
    }
  }
  return [...kept.values()];
}

/**
 * The names of a list, once each, in first-seen order.
 * @param {string[]} list
 * @returns {string[]}
 */
function unique(list) {
  return [...new Set(list)];
}

/**
 * The role a function plays for the data that passes through it: access when it calls a port itself or data of it
 * reaches a port, hold when it keeps data, present when it puts data into markup, guard when it validates a parameter,
 * shape when it reshapes a parameter into what it returns, pass when it only hands its parameters on or back
 * unchanged, or null.
 * @param {LocalFlow[]} flows
 * @param {boolean} access whether the function calls a port itself
 * @returns {string|null}
 */
function roleOf(flows, access) {
  const sinks = new Set(flows.map((flow) => flow.sink.kind));
  const fromParams = flows.filter((flow) => flow.source.param !== undefined);
  if (access || flows.some((flow) => flow.sink.port || flow.source.port)) return 'access';
  if (sinks.has('held')) return 'hold';
  if (sinks.has('ui')) return 'present';
  if (fromParams.some((flow) => flow.ops.some((item) => VALIDATE_FAMILY.has(item.op)))) return 'guard';
  if (fromParams.some((flow) => flow.sink.kind === 'return' && flow.ops.some((item) => item.op === 'MAP'))) return 'shape';
  if (fromParams.length && flows.every((flow) => ['call', 'return'].includes(flow.sink.kind) && !flow.ops.length)) return 'pass';
  return null;
}

/**
 * The summary of a function for its callers: for each parameter, whether it takes any number of arguments, the
 * operations done to data derived from it, the sinks it reaches, the calls it is handed to and whether it is returned, with the operations done only under a test
 * of a parameter; where each returned value comes from, with its operations and identity; and the function's role.
 * @param {object} fn
 * @param {LocalFlow[]} flows
 * @param {boolean} access whether the function calls a port itself
 * @returns {{params: object[], returns: object[], role: string|null}}
 */
function summaryOf(fn, flows, access) {
  const params = fn.params.map((param, index) => {
    const own = flows.filter((flow) => flow.source.param === index);
    const ops = own.flatMap((flow) => flow.ops);
    return {
      name: param.name,
      variadic: Boolean(param.variadic),
      ops: unique(ops.map((item) => item.op)),
      sinks: unique(own.map((flow) => flow.sink.kind)),
      calls: unique(own.filter((flow) => flow.sink.kind === 'call').map((flow) => `${flow.sink.callee}#${flow.sink.argIndex}`)).map((text) => ({ callee: text.split('#')[0], argIndex: Number(text.split('#')[1]) })),
      returned: own.some((flow) => flow.sink.kind === 'return' || flow.sink.kind === 'response'),
      conditional: unique(ops.filter((item) => item.conditionalOnParam !== undefined).map((item) => `${item.op}#${item.conditionalOnParam}`)).map((text) => ({ op: text.split('#')[0], param: Number(text.split('#')[1]) })),
    };
  });
  const returns = flows.filter((flow) => flow.sink.kind === 'return' || flow.sink.kind === 'response').map((flow) => ({
    from: flow.source.param !== undefined ? `param:${flow.source.param}` : flow.source.callee ? `callee:${flow.source.callee}` : flow.source.kind,
    ops: flow.ops.map((item) => item.op),
    identity: flow.identity,
  }));
  return { params, returns, role: roleOf(flows, access) };
}

/**
 * What tells a function from the others across two versions of the code, with no position or count in it, so adding
 * a function above it does not change it: an entry function by its file and route, any other by its file and
 * qualified name, followed by its parameter types when the file has more functions of that name and the function's
 * parameters have written types, like C# overloads. Same-named functions with no written types, like two effect
 * callbacks of one component, share an id.
 * @param {{file: string, name: string, params: {type: string|null}[]}} fn
 * @param {{verb: string|null, path: string}|undefined} entry
 * @param {boolean} repeated whether the file has more functions of this name
 * @returns {string}
 */
function stableId(fn, entry, repeated) {
  if (entry) return `${fn.file}::${entry.verb || 'ANY'} ${entry.path}`;
  const typed = repeated && fn.params.some((param) => param.type);
  return `${fn.file}::${fn.name}${typed ? `(${fn.params.map((param) => param.type || '').join(', ')})` : ''}`;
}

/**
 * What is written around a function that can say who may call it, as text: its decorators or attributes, those of its
 * class, the other plain names the call that registers it as an entry is given, and the types and defaults of its
 * parameters.
 * @param {object} fn
 * @param {{marks?: string[]}|undefined} entry
 * @param {import('./ports').PortContext} context
 * @returns {string[]}
 */
function marksOf(fn, entry, context) {
  const owner = ownerDeclarations(fn, context).slice(0, 1).flatMap((declaration) => declaration.marks);
  const params = fn.params.flatMap((param) => [param.type, param.default]).filter(Boolean);
  return [...fn.attachments, ...owner, ...((entry && entry.marks) || []), ...params];
}

/**
 * The flows of a codebase: its ports and port calls, its entry functions, for each function the flows inside it and
 * its summary, where a flow ends at a call to code of the codebase and another starts at its result, and the flows
 * traced across functions and files from where data enters to where it leaves, with how many of the calls that carry
 * data are linked. A function is ignored when an ignore comment leaves it out of the consistency check, or leaves out
 * the call that registers it as an entry; ignoredData holds the identity key of each record type an ignore comment
 * leaves out, with that comment's reason. Ignored code is still read, so data is followed through it. A function's id
 * tells it from the others across two versions of the code, where its key holds a count of same-named functions; its
 * marks are what marksOf reads around it, and its label what a recognizer that is on calls it, like hook or component.
 * dataRecords are the data records the codebase declares, outside ignored code, with their field names, and those the
 * recognizers find, like the initial state of a Redux slice, each with its role. recognizers holds the names of the
 * recognizers that are on, the more names they give the ideas of field-vocabulary by record role, and the steps they
 * find the startup code does for every request. crossStack holds the traced flows that make an HTTP request joined
 * with those of the entry function of the codebase that serves it, as joinStacks tells; a joined request flow that
 * names no endpoint itself carries the endpoint key of the route it joins.
 * @param {object[]} parts the consistency input of every file, as fingerprint returns it in flow
 * @param {FlowOptions} [options] what the configuration says about ports, boundaries, operations and recognizers
 * @returns {{functions: {key: string, id: string, name: string, file: string, line: number, ignored: boolean,
 *   ignoreReason: string|null, entry: {verb: string|null, path: string}|null, marks: string[], label?: string,
 *   flows: LocalFlow[], summary: object}[], traced: import('./trace').TracedFlow[],
 *   crossStack: import('./join').CrossFlow[],
 *   resolution: import('./trace').Resolution, ports: Map<string, object>, portCalls: object[],
 *   ignoredData: Map<string, string|null>, dataRecords: {name: string, file: string, line: number, fields: string[],
 *   role?: string}[], recognizers: {names: string[], ideas: Object<string, Object<string, string[]>>,
 *   assumed: Object<string, string[]>}}}
 */
function buildFlows(parts, options = {}) {
  const live = parts.filter((part) => part.lineAt);
  const functions = live.flatMap((part) => part.functions);
  const context = flowContext(live, options);
  const { ports, calls } = findPorts(functions, context);
  const entries = entryRoutes(live, context, (options.boundaries || {}).entry || []);
  const env = {
    context,
    entries,
    files: new Map(live.map((part) => [part.file, part])),
    ports: new Map(calls.map((call) => [`${call.file}#${call.pos}:${call.end}`, call])),
    owners: innermostOwners(functions),
    functionNames: new Set(functions.map((fn) => simpleName(fn.name))),
  };
  const accessing = new Set(calls.map((call) => call.key));
  const raw = new Map(functions.map((fn) => [fn.key, fn]));
  const named = new Map();
  for (const fn of functions) named.set(`${fn.file}\n${fn.name}`, (named.get(`${fn.file}\n${fn.name}`) || 0) + 1);
  const records = functions.map((fn) => {
    const flows = localFlows(fn, env);
    const entry = entries.get(fn.key);
    const left = fn.ignored ? { reason: fn.ignoreReason } : entry && entry.ignored;
    const label = context.recognized.label(fn);
    return { key: fn.key, id: stableId(fn, entry, named.get(`${fn.file}\n${fn.name}`) > 1), name: fn.name, file: fn.file, line: fn.startLine, ignored: Boolean(left), ignoreReason: left ? left.reason : null, entry: entry ? { verb: entry.verb, path: entry.path } : null, marks: marksOf(fn, entry, context), ...(label ? { label } : {}), flows, summary: summaryOf(fn, flows, accessing.has(fn.key)) };
  });
  const declared = live.flatMap((part) => part.declarations);
  const ignoredData = new Map(declared.filter((declaration) => declaration.ignored).map((declaration) => [`type:${declaration.name}`, declaration.ignoreReason]));
  const dataRecords = [...declared.filter((declaration) => !declaration.ignored && isRecord(declaration.name, context)).map((declaration) => ({ name: declaration.name, file: declaration.file, line: declaration.line, fields: declaration.fields.map((field) => field.name) })), ...context.recognized.records];
  const linkOf = (record, end) => {
    if (end.site) return context.links.at(record.file, end.site);
    return end.tag ? context.links.path(end.tag.split('.'), raw.get(record.key), record.file) : null;
  };
  const followed = traceFlows(records, linkOf);
  const { crossStack, traced } = joinStacks({ records, traced: followed.flows, portCalls: calls, parts: live, context, raw });
  const { resolution } = followed;
  const { names, ideas, assumed } = context.recognized;
  return { functions: records, traced, crossStack, resolution, ports, portCalls: calls, ignoredData, dataRecords, recognizers: { names, ideas, assumed } };
}

module.exports = { buildFlows };
