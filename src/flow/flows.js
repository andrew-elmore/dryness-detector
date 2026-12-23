const { languageOf } = require('../extract');
const { TRANSACTION_CALL } = require('../core');
const { findPorts, awaitedInside, dataHolder, bindersOf, isRecord, ownerDeclarations, innermostOwners, placeKey } = require('./ports');
const { routeOf, registrations, attachmentCalls, endpointPath } = require('./boundaries');
const { routeMounts } = require('./mounts');
const { typeName, readType, simpleName, callChecksCaller } = require('./identity');
const { callOp, globMatch, isErrorOp, buildsError, guardOp, siteOps, tryOp, portKind, readKind, requestPart } = require('./taxonomy');
const { buildLinks, madeType } = require('./link');
const { traceFlows, paramIndex } = require('./trace');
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
const READS = 'READS';
const NESTED = 'NESTED';
const INTO = 'INTO';
const MADE = new Set(['object', 'array', 'literal', 'template', 'function', 'none', 'value', 'call', 'new', 'build array']);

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
 * @property {{op: string, confidence: string, by?: string, edge?: 'source'|'sink', conditionalOnParam?: number,
 *   conditionTruthy?: boolean}[]} ops in the order they are done, repeats collapsed; edge tells whether an error
 *   operation is done to the call the source is the result of or to the call the sink is; conditionTruthy tells
 *   whether an op done under a test of a parameter is done when that parameter is truthy or when it is falsy
 * @property {{kind: string, line: number, port?: string, sql?: boolean, callee?: string, argIndex?: number,
 *   keyword?: string, site?: string, literals?: object[], tag?: string, prop?: string|null, holder?: string,
 *   fields?: string[], fieldsOf?: string, identity?: string[], certain: boolean}} sink keyword is the name an argument is
 *   passed by; identity holds the strong identity keys a port call that writes names; fieldsOf is the declared record
 *   the fields come from, when no literal shows them; site is where the call a
 *   call sink hands the value to is, as pos:end; literals are the true, false and null literal arguments of that call;
 *   fields are the field names of the value a response, a returned value or a port write is handed, when the code
 *   shows them
 * @property {'one'|'many'|null} cardinality how many records the source holds
 * @property {string[]} identity the strong identity keys the source names, like store:orders or type:Order
 * @property {boolean} [unwrapped] whether the value goes on as a field read from the result of the call the source is,
 *   like res.data from `const res = await http.get(url)`
 * @property {boolean} [reads] whether the function reads a field or calls a method of the value itself on the way
 * @property {boolean} [nested] whether the value is put into a field of another value on the way, so what goes on
 *   from there holds it rather than is it
 * @property {boolean} [into] whether that other value is a record the code got from outside its own making (a port
 *   read, a parameter, or what a function of the codebase gives back that came from one of those), whose own shape is
 *   what leaves, rather than a value made fresh around it (a literal, a constructor call, a factory), like a response
 *   envelope, in which the value still owes its projection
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
 * the namespaces plain using directives bring in by file, each file's language, the file of the codebase a module a file
 * imports names, as the file's language reads it, the links of calls between functions, whether a call goes to code of the codebase,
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
  const files = new Set(parts.map((part) => part.file));
  const resolved = new Map();
  const resolveModule = (file, spec) => {
    const key = `${file}|${spec}`;
    if (!resolved.has(key)) resolved.set(key, languageOf(file).resolveModule(file, spec, files));
    return resolved.get(key);
  };
  const recognized = recognize({ parts, bindings, declarations, moduleOf, resolveModule }, options.recognizers);
  const context = { vocabOf: (file) => languageOf(file).vocab, moduleOf, resolveModule, declarations, bindings, usings, ports: options.ports || [], boundaries: options.boundaries || {}, ops: options.ops || {}, recognized };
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
 * that registers it, and one a registration elsewhere names, like get(list_orders) in .route("/orders", ...), or in a
 * call a recognizer says binds a route with no literal, like MapGet(GetTodos) in an ASP.NET minimal API; not one a
 * recognizer says only mocks an HTTP API for tests, like http.get(path, handler) from MSW. A function whose attribute
 * a recognizer reads as its route, like #[utoipa::path(get, path = "/api/v1/crates")], is an entry with that route. A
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
      const mocked = fn.facts.registration && context.recognized.mocksRoute(fn.facts.registration, part.file);
      const marked = mocked ? null : context.recognized.markedRoute(fn);
      const found = mocked ? null : marked ? { verb: marked.verb, path: endpointPath(marked.path) } : routeOf(fn, part.declarations, context.recognized.routeText);
      const route = found ? { ...found, path: mounts.ofFunction(fn, found.path) } : configuredEntry(fn, configured);
      const written = [...fn.attachments.flatMap((text) => attachmentCalls(text).map((call) => call.literal)), ...(fn.facts.registration ? fn.facts.registration.literals.map((literal) => literal.value) : []), ...(marked ? [marked.path] : [])];
      if (route) entries.set(fn.key, { ...route, names: placeholderNames(written), marks: registrationMarks(fn, part) });
    }
  }
  for (const part of parts) {
    const bound = (fact) => context.recognized.boundRoute(fact, part.file);
    const found = [
      ...registrations(part.calls, () => false, bound).map((item) => ({ item, calls: part.calls, at: null })),
      ...part.functions.flatMap((fn) => registrations(fn.calls, dataHolder(fn, bindersOf(fn, part.functions), context), bound).map((item) => ({ item, calls: fn.calls, at: fn }))),
    ];
    for (const { item, calls, at } of found) {
      const host = calls.find((fact) => fact.call.pos === item.at.pos && fact.call.end === item.at.end);
      if (host && context.recognized.mocksRoute(host.call, part.file)) continue;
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
 * comprehension or ? around the value, and MAP when a field read from it is put into a literal object, or a NESTED
 * entry, as stepWrite tells, when the value itself is. Of two sites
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
  return sites.flatMap((site) => (site.kind === 'object' ? [{ op: fieldRead ? 'MAP' : NESTED, confidence: 'certain', pos: site.start }] : siteOps(site)));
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
 * transaction it runs in, the handler of a try around it, ?, an assertion or a dropped result around it or around a
 * call of its chain, like the ? in fetch_optional(db).await?.ok_or(e)?, and the error
 * calls chained after the call the data goes into, like .catch(...) or .map_err(...); or, with none of these, for a
 * port call in a language whose failures are values a call gives back, PROPAGATE when the function returns what the
 * call gives back as it is, as returnedWhole tells; a call to code of the codebase shows what it does with failures in
 * its own steps. Error operations are marked as done at the sink, so a comparison of one port can tell them from those
 * done to what a source call gives back.
 * @param {object} scope
 * @param {import('../core').CallFact} fact the call the data goes into
 * @param {boolean} [port] whether the call is a port call
 * @returns {import('./taxonomy').Op[]}
 */
function sinkOps(scope, fact, port = false) {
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
  const around = (site) => site.start <= fact.call.pos && fact.call.end <= site.end && (end.call.end <= site.end || site.end <= end.top[1]);
  facts.sites.filter(around).sort((a, b) => (a.end - a.start) - (b.end - b.start)).forEach((site) => ops.push(...siteOps(site).filter((op) => isErrorOp(op.op))));
  if (port && scope.vocab.errorValues && returnedWhole(scope, end) && !ops.some((op) => isErrorOp(op.op))) ops.push({ op: 'PROPAGATE', confidence: 'certain', pos: end.call.pos });
  return ops.map((op) => (isErrorOp(op.op) ? { ...op, edge: 'sink' } : op));
}

/**
 * The error handling of the call that completes a port write: the first later call of the same function on the same
 * port, run on the way on from the write, whose chain is handed nothing but a value that only cancels the work, like
 * session.commit(), flush() or SaveChangesAsync(cancellationToken), sends what the write staged, so a failure of the
 * write shows there, and what is done around it is done to the written data; a later one, like a second commit or a
 * close(), sends what was staged after the first. A call handed anything else, like merge(other), a logger, a
 * connection or a SQL text, does work of its own. A call is not on the way on when the write sits in a branch that
 * leaves the function or loop and the call does not. An argument only cancels when it is a parameter of a type the
 * language has for that (vocab cancelTypes). Each error operation once, marked as done at the sink, as sinkOps reads it.
 * @param {object} scope
 * @param {import('../core').CallFact} fact the port call the data goes into
 * @param {object} port that call's port
 * @returns {import('./taxonomy').Op[]}
 */
function commitOps(scope, fact, port) {
  const cancels = (arg) => {
    const param = arg.ref && scope.fn.params.find((item) => item.name === arg.ref);
    const read = param ? typeName(param.type, scope.vocab) : null;
    return Boolean(read && read.name) && scope.vocab.cancelTypes.has(read.name);
  };
  const leaves = scope.fn.facts.guards.filter((guard) => guard.exits && inside(fact.call.pos, [guard.pos, guard.end]) && !(guard.test && inside(fact.call.pos, guard.test)));
  const sends = (later) => {
    if (later.call.pos <= fact.call.end || chainEnd(scope, later) !== later) return false;
    if (!chainTo(scope, later).every((item) => item.args.every(cancels)) || leaves.some((guard) => !inside(later.call.pos, [guard.pos, guard.end]))) return false;
    const done = portCallOf(scope, later);
    return Boolean(done) && done.port === port.port && done.direction !== 'read';
  };
  const first = scope.fn.calls.filter(sends).sort((a, b) => a.call.pos - b.call.pos)[0];
  if (!first) return [];
  const ops = [];
  for (const op of sinkOps(scope, first, true)) if (isErrorOp(op.op) && !ops.some((item) => item.op === op.op)) ops.push(op);
  return ops;
}

/**
 * Whether the function returns what a call gives back as it is, awaited or not, like
 * `return repo.save(order)` or a Rust tail `diesel::delete(q).execute(conn).await`, so the call's failure goes to the
 * caller with it: the returned value is where the call's result is, its awaits and parentheses included.
 * @param {object} scope
 * @param {import('../core').CallFact} end the last call of the chain
 * @returns {boolean}
 */
function returnedWhole(scope, end) {
  return scope.fn.facts.returns.some((item) => item.pos === end.top[0] && item.end === end.top[1]);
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
 * The strong identity keys a port call names: its SQL tables, its records and its endpoint.
 * @param {import('./ports').PortCall} port
 * @returns {string[]}
 */
function portIdentity(port) {
  return [...port.tables.map((table) => `store:${table}`), ...port.entities.map((name) => `type:${name}`), ...(port.endpoint ? [`endpoint:${port.endpoint}`] : [])];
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
 * or on a call chained after it, or inside an awaited call that only waits for or combines work, as awaitedInside
 * tells: awaited true, or nothing.
 * @param {object} scope
 * @param {import('../core').CallFact} fact
 * @returns {{awaited?: true}}
 */
function awaitedResult(scope, fact) {
  const end = chainEnd(scope, fact);
  for (let step = fact; ; step = scope.calls.get(placeKey(step.into))) {
    if (step.call.awaited) return { awaited: true };
    if (step === end) break;
  }
  return awaitedInside(fact, scope.fn, scope.vocab) ? { awaited: true } : {};
}

/**
 * The field names a value written somewhere shows, and whether a literal shows them: those of the literal object,
 * dictionary, initializer or struct expression it is, or of the one the local variable it is set from holds, or else
 * of the record the codebase declares for its type or the variable's, without the fields a recognizer that is on says
 * are never sent when it is serialized, like [JsonIgnore] ones; null when it shows none. hides is set when such fields
 * were left out.
 * @param {object} scope
 * @param {{shape?: import('../core').LiteralShape, type?: string, ref?: string, pos: number}} value
 * @returns {{fields: string[], literal: boolean, of?: string, hides?: true}|null} of is the declared record the fields
 *   come from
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
  return { fields: declared[0].fields.map((field) => field.name).filter((name) => !hidden.includes(name)), literal: false, of: read.name, ...(hidden.length ? { hides: true } : {}) };
}

/**
 * The fields of the value a sink is handed, read from the outermost value written from start to end that shows them:
 * the returned value itself, or an argument written there, like the anonymous object in Ok(new { o.Id, o.Total });
 * literal is set when a literal object shows them rather than a declared type, and hides when the declared type keeps
 * fields out of what is sent.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @returns {{fields?: string[], literal?: true, fieldsOf?: string, hides?: true}}
 */
function sinkFields(scope, start, end) {
  const { fn } = scope;
  const returned = fn.facts.returns.filter((item) => item.pos === start && item.end === end).map((item) => ({ ...item, size: item.end - item.pos }));
  const args = fn.calls.flatMap((fact) => fact.args).filter((arg) => arg.span && start <= arg.span[0] && arg.span[1] <= end).map((arg) => ({ ...arg, pos: arg.span[0], size: arg.span[1] - arg.span[0] }));
  const found = [...returned, ...args].sort((a, b) => b.size - a.size).map((value) => valueFields(scope, value)).find(Boolean);
  return found ? { fields: [...new Set(found.fields)], ...(found.literal ? { literal: true } : {}), ...(found.of ? { fieldsOf: found.of } : {}), ...(found.hides ? { hides: true } : {}) } : {};
}

/**
 * The fields of the value a sink other than a response is handed, as sinkFields tells, without saying whether its
 * declared type keeps fields out of what is sent.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @returns {{fields?: string[], literal?: true, fieldsOf?: string}}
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
 * The operations the uses of a variable do to it without moving it on: a guard whose test reads it, a call that
 * validates, authorizes, checks or logs it, a read that goes on only when it holds a value, like team?.name, which
 * guards that read alone, and a call that hands it to the parameter a function of the codebase of that name asserts
 * holds a value, like target in TypeScript's `authorize(user, action, target): asserts target`, as a heuristic, since
 * the call is known by its name. A guard that checks the variable for presence or null in one of its single
 * tests is a null guard for it, even when its other tests check more, like `user and user.verify_password(p)`. A guard
 * whose branch goes on, like `if plugin:` with the code that uses plugin inside it, or a choice like
 * `service.name if service else None`, does its operation only for the uses written inside it, from where it starts
 * (from) to where it ends (until). A guard is in force from where it starts, so a choice whose tested value is read in
 * the branch written before its test, like `order.total if order else 0`, guards that read.
 * @param {object} scope
 * @param {object} use
 * @returns {(import('./taxonomy').Op & {from?: number, until?: number})[]}
 */
function usedOps(scope, use) {
  const ops = [];
  for (const guard of scope.fn.facts.guards) {
    if (!guard.test || !inside(use.pos, guard.test)) continue;
    const told = guard.kind === 'value' && (guard.nulls || []).includes(use.name) ? { ...guard, kind: 'null' } : guard;
    const op = guardOp(told);
    const held = op ? null : guardOp({ ...told, exits: 'return' });
    if (op) ops.push({ ...op, pos: guard.pos, from: guard.pos });
    else if (held) ops.push({ ...held, pos: guard.pos, from: guard.pos, until: guard.end });
  }
  const op = use.call && use.call.argIndex >= 0 ? callOp(use.call, scope.vocab, scope.env.context.ops) : null;
  if (op && USE_OPS.has(op.op)) ops.push({ ...op, pos: use.pos });
  if (use.nullSafe) ops.push({ op: 'NULL_GUARD', confidence: 'certain', pos: use.pos, from: use.pos, until: use.pos + 1 });
  const asserts = use.call && use.call.argIndex >= 0 ? scope.env.asserting.get(simpleName(use.call.name)) || [] : [];
  if (asserts.length && asserts.every((index) => index === use.call.argIndex)) ops.push({ op: 'NULL_GUARD', confidence: 'heuristic', by: use.call.name, pos: use.pos });
  return ops;
}

/**
 * The null guards a variable passes through a field it was written into: a guard after the write that checks that
 * field for presence or null, like `if instance.incident:` after `instance.incident = incident`, checks the variable's
 * value too.
 * @param {object} scope
 * @param {object[]} uses the uses of the variable
 * @returns {(import('./taxonomy').Op & {from?: number, until?: number})[]}
 */
function keptGuards(scope, uses) {
  const whole = uses.filter((use) => !use.call && use.what !== 'read-field' && use.what !== 'index-into');
  const writes = scope.fn.facts.sites.filter((site) => site.kind === 'write' && whole.some((use) => site.start <= use.pos && use.pos < site.end));
  const ops = [];
  for (const site of writes) {
    for (const guard of scope.fn.facts.guards.filter((item) => item.pos >= site.end && item.test && (item.nulls || []).includes(site.target))) {
      const op = guardOp({ ...guard, kind: 'null' });
      if (op) ops.push({ ...op, pos: guard.pos, from: guard.pos });
      else ops.push({ op: 'NULL_GUARD', confidence: 'certain', pos: guard.pos, from: guard.pos, until: guard.end });
    }
  }
  return ops;
}

/**
 * Follows a variable's value to every place its uses take it, with the operations of its earlier uses, and of the
 * guards on a field it was written into, as keptGuards tells, in front. When
 * the variable holds the value itself, rather than a value it was put into on this way or before, a use that reads a
 * field or calls a method of it with no null guard before it, or a binding of its fields, marks every way it goes with
 * a READS entry that localFlows takes out of the operations: the value is used unchecked, not only kept or handed on.
 * A field read from what an HTTP call or a SQL text query gives back, like res.data or result.rows, unwraps the
 * response or result set the record comes in (envelope) and reads no record.
 * @param {object} scope
 * @param {object} run
 * @param {object} def
 * @param {import('./taxonomy').Op[]} ops
 * @param {number} [after] only uses after this position, for a variable whose field was just written
 * @param {boolean} [picked] whether the variable was bound from a field of the value, by destructuring or unpacking
 * @param {boolean} [whole] whether the variable holds the value itself
 */
function followDef(scope, run, def, ops, after = -1, picked = false, whole = true) {
  const key = `d${def.id}:${after}:${picked}:${whole}`;
  if (run.seen.has(key)) return;
  run.seen.add(key);
  const uses = (scope.usesOf.get(def.id) || []).filter((use) => use.pos > after);
  const earlier = [...uses.flatMap((use) => usedOps(scope, use)), ...keptGuards(scope, uses)];
  const before = (use) => earlier.filter((op) => (op.from === undefined ? op.pos < use.pos : op.from <= use.pos && !(op.until <= use.pos))).map(({ from, until, ...op }) => op);
  const unwraps = (use) => Boolean(run.envelope && run.bound && run.bound.has(def.id) && use.what === 'read-field');
  const derefs = (use) => (use.what === 'read-field' || use.what === 'index-into' || (use.call && use.call.argIndex === -1)) && !unwraps(use) && !before(use).some((op) => op.op === 'NULL_GUARD');
  const reads = whole && !ops.some((op) => op.op === NESTED) && (picked || uses.some(derefs)) ? [{ op: READS, pos: def.pos }] : [];
  for (const use of uses) followUse(scope, run, use, [...ops, ...reads, ...before(use), ...testedWhole(scope, use)], picked);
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
 * names are the ones a field read unwraps it from. A field read from that result, or a method called on it other than
 * one that continues it, like then, marks the way with a READS entry, as followDef tells, unless the field read unwraps
 * the response or result set of an HTTP call or a SQL text query. A result made from a field of the value, like
 * parsedUrl in `new URL(body.url)`, holds that part of the value, as a field read does.
 * @param {object} scope
 * @param {object} run
 * @param {import('../core').CallFact} fact
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} [part] whether the value went into the call as a field read from it
 */
function followResult(scope, run, fact, ops, part = false) {
  const key = `c${placeKey(fact.call)}`;
  if (run.seen.has(key)) return;
  run.seen.add(key);
  const next = fact.into ? scope.calls.get(placeKey(fact.into)) : null;
  const container = next ? callContainer(next, fact.into.argIndex) : containerAt(scope, fact.top[0], fact.top[1], fact);
  if (!container) return;
  const own = fact === run.end;
  if (own && container.type === 'def') run.bound = new Set(boundTogether(scope, container.def).map((def) => def.id));
  const read = own && scope.fn.facts.sites.some((site) => site.kind === 'field' && site.start <= fact.call.pos && fact.call.end <= site.end && site.start >= container.start && site.end <= container.end);
  const called = own && next && fact.into.argIndex === -1 && !(run.chain && run.chain.has(next)) && !scope.vocab.continuations.has(next.call.name);
  const passed = passOps(scope, fact.call.pos, fact.call.end, container, part).map((op) => (onOwnChain(scope, run, fact) && isErrorOp(op.op) ? { ...op, edge: 'source' } : op));
  step(scope, run, container, [...ops, ...(read ? [{ op: UNWRAP, pos: fact.call.pos }] : []), ...(((read && !run.envelope) || called) && !ops.some((op) => op.op === NESTED) ? [{ op: READS, pos: fact.call.pos }] : []), ...passed, ...testedResult(scope, fact, container)], part, part);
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
 * name bound by destructuring or unpacking holds a field of the value, and so does a name bound to a value made from a
 * field of it.
 * @param {object} scope
 * @param {object} run
 * @param {object} container
 * @param {import('./taxonomy').Op[]} ops
 * @param {boolean} fieldRead
 * @param {boolean} [part] whether the value is a result made from a field of the value, as followResult tells
 */
function step(scope, run, container, ops, fieldRead, part = false) {
  const pos = container.start;
  if (container.type === 'call') stepCall(scope, run, container, ops, fieldRead);
  else if (container.type === 'def') {
    for (const def of boundTogether(scope, container.def)) {
      if (writesField(scope, def)) emit(run, ops, { kind: 'held', pos: def.pos, holder: `instance ${def.name}`, certain: true });
      else followDef(scope, run, def, ops, -1, def.what.startsWith('unpack:') || Boolean(def.unpacked) || part);
    }
  } else if (container.type === 'write') stepWrite(scope, run, container, ops, fieldRead);
  else if (container.type === 'return' && scope.entry) emitResponse(scope, run, ops, pos, container.start, container.end);
  else if (container.type === 'return') emit(run, ops, { kind: 'return', pos, certain: true, ...shownFields(scope, container.start, container.end) });
  else if (container.type === 'ui') emit(run, ops, { kind: 'ui', pos, certain: true, ...(container.site.tag ? { tag: container.site.tag, prop: container.site.prop } : {}) });
  else if (container.type === 'throw') emit(run, ops, { kind: 'error', pos, certain: true });
}

/**
 * Whether a variable holds a record the code got from outside its own making, by where its value comes from: a
 * parameter or the object the function runs on, like out in `const out = this`, as given tells; a parameter of a
 * function written in place, as runsOnHolds tells; or a value that holds one, as valueHolds tells. A value the
 * function or a function it calls makes fresh holds none, like out in `const out = {}`, `const out = new Envelope()`
 * or `const out = envelope()`. Asked for data, it answers whether the variable holds a got record that is data, as
 * given tells for a parameter, rather than any value the code got, like a service or a request object handed in.
 * @param {object} scope
 * @param {object} def
 * @param {Set<string>} [seen] the definitions and call sites already followed, with the question asked of each
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} [given] whether a parameter, or for null the
 *   object the function runs on, holds a record the code got, or, asked for data, one that is data, read where use
 *   reads it: for the function the walk is in, always, and for data as dataParam tells; for a function a call is
 *   followed into, whether the call hands it one, as handedHolds tells
 * @param {boolean} [data] whether the record must be data
 * @param {object|null} [use] the use of the variable the question is about, if any
 * @returns {boolean}
 */
function holdsRecord(scope, def, seen = new Set(), given = (item, data, use) => !data || dataParam(scope, item, use), data = false, use = null) {
  if (def.what === 'param') return def.scope ? runsOnHolds(scope, def, seen, given, data) : given(def, data, use);
  if (def.self) return given(null, data, null);
  const key = `${scope.fn.key}#${def.id}${data ? '+data' : ''}`;
  if (!def.span || seen.has(key)) return false;
  seen.add(key);
  return valueHolds(scope, def.what, def.span, seen, given, data);
}

/**
 * Whether a parameter of the function the walk is in, or for null the object it runs on, holds data, as read where use
 * reads it, so that what a method out of view gives back from it is made from it: for an entry function, request data,
 * as requestData tells, the whole parameter or the request part the use reads, like req.body in req.body.ids but not
 * req.app; for any other function, a parameter whose written type is a record the codebase declares, or one with no
 * type that is used for more than calls on it; and the object the function runs on when its class is such a record. A
 * service, a client, a mapper, a builder or a plain value handed in holds none, nor a parameter used only for calls on
 * it, like mapper in mapper.envelope(). A name bound from a part of a parameter, like a destructured one, holds data.
 * @param {object} scope the walk of the function
 * @param {object|null} def the parameter's definition, or null for the object the function runs on
 * @param {object|null} use
 * @returns {boolean}
 */
function dataParam(scope, def, use) {
  const { fn, env } = scope;
  const receiver = fn.facts.receiver ? scope.ownParams.get(fn.facts.receiver.name) : null;
  if (!def || def === receiver) return ownerDeclarations(fn, env.context).some((declaration) => isRecord(declaration.name, env.context));
  const param = fn.params.find((item) => item.name === def.name);
  if (!param) return true;
  if (scope.entry) {
    const data = requestData(scope, def, param);
    return Boolean(data) && (!data.parts || data.parts.some((item) => item.use === use));
  }
  if (param.type) return recordTyped(scope, param);
  return (scope.usesOf.get(def.id) || []).some((item) => item.what !== 'invoke' && !(item.call && item.call.argIndex === -1));
}

/**
 * Whether a parameter's written type is a record the codebase declares, or a collection of one, rather than a plain
 * value or a type with behavior, like a service or a client.
 * @param {object} scope
 * @param {{type: string|null}} param
 * @returns {boolean}
 */
function recordTyped(scope, param) {
  const read = typeName(param.type, scope.vocab);
  return Boolean(read && read.name) && isRecord(read.name, scope.env.context);
}

/**
 * Whether the value written at span, of the kind what, is a record the code got from outside its own making: the
 * result of a port call; what a call gives back, as callHolds tells; or a value made from a variable that holds one,
 * like a field of it, an element of it in a loop or a choice between such values. A call written inside the value
 * stands for the part of it the call is, so accounts.map(...)[0] holds what that map call gives back, as callHolds
 * tells, rather than what accounts holds, and the variables read inside the call count only through it. Every value made fresh holds none: a
 * literal object, array or other value made there, and a constructor call, whatever the class. The object the function
 * runs on, named by a keyword like this, holds one as given tells for it, like a parameter. A name the function does
 * not bind, like DEFAULT for a value a module sets at its top level, holds none: what a module sets there it makes
 * itself, since no port call is read at the top level of a file.
 * @param {object} scope
 * @param {string} what the kind of value, as a definition's what tells
 * @param {[number, number]} span
 * @param {Set<string>} seen the definitions and call sites already followed
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord
 * @param {boolean} data whether the record must be data
 * @returns {boolean}
 */
function valueHolds(scope, what, span, seen, given, data) {
  const origin = scope.fn.calls.find((fact) => fact.top[0] === span[0] && fact.top[1] === span[1]);
  if (origin) return callHolds(scope, origin, seen, given, data);
  const kind = what.replace(/^await:/, '').split(':')[0];
  if (kind === 'self') return given(null, data, null);
  if (MADE.has(kind)) return false;
  const within = scope.fn.calls.filter((fact) => fact.top[0] >= span[0] && fact.top[1] <= span[1]);
  const calls = within.filter((fact) => !within.some((other) => other.top[0] <= fact.top[0] && fact.top[1] <= other.top[1] && other.top[1] - other.top[0] > fact.top[1] - fact.top[0]));
  if (calls.some((fact) => callHolds(scope, fact, seen, given, data))) return true;
  return scope.uses.some((use) => use.def && inside(use.pos, span) && !calls.some((fact) => inside(use.pos, fact.top)) && holdsRecord(scope, use.def, seen, given, data, use));
}

/**
 * Whether what a call gives back is a record the code got from outside its own making: a port call's result, which is
 * data; or what a function of the codebase the call is linked to gives back when its own returned values are such a
 * record, followed into that function with its parameters holding what the call hands them, as handedHolds tells. A
 * constructor call, whatever the class, makes a fresh value. What a call whose function cannot be told gives back is
 * not known: it may be made from the value it is made on, like accounts in `await res.json()`, article.copy() or
 * rows.filter(...)[0], or be another value, like what a method of a service, a builder or a request object gives
 * back, or a value it is handed, like the seed of reduce or the records the function handed to map builds. So it holds
 * a record only when the value it is made on holds data, as receiverHolds tells when asked for data, and it is handed
 * no record made fresh that it may give back instead, as handsMade tells; made on nothing written, on a module or on
 * the function's own object, like Object.assign({}, base) or this.render(), it makes a fresh value.
 * @param {object} scope
 * @param {import('../core').CallFact} origin
 * @param {Set<string>} seen the definitions and call sites already followed
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord
 * @param {boolean} data whether the record must be data
 * @returns {boolean}
 */
function callHolds(scope, origin, seen, given, data) {
  const { env, fn } = scope;
  if (portCallOf(scope, origin)) return true;
  if (origin.call.construct) return false;
  const link = env.context.links.at(fn.file, placeKey(origin.call));
  if (!link || link.kind === 'unresolved') return origin.call.receiver !== null && receiverHolds(scope, origin, seen, given, false, true) && !handsMade(scope, origin, true);
  return link.targets.some((target) => {
    const key = `${fn.key}@${placeKey(origin.call)}>${target.key}${data ? '+data' : ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const inner = functionScope(target, env);
    const handed = (def, asked) => handedHolds(scope, inner, origin, def, seen, given, asked);
    return target.facts.returns.some((item) => typeof item.end === 'number' && valueHolds(inner, item.what || 'value', [item.pos, item.end], seen, handed, data));
  });
}

/**
 * Whether a call whose function cannot be told is handed a record made fresh, as madeRecord tells, that it may give
 * back or hand the function it is given in place of an element of the value it is made on: an argument, like the seed
 * {} of reduce or new TeamDto() of Aggregate, or, with callbacks, a record a function it is handed gives back, like
 * ({ id }) in map((i) => ({ id: i })).
 * @param {object} scope
 * @param {import('../core').CallFact} origin
 * @param {boolean} callbacks whether what the functions it is handed give back counts
 * @returns {boolean}
 */
function handsMade(scope, origin, callbacks) {
  const { fn, env } = scope;
  return origin.args.some((arg) => {
    if (!arg.span) return false;
    if (arg.kind !== 'function') return madeRecord(scope, arg.kind, arg.span);
    const inner = callbacks && env.files.get(fn.file).functions.filter((other) => other !== fn && other.start >= arg.span[0] && other.start < arg.span[1]).sort((a, b) => a.start - b.start)[0];
    return Boolean(inner) && inner.facts.returns.some((item) => typeof item.end === 'number' && madeRecord(scope, item.what || 'value', [item.pos, item.end]));
  });
}

/**
 * Whether the value written at span, of the kind what, is a record made fresh where it is written: a literal object
 * or array, a constructor call, like new TeamDto() or Out::default(), or a variable set to one.
 * @param {object} scope
 * @param {string} what the kind of value, as a definition's what tells
 * @param {[number, number]} span
 * @returns {boolean}
 */
function madeRecord(scope, what, span) {
  const origin = scope.fn.calls.find((fact) => fact.top[0] === span[0] && fact.top[1] === span[1]);
  if (origin) return Boolean(origin.call.construct);
  const kind = what.replace(/^(await|try):/, '').split(':')[0];
  if (kind === 'object' || kind === 'array' || kind === 'new') return true;
  const use = kind === 'copy' ? scope.uses.find((item) => item.def && inside(item.pos, span)) : null;
  return Boolean(use && use.def.span) && madeRecord(scope, use.def.what, use.def.span);
}

/**
 * Whether a parameter of a function a call is followed into holds a record the code got, from what the call hands
 * it: the argument at its place or passed by its name, as argHolds tells in the calling function; for the object the
 * function runs on, like self, the value the call is made on, as receiverHolds tells. A parameter the function binds
 * from a part of one of its own, like a destructured one, counts as got. Asked for data, a parameter whose written
 * type is a record, as recordTyped tells, holds data when the call hands it any got record.
 * @param {object} scope the calling function's walk
 * @param {object} inner the walk of the function the call is followed into
 * @param {import('../core').CallFact} origin the call
 * @param {object|null} def the parameter's definition in the inner function, or null for the object it runs on when
 *   the language names it with a keyword, like this
 * @param {Set<string>} seen
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord, for the calling
 *   function
 * @param {boolean} data whether the record must be data
 * @returns {boolean}
 */
function handedHolds(scope, inner, origin, def, seen, given, data) {
  if (def && inner.ownParams.get(def.name) !== def) return true;
  const index = def ? inner.fn.params.findIndex((param) => param.name === def.name) : -1;
  if (index < 0) return receiverHolds(scope, origin, seen, given, true, data);
  const arg = origin.args.find((item) => item.span && (item.keyword ? item.keyword === def.name : item.index === index));
  return Boolean(arg) && argHolds(scope, arg, seen, given, data && !recordTyped(inner, inner.fn.params[index]));
}

/**
 * Whether an argument a call hands holds a record the code got, as valueHolds tells, or, when it is written as a field
 * of the object the function runs on named by a keyword the function binds no variable for, like this.documents or
 * self.bin in Rust, what that object holds, as given tells for it.
 * @param {object} scope the calling function's walk
 * @param {import('../core').ArgumentFact} arg
 * @param {Set<string>} seen
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord
 * @param {boolean} data whether the record must be data
 * @returns {boolean}
 */
function argHolds(scope, arg, seen, given, data) {
  if (valueHolds(scope, arg.kind, arg.span, seen, given, data)) return true;
  const head = ((arg.ref || '').match(/^[A-Za-z_$][\w$]*/) || [])[0];
  return RECEIVERS.has(head) && !scope.ownParams.has(head) && given(null, data, null);
}

/**
 * Whether the value a call is made on holds a record the code got: what another call gives back, as callHolds tells,
 * like Envelope() in Envelope().me(); a variable the value starts with, as holdsRecord tells, read where the call
 * reads it, like rows in rows[0].me() or req in req.body.ids.map(...); the calling function's own object, for super()
 * or this, and for a call with no object written only in a language whose methods call the methods of their class by
 * bare names, like Load() in C#, since elsewhere such a call runs on no object of the caller's; a value written in
 * place, like [Envelope()][0], which is fresh; or a name the function does not bind, like DEFAULT in DEFAULT.me(),
 * which holds none, as valueHolds tells when it is read on its own.
 * @param {object} scope the calling function's walk
 * @param {import('../core').CallFact} origin the call
 * @param {Set<string>} seen
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord
 * @param {boolean} [selfHolds] whether the calling function's own object counts; false for a call whose function
 *   cannot be told, since what a method out of view gives back from that object is not the object
 * @param {boolean} [data] whether the record must be data
 * @returns {boolean}
 */
function receiverHolds(scope, origin, seen, given, selfHolds = true, data = false) {
  const own = scope.fn.facts.receiver ? scope.ownParams.get(scope.fn.facts.receiver.name) : null;
  const self = () => selfHolds && (own ? holdsRecord(scope, own, seen, given, data) : given(null, data, null));
  if (origin.call.receiver === 'super()') return self();
  const made = scope.receiverOf.get(placeKey(origin.call));
  if (made) return callHolds(scope, made, seen, given, data);
  if (origin.call.receiver === null && origin.call.path.length < 2) return scope.vocab.bareFields && self();
  const head = origin.call.receiver === null ? origin.call.path[0] : (origin.call.receiver.match(/^[A-Za-z_$][\w$]*/) || [])[0];
  const root = head ? scope.uses.find((use) => use.def && use.name === head && inside(use.pos, [origin.call.pos, origin.call.end])) : null;
  if (root) return root.def === own ? self() : holdsRecord(scope, root.def, seen, given, data, root);
  return RECEIVERS.has(head) && self();
}

/**
 * Whether a parameter of a function written in place holds a record the code got. A function handed to a call made
 * on a value is run on what the call chooses: an element of that value, or another value the call is handed, like the
 * accumulator reduce, fold or Aggregate starts from their seed. So its first parameter, like t in
 * `rows.filter((t) => t.ok)`, holds one when that value holds data, as receiverHolds tells when asked for data, and
 * the call is handed no record made fresh besides the function, as handsMade tells; an element of a literal array, of
 * a list a module sets, or of a service's result holds none, nor acc in `rows.reduce((acc, r) => acc, {})`. A
 * parameter of a function bound to a name, like targets in `let fill = |targets| ...; fill(&mut self.bin)`, holds one
 * when every call of that name in the function hands it one at its place, as argHolds tells; any other parameter, like
 * a second parameter of a function handed to a call or a parameter of one handed to a call made on no value, holds
 * none, since the value it runs on is not written there.
 * @param {object} scope
 * @param {object} def the parameter, with the span of the function it belongs to as its scope
 * @param {Set<string>} seen
 * @param {(def: object|null, data: boolean, use: object|null) => boolean} given as for holdsRecord
 * @param {boolean} data whether the record must be data
 * @returns {boolean}
 */
function runsOnHolds(scope, def, seen, given, data) {
  const { start, end } = def.scope;
  const bound = scope.defs.find((item) => item.what === 'function' && item.span && item.span[0] === start && item.span[1] === end);
  if (bound) {
    const index = scope.defs.filter((item) => item.what === 'param' && item.scope && item.scope.start === start && item.scope.end === end).indexOf(def);
    const calls = scope.fn.calls.filter((item) => item.call.receiver === null && item.call.path.length === 1 && item.call.name === bound.name && !inside(item.call.pos, [start, end]));
    return calls.length > 0 && calls.every((item) => item.args.some((arg) => arg.index === index && arg.span && argHolds(scope, arg, seen, given, data)));
  }
  const fact = scope.fn.calls.find((item) => item.args.some((arg) => arg.kind === 'function' && arg.span && arg.span[0] === start && arg.span[1] === end));
  if (!fact || firstParam(scope, [start, end]) !== def) return false;
  if (fact.call.receiver === null && !scope.receiverOf.has(placeKey(fact.call))) return false;
  return receiverHolds(scope, fact, seen, given, true, true) && !handsMade(scope, fact, false);
}

/**
 * Takes a value written into a field on: into the response of an entry when a recognizer that is on says the field
 * sends it, like ctx.body in Koa, into the holder of the function's class when the field is read through this
 * or self outside a constructor, into a module-level value, or into the local variable or parameter whose field it is,
 * marked with a NESTED entry that localFlows takes out of the operations, since from there on the way holds a value it
 * was put into, and with an INTO entry when that variable holds a record the code got from outside its own making, as
 * holdsRecord tells.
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
  if (scope.entry && scope.env.context.recognized.respondsWrite(target, fn)) return emitResponse(scope, run, ops, container.start, container.start, container.end);
  const local = scope.defs.filter((def) => def.name === root && def.pos < container.start).pop();
  if (local) followDef(scope, run, local, [...mapped, { op: NESTED, pos: container.start }, ...(holdsRecord(scope, local) ? [{ op: INTO, pos: container.start }] : [])], container.end, false, false);
  else if (scope.binders.has(root)) return;
  else if (scope.env.context.bindings.get(fn.file).has(root)) emit(run, ops, { kind: 'held', pos: container.start, holder: `module ${root}`, certain: true });
}

/**
 * Whether a call is one of the chain of the call whose result the walk's source is, that call itself or one chained
 * after it, like unwrap() in fetch_one(&pool).await.unwrap(), so what it does to errors is done to the errors of the
 * source's own call.
 * @param {object} scope
 * @param {object} run
 * @param {import('../core').CallFact} fact
 * @returns {boolean}
 */
function onOwnChain(scope, run, fact) {
  if (run.chain && run.chain.has(fact)) return true;
  for (let inner = fact; inner; inner = scope.receiverOf.get(placeKey(inner.call))) if (inner === run.end) return true;
  return false;
}

/**
 * Takes a value handed to a call on. A port call that writes is a sink, and one that reads only takes the value as a
 * key; a call to code of the codebase is a sink to be linked later, unless it was linked only by its name and sends
 * the response of an entry function; a call of a holder's setter keeps the value; a
 * call on the response object of an entry sends it; a log call logs it; Err(...) makes it an error. Any other call does
 * what its name says to the value, if anything, and its result takes the value on, unless the value is the first
 * argument of a method that only looks for it, like the pattern in text.replace(pattern, url); a function written in place as an
 * argument of a call made on the value is given it as its first parameter, like order in orders.map((order) => ...).
 * A field read handed to the constructor of a declared record, named by the type a constructor call makes, like
 * TeamView for TeamView::new(row), or by the type called, is mapped into it; the value itself handed to one is
 * mapped when the class's constructor only reads fields of it, as projects tells, and else nested in the fresh record,
 * which, being made here, is no record the code got (no INTO entry). A default given for a missing value,
 * like unwrap_or(20), swallows an error only for a value that can fail, one a port or a call gave back, and an
 * unwrap of a value a null guard already checked, like task.unwrap() after `if task.is_none() { return }`, cannot
 * crash. The calls of a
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
    if (index >= 0 && !callback && port.direction === 'write') emit(run, [...ops, ...sinkOps(scope, fact, true), ...commitOps(scope, fact, port)], { kind: portKind(port), pos, port: port.port, ...sqlMark(port), certain: port.certain, identity: portIdentity(port), ...shownFields(scope, container.start, container.end) });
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
  if (index === 0 && fact.call.receiver !== null && vocab.searchMethods.has(fact.call.name)) return undefined;
  const by = fact.args.find((item) => item.ref && env.functionNames.has(simpleName(item.ref)));
  const own = Boolean(op && isErrorOp(op.op) && onOwnChain(scope, run, fact));
  const guarded = Boolean(op) && op.op === 'CRASH' && ops.some((item) => item.op === 'NULL_GUARD');
  const done = op && !guarded && (run.fallible || op.op !== 'SWALLOW') ? [{ ...op, ...(by ? { by: by.ref } : {}), ...(own ? { edge: 'source' } : {}) }] : [];
  const built = index >= 0 && env.context.declarations.has(fact.call.construct ? madeType(fact.call) : simpleName(fact.call.name));
  const mapped = built && (fieldRead ? fact.call.construct : projects(scope, fact, arg)) ? [{ op: 'MAP', confidence: 'certain', pos }] : [];
  const kept = built && !fieldRead && !mapped.length ? [{ op: NESTED, pos }] : [];
  const next = [...ops, ...done, ...mapped, ...kept];
  let replaced = false;
  if (index === -1) {
    const continues = vocab.continuations.has(fact.call.name) && ((run.chain && run.chain.has(fact)) || scope.receiverOf.get(placeKey(fact.call)) === run.end);
    for (const lambda of fact.args.filter((item) => item.kind === 'function' && item.span)) {
      const param = firstParam(scope, lambda.span);
      if (param && continues) run.bound = new Set([...(run.bound || []), param.id]);
      if (param) followDef(scope, run, param, next);
      replaced = replaced || (vocab.continuations.has(fact.call.name) && lambda.index === 0 && !returnsGiven(scope, lambda.span, param));
    }
  }
  if (!replaced) followResult(scope, run, fact, next, fieldRead && !callback);
}

/**
 * Whether the constructor a call to a declared record runs projects the value handed whole as an argument: the class
 * declares a constructor in the codebase, and each one it declares only reads fields of the parameter the argument
 * goes to, like `this.id = row.id`, rather than keeping it whole, handing it on or leaving it out. A class with no
 * constructor of its own, like a C# positional record or a Python dataclass, keeps what it is given as its fields.
 * @param {object} scope
 * @param {import('../core').CallFact} fact the call
 * @param {import('../core').ArgumentFact|undefined} arg the argument the value is
 * @returns {boolean}
 */
function projects(scope, fact, arg) {
  if (!arg) return false;
  const ctors = scope.env.context.links.constructors(scope.fn.file, fact.call);
  const fieldOf = (event) => event.what === 'read-field' || event.what === 'index-into';
  return ctors.length > 0 && ctors.every((ctor) => {
    const param = arg.keyword ? ctor.params.find((item) => item.name === arg.keyword) : ctor.params[arg.index];
    const used = param ? (ctor.events.get(param.name) || []).filter((event) => event.kind !== 'def') : [];
    return used.some(fieldOf) && used.every(fieldOf);
  });
}

/**
 * Whether a function written in place gives back what it is handed, as itself or as a value made from it, like
 * res.data in `(res) => res.data` or `function (res) { return res.data }`, or as what a call gives back that does an
 * operation to it or is linked to a function of the codebase, like present(res.data), so what a continuation it is
 * handed to, like then, gives back still holds the value. One that gives back something else, like the result of a
 * call that only keeps the value, as in `return store.commit('SET', res.data)`, or nothing, makes the continuation
 * give back that instead.
 * @param {object} scope
 * @param {[number, number]} span where the function is written
 * @param {object|null} param its first parameter, as firstParam finds it
 * @returns {boolean}
 */
function returnsGiven(scope, span, param) {
  if (!param) return false;
  const { fn, env } = scope;
  const inner = env.files.get(fn.file).functions.filter((other) => other !== fn && other.start >= span[0] && other.start < span[1]).sort((a, b) => a.start - b.start)[0];
  if (!inner) return true;
  const made = new Set([param.id]);
  for (const def of scope.defs) if (def.span && inside(def.pos, span) && scope.uses.some((use) => use.def && made.has(use.def.id) && inside(use.pos, def.span))) made.add(def.id);
  const carried = (use, value) => {
    const host = fn.calls.filter((fact) => fact.call.pos >= value.pos && fact.call.end <= value.end && fact.args.some((arg) => arg.span && inside(use.pos, arg.span)))
      .sort((a, b) => (a.call.end - a.call.pos) - (b.call.end - b.call.pos))[0];
    const link = host ? env.context.links.at(fn.file, placeKey(host.call)) : null;
    return !host || (!holderOf(scope, host) && ((Boolean(link) && link.kind !== 'unresolved') || Boolean(callOp(host.call, scope.vocab, env.context.ops))));
  };
  return inner.facts.returns.some((value) => scope.uses.some((use) => use.def && made.has(use.def.id) && use.pos >= value.pos && use.pos < value.end && carried(use, value)));
}

/**
 * The cardinality and identity keys a declared type gives a value: many for a collection, one for a data record the
 * codebase declares, and type:Name for that record; a declared type that is no data record, like a framework context
 * or a service, gives neither.
 * @param {string|null} type
 * @param {object} scope
 * @returns {{cardinality: 'one'|'many'|null, identity: string[]}}
 */
function typed(type, scope) {
  const read = typeName(type, scope.vocab);
  const declared = Boolean(read && read.name && isRecord(read.name, scope.env.context));
  return { cardinality: read && read.many ? 'many' : declared ? 'one' : null, identity: declared ? [`type:${read.name}`] : [] };
}

/**
 * How an entry function's parameter carries request data: the request parts read from it as fields or zero-argument
 * calls, like req.body, req.query or await request.json(); or the whole parameter, as the body when it is typed as a
 * declared record, as a route value when it is a plain value or any other type that is no record the route names, like
 * a PrimaryKey alias, as a query value when it is any other plain value, or of unknown part when it has no type and is
 * used for more than calls on it; or null when it carries
 * none, like the response object of a handler or an injected pool. A recognizer that is on can tell the part from the
 * framework's binding names first, like [FromQuery] or Query<T>, or say the parameter carries none, like
 * [FromServices]; and the part a read of a field and the field read from it gives, like body for ctx.request.body in
 * Koa, with the validation done to it before the entry runs, if any.
 * @param {object} scope
 * @param {object} def
 * @param {{name: string, type: string|null, attrs: string[], default: string|null}} param
 * @returns {{parts: {use: object, fact?: object, part: string, checks?: import('./taxonomy').Op[]}[]}|
 *   {part: string|null}|null}
 */
function requestData(scope, def, param) {
  const { recognized } = scope.env.context;
  const told = recognized.requestPart(param, scope.fn);
  if (told === false) return null;
  if (told) return { part: told };
  const uses = scope.usesOf.get(def.id) || [];
  const parts = uses.map((use) => {
    if (use.what === 'read-field' && requestPart(use.field)) return { use, part: requestPart(use.field) };
    const field = use.what === 'read-field' ? recognized.requestField([use.field, ...(use.subfield ? [use.subfield] : [])], param, scope.fn) : null;
    if (field) return { use, part: field.part, checks: field.by ? [{ op: 'VALIDATE', confidence: 'certain', by: field.by, pos: use.pos }] : [] };
    const fact = use.call && use.call.argIndex === -1 && requestPart(use.call.name) ? scope.calls.get(placeKey(use.call)) : null;
    return fact && !fact.args.length ? { use, fact, part: requestPart(use.call.name) } : null;
  }).filter(Boolean);
  if (parts.length) return { parts };
  const read = typeName(param.type, scope.vocab);
  if (!read) return uses.some((use) => use.what !== 'invoke' && !(use.call && use.call.argIndex === -1)) ? { part: null } : null;
  if (!read.name) return { part: scope.entry.names.includes(param.name) ? 'route' : 'query' };
  if (isRecord(read.name, scope.env.context)) return { part: 'body' };
  return scope.entry.names.includes(param.name) ? { part: 'route' } : null;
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
      const ops = [...(item.checks || []), ...data.parts.filter((other) => other.part === item.part).flatMap((other) => usedOps(scope, other.use)).filter((op) => op.pos < item.use.pos)];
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
 * What a value the function holds is, for telling which record a key made from it finds: for the result of a port
 * call, the identity keys the call names; for the result of a call to code of the codebase, the functions it links to,
 * whose returned records tell it later; for any other held value, like a name a loop or a function written inside
 * binds, nothing known.
 * @param {object} scope
 * @param {import('../core').CallFact|null} origin the call the value is the result of, if any
 * @returns {{identity: string[], targets: string[]}}
 */
function heldPart(scope, origin) {
  const port = origin ? portCallOf(scope, origin) : null;
  if (port) return { identity: portIdentity(port), targets: [] };
  const link = origin ? scope.env.context.links.at(scope.fn.file, placeKey(origin.call)) : null;
  return { identity: [], targets: link && link.kind !== 'unresolved' ? link.targets.map((target) => target.key) : [] };
}

/**
 * Where the value written from start to end comes from, as far as the function shows: the parameters it is read from,
 * directly or through the values it is set from, like body in body.incident_id or in `id = body.id`; the values the
 * function holds that part of it is, or is a field of, like project in project.id where project is the result of a
 * call, as heldPart tells; whether part of it is fixed in the code, like a literal; and the names written in it that the
 * function defines, as parameters or values.
 * @param {object} scope
 * @param {number} start
 * @param {number} end
 * @param {Set<number>} [seen] the definitions already followed
 * @returns {{params: Set<number>, held: {identity: string[], targets: string[]}[], fixed: boolean, names: Set<string>}}
 */
function originOf(scope, start, end, seen = new Set()) {
  const found = { params: new Set(), held: [], fixed: false, names: new Set() };
  for (const use of scope.uses) {
    if (use.pos < start || use.pos >= end || !use.def || !ownPlace(scope, use.def.pos)) continue;
    const { def } = use;
    found.names.add(def.name);
    if (seen.has(def.id)) continue;
    seen.add(def.id);
    const index = def.what === 'param' ? scope.fn.params.findIndex((param) => param.name === def.name || param.name.split(/[^\w$]+/).includes(def.name)) : -1;
    const origin = def.span ? scope.fn.calls.find((fact) => fact.top[0] === def.span[0] && fact.top[1] === def.span[1]) : null;
    if (index >= 0) found.params.add(index);
    else if (def.what === 'param' || !def.span) found.held.push(heldPart(scope, null));
    else if (origin && (scope.env.context.resolves(origin, scope.fn) || portCallOf(scope, origin))) found.held.push(heldPart(scope, origin));
    else {
      const deeper = originOf(scope, def.span[0], def.span[1], seen);
      deeper.params.forEach((item) => found.params.add(item));
      found.held.push(...deeper.held);
      found.fixed = found.fixed || deeper.fixed || (!deeper.params.size && !deeper.names.size);
    }
  }
  return found;
}

/**
 * The calls to code of the codebase whose result a guard around a place tests, so the code at that place runs only when
 * that call found what it looked for: a guard whose branch holds the place, like `if inactivated:` around it, or one
 * that leaves before it, like `if not found: return`, testing the call or a value set from it. Each call is given as
 * the names it is handed whole, like user_email and incident in `inactivate_participant(user_email, incident, db)`.
 * @param {object} scope
 * @param {number} pos
 * @returns {string[][]}
 */
function checksAt(scope, pos) {
  const { fn, env } = scope;
  const checks = [];
  for (const guard of fn.facts.guards) {
    if (!guard.test || inside(pos, guard.test)) continue;
    if (!(guard.exits ? guard.end <= pos : pos >= guard.pos && pos < guard.end)) continue;
    const set = (fact) => scope.uses.some((use) => inside(use.pos, guard.test) && use.def && use.def.span && use.def.span[0] === fact.top[0] && use.def.span[1] === fact.top[1]);
    for (const fact of fn.calls.filter((item) => (inside(item.call.pos, guard.test) || set(item)) && env.context.resolves(item, fn))) checks.push(fact.args.filter((arg) => arg.ref && /^[\w$]+$/.test(arg.ref)).map((arg) => arg.ref));
  }
  return checks;
}

/**
 * What a call hands to each parameter, for telling where the key of a read comes from: each argument with its place or
 * keyword and where its value comes from, as originOf tells, and the earlier calls whose result a guard around the call
 * tests, as checksAt tells.
 * @param {object} scope
 * @param {import('../core').ArgumentFact[]} args
 * @param {number} pos where the call is
 * @returns {{pos: number, args: {index: number, keyword?: string, params: number[], held: object[], fixed: boolean,
 *   names: string[]}[], checks: string[][]}}
 */
function handedAt(scope, args, pos) {
  return {
    pos,
    args: args.filter((arg) => arg.span).map((arg) => {
      const origin = originOf(scope, arg.span[0], arg.span[1]);
      return { index: arg.index, ...(arg.keyword ? { keyword: arg.keyword } : {}), params: [...origin.params], held: origin.held, fixed: origin.fixed || (!origin.params.size && !origin.names.size), names: [...origin.names] };
    }),
    checks: checksAt(scope, pos),
  };
}

/**
 * Where the key a one-record port read is made by comes from: the parameters, held values and fixed parts of what the
 * calls of its chain are handed, as originOf tells, the names of the function written in it, and the earlier calls
 * whose result a guard around the read tests, as checksAt tells.
 * @param {object} scope
 * @param {import('../core').CallFact[]} chain
 * @returns {{params: number[], held: object[], fixed: boolean, names: string[], checks: string[][]}}
 */
function readKey(scope, chain) {
  const key = { params: new Set(), held: [], fixed: false, names: new Set() };
  for (const arg of chain.flatMap((fact) => fact.args).filter((item) => item.span)) {
    const origin = originOf(scope, arg.span[0], arg.span[1]);
    origin.params.forEach((index) => key.params.add(index));
    origin.names.forEach((name) => key.names.add(name));
    key.held.push(...origin.held);
    key.fixed = key.fixed || origin.fixed;
  }
  return { params: [...key.params], held: key.held, fixed: key.fixed, names: [...key.names], checks: checksAt(scope, chain[0].call.pos) };
}

/**
 * The calls of a function that go to code of the codebase, by site, each with what it hands to each parameter, as
 * handedAt tells; the functions of the codebase it hands to a call by name with other arguments, like
 * `add_task(update_flow, incident_id=incident.id)`, which that call runs with those arguments: the ones after the
 * function by place, shifted to start at 0, and every one given by keyword; and the calls whose result it keeps in a
 * name (found), each with where it is, the functions it links to and the names it is handed whole, like
 * `incident = get(db_session=db_session, incident_id=incident_id)`.
 * @param {object} scope
 * @returns {{sites: Map<string, object>, handed: {ref: string, args: object[], checks: string[][]}[],
 *   found: {pos: number, targets: string[], names: string[]}[]}}
 */
function callsHanded(scope) {
  const { fn, env } = scope;
  const sites = new Map();
  const handed = [];
  const found = [];
  for (const fact of fn.calls) {
    if (env.owners.get(`${fn.file}#${placeKey(fact.call)}`) !== fn) continue;
    if (env.context.resolves(fact, fn)) sites.set(placeKey(fact.call), handedAt(scope, fact.args, fact.call.pos));
    const link = scope.bySpan.has(`${fact.top[0]}:${fact.top[1]}`) && env.context.resolves(fact, fn) ? env.context.links.at(fn.file, placeKey(fact.call)) : null;
    if (link && link.kind !== 'unresolved') found.push({ pos: fact.call.pos, targets: link.targets.map((target) => target.key), names: fact.args.filter((arg) => arg.ref && /^[\w$]+$/.test(arg.ref)).map((arg) => arg.ref) });
    const named = fact.args.find((arg) => arg.ref && arg.kind !== 'function' && env.functionNames.has(simpleName(arg.ref)));
    if (!named || env.context.resolves(fact, fn)) continue;
    const rest = fact.args.filter((arg) => arg.keyword || arg.index > named.index).map((arg) => (arg.keyword ? arg : { ...arg, index: arg.index - named.index - 1 }));
    if (rest.length) handed.push({ ref: named.ref, ...handedAt(scope, rest, fact.call.pos) });
  }
  return { sites, handed, found };
}

/**
 * The port reads and calls to code of the codebase the function makes itself, as sources: the result of a port call
 * that reads, followed from the first call of its chain so the chain's own calls, like Where or OrderBy, count; and
 * the result of a call to code of the codebase, marked awaited when it is awaited there. Either one made inside a try
 * starts with the error policy the try's handler shows, so a caller that catches what a shared reader throws handles
 * the error for every flow through it; with no try, in a language whose failures are values, a port read whose result
 * the function returns as it is starts with PROPAGATE. These error operations are marked as done at the source. A read
 * whose SQL returns one
 * page of rows, like one with LIMIT, is
 * paginated where it starts, and one a known data-access library says checks what it gives back, like a Sequelize
 * findByPk given rejectOnEmpty: true, starts with that check. A call that opens a transaction gives a handle rather than data, and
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
    const policy = handled && tryOp(handled) ? [{ ...tryOp(handled), edge: 'source' }] : [];
    const passed = port && !policy.length && scope.vocab.errorValues && returnedWhole(scope, chainEnd(scope, fact)) ? [{ op: 'PROPAGATE', confidence: 'certain', pos: fact.call.pos, edge: 'source' }] : [];
    if (port && port.direction === 'read' && !chain.some((item) => scope.partReads.has(item) || TRANSACTION_CALL.test(item.call.name))) {
      const first = callOp(chain[0].call, scope.vocab, scope.env.context.ops);
      const ops = [...policy, ...(first && first.op !== 'LOG' ? [first] : []), ...(port.paged ? [{ op: 'PAGINATE', confidence: 'certain', pos: chain[0].call.pos }] : []), ...(port.checks || []).map((op) => ({ op, confidence: 'certain', pos: fact.call.pos, by: fact.call.name })), ...passed];
      found.push({ source: { kind: portKind(port), port: port.port, pos: chain[0].call.pos, ...sqlMark(port), ...awaitMark(port), certain: port.certain, ...(port.cardinality === 'one' ? { key: readKey(scope, chain) } : {}) }, cardinality: port.cardinality, identity: portIdentity(port), start: { result: chain[0], chain: new Set(chain), ops, end: fact } });
    } else if (!port && env.context.resolves(fact, fn)) {
      found.push({ source: { kind: 'callee', callee: fact.call.name, site: placeKey(fact.call), pos: fact.call.pos, ...awaitedResult(scope, fact), certain: true }, cardinality: null, identity: [], start: { result: fact, end: fact, ops: [...policy, ...passed] } });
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
 * done under, if any, and whether it is done when that parameter is truthy or falsy, when the test tells, and an error
 * operation with the call it is done to, the source's own call or the sink's, when that is known.
 * @param {object} fn
 * @param {import('./taxonomy').Op[]} ops
 * @returns {{op: string, confidence: string, by?: string, edge?: 'source'|'sink', conditionalOnParam?: number,
 *   conditionTruthy?: boolean}[]}
 */
function reported(fn, ops) {
  const out = [];
  for (const item of ops) {
    if (out.length && out[out.length - 1].op === item.op) continue;
    const shown = { op: item.op, confidence: item.confidence };
    if (item.by) shown.by = item.by;
    if (item.edge) shown.edge = item.edge;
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
 * `return response.status === 204 ? null : response.json()`, and leaves out what the value itself goes through. With
 * them, for an entry, the parameters that carry request data, as requestData tells, the identity keys each parameter's
 * declared type and the declared return type give, as typed tells, and what the function's calls to code of the
 * codebase hand on, as callsHanded tells.
 * @param {object} fn
 * @param {object} env
 * @returns {{flows: LocalFlow[], request: number[], types: string[][], gives: string[], sites: Map<string, object>,
 *   handed: object[], found: object[]}}
 */
function localFlows(fn, env) {
  const scope = functionScope(fn, env);
  const lineAt = env.files.get(fn.file).lineAt;
  const sources = [...paramSources(scope), ...callSources(scope), ...readSources(scope), ...heldSources(scope)];
  const kept = new Map();
  for (const { source, cardinality, identity, start } of sources) {
    const run = { flows: [], seen: new Set(), chain: start.chain || null, end: start.end || null, bound: null, fallible: Boolean(source.port || source.callee), envelope: source.kind === 'net.in' || Boolean(source.sql) };
    walk(scope, run, start);
    for (const { ops, sink } of run.flows) {
      const { pos: sourcePos, ...sourceRest } = source;
      const { pos: sinkPos, ...sinkRest } = sink;
      const marked = (mark) => ops.some((item) => item.op === mark);
      const flow = { key: fn.key, function: fn.name, file: fn.file, source: { ...sourceRest, line: lineAt(sourcePos) }, ops: reported(fn, ops.filter((item) => ![UNWRAP, READS, NESTED, INTO].includes(item.op))), sink: { ...sinkRest, line: lineAt(sinkPos) }, cardinality, identity, ...(marked(UNWRAP) ? { unwrapped: true } : {}), ...(marked(READS) ? { reads: true } : {}), ...(marked(NESTED) ? { nested: true } : {}), ...(marked(INTO) ? { into: true } : {}) };
      const place = `${source.kind}@${sourcePos}>${sink.kind}@${sinkPos}`;
      if (!kept.has(place) || kept.get(place).ops.length < flow.ops.length) kept.set(place, flow);
    }
  }
  const request = scope.entry ? fn.params.map((param, index) => index).filter((index) => !scope.handles.has(fn.params[index].name)) : [];
  return { flows: [...kept.values()], request, types: fn.params.map((param) => typed(param.type, scope).identity), gives: typed(fn.returnType, scope).identity, ...callsHanded(scope) };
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
 * Where a function shows by itself that it runs: on the server when a route string binds it or it reads the command
 * line, in the client when it puts data into markup, is written in a component whose markup is outside its script,
 * like a Vue or Svelte component, or keeps data in a holder obtained from a call that comes with a setter or a
 * selector, like useState; null when it shows neither.
 * @param {{entry: object|null, file: string, flows: LocalFlow[]}} record
 * @param {Set<string>} markup the files of components whose markup is outside their script
 * @returns {'client'|'server'|null}
 */
function ownSide(record, markup) {
  if (record.entry || record.flows.some((flow) => flow.source.kind === 'external.cli')) return 'server';
  if (markup.has(record.file)) return 'client';
  const holds = (end) => end.kind === 'held' && end.holder && !/^(instance|module) /.test(end.holder);
  return record.flows.some((flow) => flow.sink.kind === 'ui' || holds(flow.source) || holds(flow.sink)) ? 'client' : null;
}

/**
 * The functions each function calls: through linked calls it makes itself, components it puts into markup, and the
 * functions written inside it.
 * @param {object[]} functions the functions of the codebase as the adapters give them
 * @param {object[]} records the functions of buildFlows, in the same order
 * @param {{links: object, owners: Map<string, object>}} env
 * @param {(record: object, end: object) => object|null} linkOf
 * @returns {Map<string, Set<string>>} by function key
 */
function calleesOf(functions, records, env, linkOf) {
  const callees = new Map(records.map((record) => [record.key, new Set()]));
  const add = (from, to) => to !== from && callees.has(to) && callees.get(from).add(to);
  const byName = new Map(functions.map((fn) => [`${fn.file}\n${fn.name}`, fn.key]));
  functions.forEach((fn, index) => {
    for (const fact of fn.calls) {
      if (env.owners.get(`${fn.file}#${placeKey(fact.call)}`) !== fn) continue;
      const link = env.links.at(fn.file, placeKey(fact.call));
      if (link && link.kind !== 'unresolved') for (const target of link.targets) add(fn.key, target.key);
    }
    for (const flow of records[index].flows) {
      const link = flow.sink.tag ? linkOf(records[index], flow.sink) : null;
      if (link && link.kind !== 'unresolved') for (const target of link.targets) add(fn.key, target.key);
    }
    const parent = fn.name.includes(' > ') ? byName.get(`${fn.file}\n${fn.name.slice(0, fn.name.lastIndexOf(' > '))}`) : null;
    if (parent) add(parent, fn.key);
  });
  return callees;
}

/**
 * The files of the codebase another file loads, by an import, a use path or a module declaration, as the file's
 * language resolves it, a module imported by name from its package included, like a0 in `from app.api import a0`, and
 * an import written inside a function, like a command that imports its jobs when it runs. A file no other file can name
 * as a module, like any C# file, whose files share namespaces, counts as loaded. So does a file that offers code to
 * others, which can load it from files the check does not read, like a package entry point or a component of another
 * format: one that exports a name, or declares a class that extends a class another file of the codebase declares, like
 * a plugin. A file nothing loads is run by a tool on its own, like a migration or a command-line script.
 * @param {object[]} parts the consistency input of every file
 * @param {{links: object, declarations: Map<string, object[]>}} context
 * @returns {Set<string>}
 */
function loadedFiles(parts, context) {
  const loaded = new Set();
  const elsewhere = (base, file) => (context.declarations.get(base.split(/[.:]/).pop().replace(/[<[(].*$/, '')) || []).some((declaration) => declaration.file !== file);
  for (const part of parts) {
    const facts = part.module || {};
    if (languageOf(part.file).moduleOf(part.file) === null || (facts.exports || []).length || part.declarations.some((declaration) => declaration.bases.some((base) => elsewhere(base, part.file)))) loaded.add(part.file);
    const { separator } = languageOf(part.file).scope;
    const named = [...part.bindings, ...(facts.imports || [])].filter((item) => item.module && item.member && /^[A-Za-z_]\w*$/.test(item.member) && item.member !== 'default');
    const members = named.map((item) => `${item.module}${separator}${item.member}`);
    const specs = [...part.bindings.map((binding) => binding.module), ...members, ...(facts.imports || []).map((item) => item.module), ...(facts.mods || []).map((name) => `self::${name}`)];
    for (const spec of specs.filter(Boolean)) {
      const file = context.links.module(part.file, spec);
      if (file && file !== part.file) loaded.add(file);
    }
  }
  return loaded;
}

/**
 * Where each function runs, told from evidence rather than framework names: a function that shows it, as ownSide
 * tells, starts its side, and every function it calls, as calleesOf tells, runs there too. A function reached from
 * both sides runs on neither alone. A function no side reaches takes the one side the functions it calls run on, when
 * they agree.
 * @param {object[]} records the functions of buildFlows
 * @param {Map<string, Set<string>>} callees
 * @param {Set<string>} markup the files of components whose markup is outside their script, as ownSide reads them
 * @returns {Map<string, 'client'|'server'|null>} by function key
 */
function sidesOf(records, callees, markup) {
  const reached = new Map(records.map((record) => [record.key, new Set()]));
  for (const record of records) {
    const side = ownSide(record, markup);
    if (!side) continue;
    const queue = [record.key];
    while (queue.length) {
      const key = queue.pop();
      if (reached.get(key).has(side)) continue;
      reached.get(key).add(side);
      queue.push(...callees.get(key));
    }
  }
  const sides = new Map([...reached].map(([key, set]) => [key, set.size === 1 ? [...set][0] : null]));
  const open = records.filter((record) => !reached.get(record.key).size);
  for (let changed = true; changed;) {
    changed = false;
    for (const record of open) {
      if (sides.get(record.key)) continue;
      const below = new Set([...callees.get(record.key)].map((key) => sides.get(key)).filter(Boolean));
      if (below.size !== 1) continue;
      sides.set(record.key, [...below][0]);
      changed = true;
    }
  }
  return sides;
}

/**
 * The kind of work each function runs under, told from where work starts: request for an entry a route binds, which
 * answers a request from outside; task for a function handed by name to a call that runs it, like a background task;
 * handler for any other function work starts at (root or dispatched, as buildFlows tells), like an event handler a
 * framework calls, a scheduled job or a store action; ui for a function that puts data into markup. Every function a
 * start calls, as calleesOf tells, runs under it too; a function reached from several kinds runs under all of them,
 * joined in name order, like handler+request; null when no start reaches it.
 * @param {object[]} records the functions of buildFlows, with root, dispatched and presents set
 * @param {Map<string, Set<string>>} callees
 * @param {Map<string, {from: string, given: object}[]>} incoming the known calls into each function, as outsideParams
 *   tells; one that hands the function by name has a ref
 * @returns {Map<string, string|null>} by function key
 */
function startsOf(records, callees, incoming) {
  const reached = new Map(records.map((record) => [record.key, new Set()]));
  const own = (record) => {
    if (record.entry) return 'request';
    if (incoming.get(record.key).some((call) => call.given.ref)) return 'task';
    if (record.root || record.dispatched) return 'handler';
    return record.presents ? 'ui' : null;
  };
  for (const record of records) {
    const kind = own(record);
    const queue = kind ? [record.key] : [];
    while (queue.length) {
      const key = queue.pop();
      if (reached.get(key).has(kind)) continue;
      reached.get(key).add(kind);
      queue.push(...callees.get(key));
    }
  }
  return new Map([...reached].map(([key, set]) => [key, set.size ? [...set].sort().join('+') : null]));
}

/**
 * The parameters of each function that can carry data from outside the process: the parameters of an entry that carry
 * request data, every parameter of any other function no call of the codebase is known to reach, like a handler a
 * framework calls or a function called only by name, and a parameter a known call hands a value that comes from such a
 * parameter of its caller, as originOf tells. A value an entry's caller resolves for it, like a record a dependency
 * loads, is no request data.
 * A call reaches a function by a link, or by handing the function by name to a call with the arguments it runs it
 * with, as callsHanded tells.
 * @param {object[]} records the functions of buildFlows
 * @param {Map<string, {request: number[], sites: Map<string, object>, handed: object[]}>} handing what each function's
 *   calls hand on, and an entry's parameters that carry request data
 * @param {{links: object}} context
 * @param {Map<string, object>} raw the functions as the adapters give them, by key
 * @returns {{outside: Map<string, Set<number>>, incoming: Map<string, {from: string, given: object}[]>}} the
 *   parameters by function key, and the known calls into each function, with what each hands on, as handedAt tells
 */
function outsideParams(records, handing, context, raw) {
  const incoming = new Map(records.map((record) => [record.key, []]));
  const add = (link, from, given) => {
    if (link && link.kind !== 'unresolved') for (const target of link.targets) if (incoming.has(target.key)) incoming.get(target.key).push({ from, given });
  };
  for (const record of records) {
    const { sites, handed } = handing.get(record.key);
    for (const [site, given] of sites) add(context.links.at(record.file, site), record.key, given);
    for (const item of handed) add(context.links.path(item.ref.split(/::|\./), raw.get(record.key), record.file), record.key, item);
  }
  const first = (record) => {
    if (record.entry) return handing.get(record.key).request;
    return incoming.get(record.key).length ? [] : record.summary.params.map((param, index) => index);
  };
  const outside = new Map(records.map((record) => [record.key, new Set(first(record))]));
  for (let changed = true; changed;) {
    changed = false;
    for (const record of records) {
      const own = outside.get(record.key);
      for (const call of incoming.get(record.key)) {
        for (const arg of call.given.args) {
          const index = paramIndex(record, { keyword: arg.keyword, argIndex: arg.index });
          if (index < 0 || own.has(index) || !arg.params.some((param) => outside.get(call.from).has(param))) continue;
          own.add(index);
          changed = true;
        }
      }
    }
  }
  return { outside, incoming };
}

/**
 * The identity keys of the records each function of the codebase gives back, from the traced flows whose data it
 * returns, so a value held from a call to it can be told by the record it is.
 * @param {import('./trace').TracedFlow[]} traced
 * @returns {Map<string, Set<string>>}
 */
function returnedRecords(traced) {
  const records = new Map();
  for (const flow of traced) {
    for (const hop of flow.via.filter((item) => item.returns)) {
      if (!records.has(hop.key)) records.set(hop.key, new Set());
      flow.identity.forEach((id) => records.get(hop.key).add(id));
    }
  }
  return records;
}

/**
 * Where the key a traced flow's one-record port read is made by comes from: outside when it can come from outside the
 * process, followed from the read's parameters up through each caller the record is handed back to, to the parameters
 * of the last one, as outsideParams tells, through a call of that one's that hands it such a value; inside when the
 * read finds again a record the code already holds: part of the key is a record held from a port call that names the
 * same record, a value held from a call to a function that gives back that record, as returnedRecords or its declared
 * return type tells, or a parameter whose declared type is that record, found where the read is made, in each function the record is handed
 * back to and in every caller above them that hands such a value; when the read is made only after an earlier call
 * handed the same values found what it looked for, as checksAt tells, so the read finds what that call found; when the
 * caller, the one the record is handed back to or the one that calls the last of them, already read it with the same
 * function and the same values before (found, as callsHanded tells); or when the key is only fixed in the code, like a
 * literal. held when the key comes from inside the code but from no such record, like a field of a held value used to
 * look up another table (an individual by creator.email and project.id); null when the flow starts at no such read or
 * the key cannot be told.
 * @param {object} flow
 * @param {Map<string, {sites: Map<string, object>, types: string[][], gives: string[], found: object[]}>} handing
 * @param {ReturnType<typeof outsideParams>} known
 * @param {Map<string, object>} byKey the functions of buildFlows by key
 * @param {Map<string, Set<string>>} returned the records each function gives back, as returnedRecords tells
 * @returns {'outside'|'inside'|'held'|null}
 */
function keyFrom(flow, handing, known, byKey, returned) {
  const { key } = flow.source;
  if (!key || flow.cardinality !== 'one') return null;
  const covered = (names, checks) => names.length > 0 && checks.some((given) => names.every((name) => given.includes(name)));
  const found = (from, given, names) => names.length > 0 && (covered(names, given.checks) || handing.get(from).found.some((call) => call.pos < given.pos && call.targets.includes(flow.via[0].key) && names.every((name) => call.names.includes(name))));
  const passedAt = (target, given, params) => params.map((param) => given.args.find((arg) => paramIndex(target, { keyword: arg.keyword, argIndex: arg.index }) === param)).filter(Boolean);
  const typesAt = (fnKey, params) => params.map((param) => ({ identity: handing.get(fnKey).types[param] || [], targets: [] })).filter((part) => part.identity.length);
  const same = (part) => [...part.identity, ...part.targets.flatMap((target) => [...(returned.get(target) || []), ...(handing.has(target) ? handing.get(target).gives : [])])].some((id) => flow.identity.includes(id));
  const above = (fnKey, params, seen) => {
    if (seen.has(fnKey) || !params.length) return [];
    seen.add(fnKey);
    return known.incoming.get(fnKey).flatMap(({ from, given }) => {
      const passed = passedAt(byKey.get(fnKey), given, params);
      const up = [...new Set(passed.flatMap((arg) => arg.params))];
      return [...passed.flatMap((arg) => arg.held), ...typesAt(from, up), ...above(from, up, seen)];
    });
  };
  const judge = (parts, fixed) => (parts.some(same) || (!parts.length && fixed) ? 'inside' : 'held');
  if (covered(key.names, key.checks)) return 'inside';
  const parts = [...key.held, ...typesAt(flow.via[0].key, key.params)];
  let { fixed } = key;
  if (!key.params.length) return parts.length || fixed ? judge(parts, fixed) : null;
  let { params } = key;
  let at = 0;
  while (at + 1 < flow.via.length && flow.via[at].returns) {
    const caller = flow.via[at + 1];
    const target = byKey.get(flow.via[at].key);
    const given = caller.site && handing.has(caller.key) ? handing.get(caller.key).sites.get(caller.site) : null;
    if (!given || !target) return null;
    const passed = passedAt(target, given, params);
    if (found(caller.key, given, passed.flatMap((arg) => arg.names))) return 'inside';
    params = [...new Set(passed.flatMap((arg) => arg.params))];
    parts.push(...passed.flatMap((arg) => arg.held), ...typesAt(caller.key, params));
    fixed = fixed || passed.some((arg) => arg.fixed);
    if (!params.length) return judge(parts, fixed);
    at += 1;
  }
  const last = byKey.get(flow.via[at].key);
  if (!last) return null;
  if (!params.some((param) => known.outside.get(last.key).has(param))) return judge([...parts, ...above(last.key, params, new Set())], fixed);
  const callers = known.incoming.get(last.key);
  if (last.entry || !callers.length) return 'outside';
  return callers.some(({ from, given }) => {
    const passed = passedAt(last, given, params);
    return passed.some((arg) => arg.params.some((param) => known.outside.get(from).has(param))) && !found(from, given, passed.flatMap((arg) => arg.names));
  }) ? 'outside' : 'inside';
}

/**
 * The check of the caller a call makes, as text, or null: the call, written with the object it is called on, when
 * callChecksCaller reads it as one, like `AuthCheck::default().check`; or, for a call linked to functions of the
 * codebase, the check every one of them makes in a call of its own, after the call's text, like
 * `authorizeDocumentCreate > authorize`, since a helper that checks the caller checks it for whoever calls the helper,
 * whatever the helper is named. In a method of a class the codebase declares that is neither the entry's class nor a
 * class it extends, a call on that method's own object (this or self, or a call with no object written that runs a
 * method of that class) that is handed nothing reads only the state that object holds, like an API client's
 * `this.ensureAuthenticated()` before its own outgoing call, so it checks the object's own session, not the entry's
 * caller, and gives none. A call handed the caller or a policy, like `this.checkPermission(user, 'admin')`, and any
 * call in a method the entry's class has or inherits, like a base controller's `CheckPermission("admin")`, still give
 * one. Each function is looked into once for each entry class; one being looked into gives none.
 * @param {string} file the file the call is written in
 * @param {import('../core').CallDescriptor} call
 * @param {import('./ports').PortContext} context
 * @param {Map<string, object>} raw the functions of the codebase by key
 * @param {Map<string, string|null>} memo the check each function looked into makes, by key and entry class
 * @param {Set<string>} home the class of the entry and the classes it extends, empty when it belongs to none
 * @returns {string|null}
 */
function callerCheck(file, call, context, raw, memo, home) {
  const text = call.path.length > 1 ? call.path.join('.') : [call.receiver, call.name].filter(Boolean).join('.');
  if (callChecksCaller(call)) return text;
  const link = context.links.at(file, placeKey(call));
  if (!link || link.kind === 'unresolved' || !link.targets.length) return null;
  const inner = link.targets.map((target) => {
    const callee = raw.get(target.key);
    if (!callee) return null;
    const key = `${callee.key}|${[...home].join(',')}`;
    if (!memo.has(key)) {
      memo.set(key, null);
      const own = classOf(callee.name);
      const foreign = Boolean(own) && !home.has(own) && ownerDeclarations(callee, context).length > 0;
      const calls = foreign ? callee.calls.filter((fact) => fact.args.length || !onOwnObject(callee, fact.call, own, context, raw)) : callee.calls;
      memo.set(key, calls.map((fact) => callerCheck(callee.file, fact.call, context, raw, memo, home)).find(Boolean) || null);
    }
    return memo.get(key);
  });
  return inner.every(Boolean) ? `${text} > ${inner[0]}` : null;
}

/**
 * A class and the classes of the codebase it extends, by name, as the bases its declarations write.
 * @param {string|null} name
 * @param {import('./ports').PortContext} context
 * @returns {Set<string>}
 */
function lineage(name, context) {
  const found = new Set();
  for (const queue = name ? [name] : []; queue.length;) {
    const next = queue.shift();
    if (found.has(next)) continue;
    found.add(next);
    for (const base of (context.declarations.get(next) || []).flatMap((declaration) => declaration.bases)) {
      const type = readType(base.replace(/\(.*$/s, ''));
      if (type) queue.push(type.name.split(/::|\./).pop());
    }
  }
  return found;
}

/**
 * The class a function belongs to, as the segment before its own name, or null for a function of no class, like
 * Client for `Client.fetch` and Repo for `<Repo as Store>::load`.
 * @param {string} name
 * @returns {string|null}
 */
function classOf(name) {
  const segments = name.split(' > ')[0].replace(/^<(\S+) as [^>]+>/, '$1').split(/::|\./);
  return segments.length > 1 ? segments[segments.length - 2] : null;
}

/**
 * Whether a call in a method runs on that method's own object: it is made on this or self, or written with no object
 * and linked only to methods of the same class (a C# call with no object).
 * @param {object} fn the method
 * @param {import('../core').CallDescriptor} call
 * @param {string} own the method's class
 * @param {import('./ports').PortContext} context
 * @param {Map<string, object>} raw the functions of the codebase by key
 * @returns {boolean}
 */
function onOwnObject(fn, call, own, context, raw) {
  if (RECEIVERS.has(call.receiver) || (call.path.length > 1 && RECEIVERS.has(call.path[0]))) return true;
  if (call.receiver || call.path.length > 1) return false;
  const link = context.links.at(fn.file, placeKey(call));
  return Boolean(link && link.kind !== 'unresolved' && link.targets.length && link.targets.every((target) => raw.has(target.key) && classOf(raw.get(target.key).name) === own));
}

/**
 * What is written around a function that can say who may call it, as text: its decorators or attributes, those of its
 * class, the other plain names the call that registers it as an entry is given, the types and defaults of its
 * parameters, and, for an entry, the checks of the caller its own calls make, as callerCheck reads them, like
 * `AuthCheck::default().check` or `authorizeDocumentCreate > authorize`, since who may call is checked anywhere in the
 * entry, not only on the data's way.
 * @param {object} fn
 * @param {{marks?: string[]}|undefined} entry
 * @param {import('./ports').PortContext} context
 * @param {Map<string, object>} raw the functions of the codebase by key
 * @param {Map<string, string|null>} memo the check each function looked into makes, by key, shared across entries
 * @returns {string[]}
 */
function marksOf(fn, entry, context, raw, memo) {
  const owner = ownerDeclarations(fn, context).slice(0, 1).flatMap((declaration) => declaration.marks);
  const params = fn.params.flatMap((param) => [param.type, param.default]).filter(Boolean);
  const home = entry ? lineage(classOf(fn.name), context) : null;
  const checks = entry ? fn.calls.map((fact) => callerCheck(fn.file, fact.call, context, raw, memo, home)).filter(Boolean) : [];
  return [...fn.attachments, ...owner, ...((entry && entry.marks) || []), ...params, ...new Set(checks)];
}

/**
 * The functions of the codebase that assert a parameter holds a value, by simple name, like authorize in
 * `authorize(user, action, target): asserts target` in TypeScript, each with the index of that parameter.
 * @param {object[]} functions the functions as the adapters give them
 * @returns {Map<string, number[]>}
 */
function assertingParams(functions) {
  const found = new Map();
  for (const fn of functions) {
    const asserted = fn.returnType ? fn.returnType.match(/^asserts\s+(\w+)\s*$/) : null;
    const index = asserted ? fn.params.findIndex((param) => param.name === asserted[1]) : -1;
    if (index >= 0) found.set(simpleName(fn.name), [...(found.get(simpleName(fn.name)) || []), index]);
  }
  return found;
}

/**
 * The files of a codebase with the usings each global using directive brings in added to the usings of every file of
 * its project: the files in the folder of the file that writes it, and below.
 * @param {object[]} parts the consistency input of every file
 * @returns {object[]}
 */
function withGlobalUsings(parts) {
  const global = parts.filter((part) => part.module && part.module.globalUsings && part.module.globalUsings.length).map((part) => ({ folder: part.file.slice(0, part.file.lastIndexOf('/') + 1), language: languageOf(part.file), usings: part.module.globalUsings }));
  if (!global.length) return parts;
  return parts.map((part) => {
    const added = global.filter((item) => part.file.startsWith(item.folder) && languageOf(part.file) === item.language).flatMap((item) => item.usings);
    return added.length ? { ...part, module: { ...(part.module || {}), usings: [...new Set([...((part.module && part.module.usings) || []), ...added])] } } : part;
  });
}

/**
 * The flows of a codebase: its ports and port calls, its entry functions, for each function the flows inside it and
 * its summary, where a flow ends at a call to code of the codebase and another starts at its result, and the flows
 * traced across functions and files from where data enters to where it leaves, with how many of the calls that carry
 * data are linked. A function is ignored when an ignore comment leaves it out of the consistency check, or leaves out
 * the call that registers it as an entry; ignoredData holds the identity key of each record type an ignore comment
 * leaves out, with that comment's reason. Ignored code is still read, so data is followed through it. A function's id
 * tells it from the others across two versions of the code, where its key holds a count of same-named functions; its
 * marks are what marksOf reads around it, its label what a recognizer that is on calls it, like hook or component,
 * its side where it runs, client or server, as sidesOf tells, or null when that cannot be told, and root whether work
 * starts at it: no function of the codebase calls it, by a link, by a call of its name that could not be linked or by
 * its name handed to a call as a string, the last part of a path, like dispatch('tag/fetchTags'), it
 * is not a plain top-level function with no decorator or attribute, which no one calls and nothing registers, unless
 * its name is handed to a call as a value, which registers it, like `app.command(name)(handler)`, and its
 * file is one the codebase loads, as loadedFiles tells, like a scheduled job, a handler class's method or a store
 * action, unlike a migration or a script a tool runs; dispatched whether it would be a root but for its name handed to
 * a call as a string, like a store action another action dispatches; script whether its file is one nothing loads; presents
 * whether it, or a function it is written inside, puts data into markup, like the effect callback of a component; and
 * start the kind of work it runs under, as startsOf tells.
 * dataRecords are the data records the codebase declares, outside ignored code, with their field names and the types
 * written for them, and those the
 * recognizers find, like the initial state of a Redux slice, each with its role. recognizers holds the names of the
 * recognizers that are on, the more names they give the ideas of field-vocabulary by record role, and the steps they
 * find the startup code does for every request. A traced flow that starts at a one-record port read carries keyFrom,
 * where the key it reads by comes from (outside, inside or held), as keyFrom tells. crossStack holds the traced flows that make an HTTP request joined
 * with those of the entry function of the codebase that serves it, as joinStacks tells; a joined request flow that
 * names no endpoint itself carries the endpoint key of the route it joins.
 * @param {object[]} parts the consistency input of every file, as fingerprint returns it in flow
 * @param {FlowOptions} [options] what the configuration says about ports, boundaries, operations and recognizers
 * @returns {{functions: {key: string, id: string, name: string, file: string, line: number, ignored: boolean,
 *   ignoreReason: string|null, entry: {verb: string|null, path: string}|null, marks: string[], label?: string,
 *   side: 'client'|'server'|null, root: boolean, dispatched: boolean, script: boolean, presents: boolean,
 *   start: string|null, flows: LocalFlow[],
 *   summary: object}[],
 *   traced: import('./trace').TracedFlow[],
 *   crossStack: import('./join').CrossFlow[],
 *   resolution: import('./trace').Resolution, ports: Map<string, object>, portCalls: object[],
 *   ignoredData: Map<string, string|null>, dataRecords: {name: string, file: string, line: number, fields: string[],
 *   types?: Object<string, string>, role?: string}[], recognizers: {names: string[], ideas: Object<string, Object<string, string[]>>,
 *   assumed: Object<string, string[]>}}}
 */
function buildFlows(parts, options = {}) {
  const live = withGlobalUsings(parts.filter((part) => part.lineAt));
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
    asserting: assertingParams(functions),
  };
  const accessing = new Set(calls.map((call) => call.key));
  const raw = new Map(functions.map((fn) => [fn.key, fn]));
  const named = new Map();
  for (const fn of functions) named.set(`${fn.file}\n${fn.name}`, (named.get(`${fn.file}\n${fn.name}`) || 0) + 1);
  const handing = new Map();
  const checks = new Map();
  const records = functions.map((fn) => {
    const { flows, request, types, gives, sites, handed, found } = localFlows(fn, env);
    handing.set(fn.key, { request, types, gives, sites, handed, found });
    const entry = entries.get(fn.key);
    const left = fn.ignored ? { reason: fn.ignoreReason } : entry && entry.ignored;
    const label = context.recognized.label(fn);
    return { key: fn.key, id: stableId(fn, entry, named.get(`${fn.file}\n${fn.name}`) > 1), name: fn.name, file: fn.file, line: fn.startLine, ignored: Boolean(left), ignoreReason: left ? left.reason : null, entry: entry ? { verb: entry.verb, path: entry.path } : null, marks: marksOf(fn, entry, context, raw, checks), ...(label ? { label } : {}), flows, summary: summaryOf(fn, flows, accessing.has(fn.key)) };
  });
  const declared = live.flatMap((part) => part.declarations);
  const ignoredData = new Map(declared.filter((declaration) => declaration.ignored).map((declaration) => [`type:${declaration.name}`, declaration.ignoreReason]));
  const dataRecords = [...declared.filter((declaration) => !declaration.ignored && isRecord(declaration.name, context)).map((declaration) => ({ name: declaration.name, file: declaration.file, line: declaration.line, fields: declaration.fields.map((field) => field.name), types: Object.fromEntries(declaration.fields.filter((field) => field.type).map((field) => [field.name, field.type])) })), ...context.recognized.records];
  const linkOf = (record, end) => {
    if (end.site) return context.links.at(record.file, end.site);
    return end.tag ? context.links.path(end.tag.split('.'), raw.get(record.key), record.file) : null;
  };
  const callees = calleesOf(functions, records, { links: context.links, owners: env.owners }, linkOf);
  const sides = sidesOf(records, callees, new Set(live.filter((part) => part.markup).map((part) => part.file)));
  const called = new Set([...callees.values()].flatMap((set) => [...set]));
  const byCall = new Map();
  const byString = new Map();
  const byValue = new Map();
  for (const fn of functions) {
    for (const fact of fn.calls) {
      byCall.set(fact.call.name, (byCall.get(fact.call.name) || new Set()).add(fn.key));
      for (const arg of fact.args.filter((item) => item.ref && item.kind !== 'function' && env.functionNames.has(simpleName(item.ref)))) byValue.set(simpleName(arg.ref), (byValue.get(simpleName(arg.ref)) || new Set()).add(fn.key));
      const named = fact.args.map((arg) => (arg.parts && arg.parts.length === 1 && typeof arg.parts[0].text === 'string' ? arg.parts[0].text.split('/').pop() : null)).filter((text) => text && /^[A-Za-z_]\w*$/.test(text));
      for (const name of named) byString.set(name, (byString.get(name) || new Set()).add(fn.key));
    }
  }
  const loaded = loadedFiles(live, context);
  const reached = (by, record) => [...(by.get(simpleName(record.name)) || [])].some((key) => key !== record.key);
  const rootOf = (record, index) => {
    const top = !called.has(record.key) && !reached(byCall, record) && !(plain(functions[index]) && !reached(byValue, record)) && loaded.has(record.file);
    return { root: top && !reached(byString, record), dispatched: top && reached(byString, record) };
  };
  const plain = (fn) => !fn.attachments.length && Boolean((context.bindings.get(fn.file) || new Map()).get(fn.name)) && !context.bindings.get(fn.file).get(fn.name).module;
  const byPlace = new Map(records.map((record) => [`${record.file}\n${record.name}`, record]));
  const parentOf = (record) => (record.name.includes(' > ') ? byPlace.get(`${record.file}\n${record.name.slice(0, record.name.lastIndexOf(' > '))}`) || null : null);
  const presents = (record) => record.flows.some((flow) => flow.sink.kind === 'ui') || Boolean(parentOf(record) && presents(parentOf(record)));
  records.forEach((record, index) => Object.assign(record, { side: sides.get(record.key) || null, ...rootOf(record, index), script: !loaded.has(record.file), presents: presents(record) }));
  const followed = traceFlows(records, linkOf);
  const { crossStack, traced } = joinStacks({ records, traced: followed.flows, portCalls: calls, parts: live, context, raw });
  const known = outsideParams(records, handing, context, raw);
  const starts = startsOf(records, callees, known.incoming);
  records.forEach((record) => Object.assign(record, { start: starts.get(record.key) }));
  const byKey = new Map(records.map((record) => [record.key, record]));
  const returned = returnedRecords(traced);
  for (const flow of traced) {
    const from = keyFrom(flow, handing, known, byKey, returned);
    if (from) flow.keyFrom = from;
  }
  const { resolution } = followed;
  const { names, ideas, assumed } = context.recognized;
  return { functions: records, traced, crossStack, resolution, ports, portCalls: calls, ignoredData, dataRecords, recognizers: { names, ideas, assumed } };
}

module.exports = { buildFlows };
