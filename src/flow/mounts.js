const { verbOf, isRoute, isBoundRoute, attachmentCalls, joinRoute, endpointPath } = require('./boundaries');
const { placeKey, bindersOf, definitionOf, exportedBy, moduleIndex, innermostOwners } = require('./ports');
const { simpleName } = require('./identity');

const MAX_MOUNTS = 8;
const PLAIN_NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * One call of the codebase with where it is: its file and the innermost function it is written in, null at the top
 * level of a file.
 * @typedef {{fact: import('../core').CallFact, file: string, owner: object|null}} Placed
 */

/**
 * Where the calls of a codebase are and how they chain: each call by its file and place, the call each call is made
 * on (its receiver), the consistency input of each file and the files by the module they are imported as.
 * @param {object[]} parts the consistency input of every file
 * @param {object} context
 * @returns {object}
 */
function mountIndex(parts, context) {
  const owners = innermostOwners(parts.flatMap((part) => part.functions));
  const byPlace = new Map();
  const receivers = new Map();
  for (const part of parts) {
    for (const fact of [...part.calls, ...part.functions.flatMap((fn) => fn.calls)]) {
      const key = `${part.file}#${placeKey(fact.call)}`;
      if (byPlace.has(key)) continue;
      byPlace.set(key, { fact, file: part.file, owner: owners.get(key) || null });
      if (fact.into && fact.into.argIndex === -1) receivers.set(`${part.file}#${placeKey(fact.into)}`, fact);
    }
  }
  return {
    context,
    parts: new Map(parts.map((part) => [part.file, part])),
    byPlace,
    receivers,
    all: [...byPlace.values()],
    modules: moduleIndex(context),
    binders: new Map(),
    lazy: new Map(),
  };
}

/**
 * Something worked out once, the first time it is asked for.
 * @param {object} state
 * @param {string} key
 * @param {() => any} make
 * @returns {any}
 */
function once(state, key, make) {
  if (!state.lazy.has(key)) state.lazy.set(key, make());
  return state.lazy.get(key);
}

/**
 * The function that binds each name a function can see, remembered per function.
 * @param {object} state
 * @param {object} fn
 * @returns {Map<string, object>}
 */
function bindersIn(state, fn) {
  if (!state.binders.has(fn)) state.binders.set(fn, bindersOf(fn, state.parts.get(fn.file).functions));
  return state.binders.get(fn);
}

/**
 * The placed call at a place of a file, if any.
 * @param {object} state
 * @param {string} file
 * @param {{pos: number, end: number}} place
 * @returns {Placed|null}
 */
function placedAt(state, file, place) {
  return state.byPlace.get(`${file}#${placeKey(place)}`) || null;
}

/**
 * The route literal a call is handed as its only argument, like "/api" in web::scope("/api") or MapGroup("/api"): a
 * call that only names a prefix for the calls made on its result.
 * @param {import('../core').CallFact} fact
 * @returns {string|null}
 */
function soleRoute(fact) {
  const literal = fact.args.length === 1 ? fact.call.literals.find((item) => item.kind === 'string' && item.index === 0 && !item.keyword) : null;
  return literal && isBoundRoute(literal.value, null) ? literal.value : null;
}

/**
 * The route prefix a call that is handed routes at an argument gives them: a route literal it is handed at another
 * argument when its name says no HTTP verb, like "/api" in app.use('/api', orders) or .nest("/api", routes()), or else
 * the prefix a recognizer that is on reads from a framework's names, like include_router(router, prefix="/api").
 * @param {object} state
 * @param {import('../core').CallFact} fact
 * @param {number} index the argument the routes are handed at
 * @returns {string|null}
 */
function mountLiteral(state, fact, index) {
  const literal = verbOf(fact.call.name) ? null : fact.call.literals.find((item) => item.kind === 'string' && item.index !== index && !item.keyword && isBoundRoute(item.value, null));
  return literal ? literal.value : state.context.recognized.routePrefix(fact);
}

/**
 * The prefix segments a call handed routes at an argument puts in front of them: those of the call itself, as
 * prefixOfCall tells, then its own mount literal.
 * @param {object} state
 * @param {Placed} placed
 * @param {number} index
 * @param {Set<string>} seen the holders already followed
 * @returns {string[]|null}
 */
function argumentMount(state, placed, index, seen) {
  const outer = prefixOfCall(state, placed, seen);
  const literal = mountLiteral(state, placed.fact, index);
  return outer && literal ? [...outer, literal] : outer;
}

/**
 * The one prefix the mounts of some routes give, among those that give any: none when no mount gives one, and null
 * when they give different ones, since the routes are then served at more than one path.
 * @param {(string[]|null)[]} found
 * @returns {string[]|null}
 */
function onePrefix(found) {
  if (found.some((item) => item === null)) return null;
  const given = [...new Map(found.filter((item) => item.length).map((item) => [item.join('\n'), item])).values()];
  return given.length > 1 ? null : given[0] || [];
}

/**
 * The name of the variable a call's result is set to, if any: a definition of the function the call is written in
 * whose value is the call, or a top-level binding of the file set to it.
 * @param {object} state
 * @param {Placed} placed
 * @returns {string|null}
 */
function heldIn(state, placed) {
  const { fact, file, owner } = placed;
  const at = (span) => span && span[0] === fact.top[0] && span[1] === fact.top[1];
  if (owner) {
    const held = [...owner.events].find(([, list]) => list.some((event) => event.kind === 'def' && at(event.span)));
    return held ? held[0] : null;
  }
  const binding = [...(state.context.bindings.get(file) || new Map()).values()].find((item) => at(item.at));
  return binding ? binding.name : null;
}

/**
 * What the codebase does with the results of the calls to each function, by the function's key: the calls that hand
 * a result on, with the argument they take it at, like .nest("/api", routes()) for routes, and the variables a result
 * is set to, like made in `const made = makeRouter()`.
 * @param {object} state
 * @returns {Map<string, {handed: {placed: Placed, index: number}[], held: {file: string, name: string,
 *   owner: object|null}[]}>}
 */
function resultUses(state) {
  return once(state, 'results', () => {
    const found = new Map();
    for (const placed of state.all) {
      const { fact, file, owner } = placed;
      const link = owner ? state.context.links.at(file, placeKey(fact.call)) : state.context.links.path(fact.call.path, null, file);
      const outer = fact.into && fact.into.argIndex >= 0 ? placedAt(state, file, fact.into) : null;
      const held = link && !fact.into ? heldIn(state, placed) : null;
      for (const target of link && (outer || held) ? link.targets : []) {
        const uses = found.get(target.key) || { handed: [], held: [] };
        if (outer) uses.handed.push({ placed: outer, index: fact.into.argIndex });
        if (held) uses.held.push({ file, name: held, owner });
        found.set(target.key, uses);
      }
    }
    return found;
  });
}

/**
 * The calls of the codebase that hand a top-level name of a file as an argument, by the file and name it is defined
 * as, followed through imports, like app.use('/api', orders) for router in routes/orders.js with `const orders =
 * require('./routes/orders')`. A module imported by name from a package of the codebase, like orders in `from
 * app.routers import orders`, is followed to its file, so orders.router names router there. A module loaded in place
 * as the argument, like require('./routes/orders') in app.use('/api', require('./routes/orders')), hands the name its
 * file exports as itself.
 * @param {object} state
 * @returns {Map<string, {placed: Placed, index: number}[]>}
 */
function handedNames(state) {
  return once(state, 'names', () => {
    const found = new Map();
    for (const placed of state.all) {
      for (const arg of placed.fact.args) {
        let id = null;
        if (arg.ref) id = topLevelId(state, placed, arg.ref);
        else if (arg.module) id = loadedId(state, placed, arg.module);
        if (id) found.set(id, [...(found.get(id) || []), { placed, index: arg.index }]);
      }
    }
    return found;
  });
}

/**
 * The file and name a reference written in a call stands for when it reaches a top-level name, as file#name; null for
 * a name a function binds or one no file of the codebase defines.
 * @param {object} state
 * @param {Placed} placed
 * @param {string} ref
 * @returns {string|null}
 */
function topLevelId(state, placed, ref) {
  const [head, member = null] = ref.split(/::|\./);
  if (placed.owner && bindersIn(state, placed.owner).has(head)) return null;
  const found = definitionOf(placed.file, head, member, state.context, state.modules);
  if (!found) return null;
  const { binding } = found;
  if (!binding.module) return `${found.file}#${binding.name}`;
  const files = binding.member ? [`${binding.module}.${binding.member}`, `${binding.module}/${binding.member}`].flatMap((name) => state.modules.exact.get(name) || []) : [];
  return files.length === 1 && member ? `${files[0]}#${member}` : null;
}

/**
 * The file and name a module loaded in place in a call stands for, as file#name: the name the module's file exports
 * as itself, or the field read from the module, followed through imports, like router in routes/orders.js for
 * require('./routes/orders'); null for a package, or a module whose file binds no such name itself.
 * @param {object} state
 * @param {Placed} placed
 * @param {{spec: string, member: string|null}} loaded
 * @returns {string|null}
 */
function loadedId(state, placed, loaded) {
  const source = state.context.links.module(placed.file, loaded.spec);
  const found = source ? exportedBy(source, loaded.member, null, state.context, state.modules) : null;
  return found && !found.binding.module ? `${found.file}#${found.binding.name}` : null;
}

/**
 * The calls of the codebase that hand a function by name, with the argument they hand it at, by the function's key,
 * like .service(list_orders) for list_orders or fastify.register(orders, { prefix: '/api' }) for orders. Only names
 * some function of the codebase has are followed.
 * @param {object} state
 * @returns {Map<string, {placed: Placed, index: number}[]>}
 */
function handedFunctions(state) {
  return once(state, 'functions', () => {
    const names = new Set([...state.parts.values()].flatMap((part) => part.functions.map((fn) => simpleName(fn.name))));
    const found = new Map();
    for (const placed of state.all) {
      for (const arg of placed.fact.args) {
        if (!arg.ref || !names.has(simpleName(arg.ref))) continue;
        const link = state.context.links.path(arg.ref.split(/::|\./), placed.owner, placed.file);
        for (const target of link ? link.targets : []) found.set(target.key, [...(found.get(target.key) || []), { placed, index: arg.index }]);
      }
    }
    return found;
  });
}

/**
 * The call a variable is set from: in a function, the call whose result its last definition before a place holds; at
 * the top level of a file, the call whose result the file's binding of it is set to.
 * @param {object} state
 * @param {string} file
 * @param {string} name
 * @param {object|null} binder the function that binds the name, or null for a top-level name
 * @param {number} before
 * @returns {Placed|null}
 */
function madeFrom(state, file, name, binder, before) {
  if (binder) {
    const def = (binder.events.get(name) || []).filter((event) => event.kind === 'def' && event.span && event.pos < before).pop();
    const fact = def ? binder.calls.find((item) => item.top[0] === def.span[0] && item.top[1] === def.span[1]) : null;
    return fact ? placedAt(state, file, fact.call) : null;
  }
  const binding = (state.context.bindings.get(file) || new Map()).get(name);
  const fact = binding && binding.at ? state.parts.get(file).calls.find((item) => item.top[0] === binding.at[0] && item.top[1] === binding.at[1]) : null;
  return fact ? placedAt(state, file, fact.call) : null;
}

/**
 * Whether a function returns a variable as it is, like router in `return router`.
 * @param {object} fn
 * @param {string} name
 * @returns {boolean}
 */
function returnsName(fn, name) {
  return (fn.events.get(name) || []).some((event) => event.kind === 'use' && event.what === 'return');
}

/**
 * The prefix segments the mounts of a function's returned routes give them: those of each call that hands on the
 * function's result, and those of each variable a result is set to, as onePrefix tells.
 * @param {object} state
 * @param {object} fn
 * @param {Set<string>} seen
 * @returns {string[]|null}
 */
function returnedPrefix(state, fn, seen) {
  const id = `fn#${fn.key}`;
  if (seen.has(id) || seen.size >= MAX_MOUNTS) return [];
  const next = new Set([...seen, id]);
  const uses = resultUses(state).get(fn.key) || { handed: [], held: [] };
  return onePrefix([...uses.handed.map((item) => argumentMount(state, item.placed, item.index, next)), ...uses.held.map((item) => variablePrefix(state, item.file, item.name, item.owner, Infinity, next))]);
}

/**
 * The variable a name stands for where it is used: the function that binds it, or else, for a top-level name, the
 * file that defines it, followed through imports; null for a name neither a function nor a file of the codebase
 * defines, since it holds no routes of the codebase.
 * @param {object} state
 * @param {string} file
 * @param {string} name
 * @param {object|null} owner the function the variable is used in, or null at the top level of a file
 * @returns {{home: string, held: string, binder: object|null, id: string}|null} home is the file it is defined in and
 *   held its name there
 */
function holderOf(state, file, name, owner) {
  const binder = owner ? bindersIn(state, owner).get(name) || null : null;
  if (binder) return { home: file, held: name, binder, id: `${file}#${binder.key}#${name}` };
  const defined = definitionOf(file, name, null, state.context, state.modules);
  if (!defined || defined.binding.module) return null;
  return { home: defined.file, held: defined.binding.name, binder: null, id: `${defined.file}#${defined.binding.name}` };
}

/**
 * The prefix segments the calls that hand a variable on give the routes it holds, as onePrefix tells: calls in the
 * function that binds it, the mounts of that function's result when it returns the variable, the calls that hand
 * that function by name when the variable is its parameter, like instance in a Fastify plugin, or, for a top-level
 * name, calls anywhere that reach it through imports.
 * @param {object} state
 * @param {{home: string, held: string, binder: object|null, id: string}} holder
 * @param {Set<string>} next the holders already followed, this one included
 * @returns {string[]|null}
 */
function mountsOf(state, holder, next) {
  const { home, held, binder, id } = holder;
  const handed = binder
    ? binder.calls.filter((fact) => fact.args.some((arg) => arg.ref === held)).map((fact) => ({ placed: placedAt(state, home, fact.call), index: fact.args.find((arg) => arg.ref === held).index }))
    : handedNames(state).get(id) || [];
  const mounts = handed.filter((item) => item.placed).map((item) => argumentMount(state, item.placed, item.index, next));
  if (binder && returnsName(binder, held)) mounts.push(returnedPrefix(state, binder, next));
  if (binder && binder.params.some((param) => param.name === held)) mounts.push(...(handedFunctions(state).get(binder.key) || []).map((item) => argumentMount(state, item.placed, item.index, next)));
  return onePrefix(mounts);
}

/**
 * The prefix segments the mounts of a variable give the routes a call's chain binds when the chain's result is set to
 * that variable, like api in `let api = Router::new().route("/orders", ...)` with .nest("/api", api), as mountsOf
 * tells.
 * @param {object} state
 * @param {string} file
 * @param {string} name
 * @param {object|null} owner the function the chain is written in, or null at the top level of a file
 * @param {Set<string>} seen
 * @returns {string[]|null}
 */
function heldPrefix(state, file, name, owner, seen) {
  const holder = holderOf(state, file, name, owner);
  if (!holder || seen.has(holder.id) || seen.size >= MAX_MOUNTS) return [];
  return mountsOf(state, holder, new Set([...seen, holder.id]));
}

/**
 * The prefix segments of the routes a variable holds: those of the calls that hand it on, as mountsOf tells, then
 * those of the call it is set from, which gives its own prefix through a recognizer, like APIRouter(prefix="/api"),
 * or by being a prefix call, like web::scope("/api").
 * @param {object} state
 * @param {string} file
 * @param {string} name
 * @param {object|null} owner the function the variable is used in, or null at the top level of a file
 * @param {number} before where it is used
 * @param {Set<string>} seen
 * @returns {string[]|null}
 */
function variablePrefix(state, file, name, owner, before, seen) {
  const holder = holderOf(state, file, name, owner);
  if (!holder || seen.has(holder.id) || seen.size >= MAX_MOUNTS) return [];
  const next = new Set([...seen, holder.id]);
  const made = madeFrom(state, holder.home, holder.held, holder.binder, before);
  const own = made ? state.context.recognized.routePrefix(made.fact) || soleRoute(made.fact) : null;
  const creation = made ? prefixOfCall(state, made, next) : [];
  const mounted = mountsOf(state, holder, next);
  if (mounted === null || creation === null) return null;
  return [...mounted, ...creation, ...(own ? [own] : [])];
}

/**
 * The prefix segments, outermost first, a call that binds routes is under: the prefix calls it is made on, like
 * web::scope("/api") or MapGroup("/api"); then, for the outermost call of its chain, the call it is handed to, like
 * .nest("/api", Router::new().route(...)), or else, as onePrefix tells, the mounts of the variable the chain's result
 * is set to, like api in `let api = Router::new().route(...)`, with those of the variable its chain is made on, like
 * router in router.get(...), or, for a chain a function returns, the mounts of that function's result. Null when
 * mounts give different prefixes.
 * @param {object} state
 * @param {Placed} placed
 * @param {Set<string>} [seen] the holders already followed
 * @returns {string[]|null}
 */
function prefixOfCall(state, placed, seen = new Set()) {
  const { file, owner } = placed;
  const segments = [];
  let root = placed.fact;
  while (state.receivers.has(`${file}#${placeKey(root.call)}`)) {
    root = state.receivers.get(`${file}#${placeKey(root.call)}`);
    if (soleRoute(root)) segments.unshift(soleRoute(root));
  }
  let top = placed.fact;
  while (top.into && top.into.argIndex === -1 && placedAt(state, file, top.into)) top = placedAt(state, file, top.into).fact;
  const outside = top.into && top.into.argIndex >= 0 ? placedAt(state, file, top.into) : null;
  let before = [];
  if (outside) before = argumentMount(state, outside, top.into.argIndex, seen);
  else {
    const held = heldIn(state, { fact: top, file, owner });
    const ways = held ? [heldPrefix(state, file, held, owner, seen)] : [];
    if (root.call.receiver && PLAIN_NAME.test(root.call.receiver)) ways.push(variablePrefix(state, file, root.call.receiver, owner, root.call.pos, seen));
    else if (owner && owner.facts.returns.some((item) => item.pos === top.top[0] && item.end === top.top[1])) ways.push(returnedPrefix(state, owner, seen));
    before = onePrefix(ways);
  }
  return before === null ? null : [...before, ...segments];
}

/**
 * A route with prefix segments put in front, normalized; the route as it is when there are none or they are unknown.
 * @param {string[]|null} segments
 * @param {string} path
 * @returns {string}
 */
function mounted(segments, path) {
  if (!segments || !segments.length) return path;
  return endpointPath([...segments, path].reduce((route, segment) => joinRoute(route, segment.replace(/^~?\/+/, '')), ''));
}

/**
 * How the routes of a codebase are mounted under literal prefixes, as a way to put the prefix in front of a route: for
 * a route a call binds, the prefixes that call is under, as prefixOfCall tells; for a route a decorator made on a
 * variable binds, like @router.get("/orders"), the prefixes of that variable; for one any other attribute binds, like
 * #[get("/orders")], the prefixes of the calls that hand the function by name, like
 * web::scope("/api").service(list_orders). A prefix that is not literal, or that differs between mounts, puts nothing
 * in front.
 * @param {object[]} parts the consistency input of every file
 * @param {object} context the flow context, with links, bindings and what the recognizers tell
 * @returns {{ofCall: (file: string, place: {pos: number, end: number}, path: string) => string,
 *   ofFunction: (fn: object, path: string) => string}}
 */
function routeMounts(parts, context) {
  const state = mountIndex(parts, context);
  const ofCall = (file, place, path) => {
    const placed = placedAt(state, file, place);
    return placed ? mounted(prefixOfCall(state, placed), path) : path;
  };
  const ofFunction = (fn, path) => {
    const call = fn.attachments.flatMap(attachmentCalls).find((item) => verbOf(item.name) || isRoute(item.literal, verbOf(item.name)));
    if (!call) return fn.facts.registration ? ofCall(fn.file, fn.facts.registration, path) : path;
    const segments = call.name.split('.');
    if (segments.length === 2 && PLAIN_NAME.test(segments[0])) return mounted(variablePrefix(state, fn.file, segments[0], null, Infinity, new Set()), path);
    return mounted(onePrefix((handedFunctions(state).get(fn.key) || []).map((item) => argumentMount(state, item.placed, item.index, new Set()))), path);
  };
  return { ofCall, ofFunction };
}

module.exports = { routeMounts, bindersIn };
