const MAX_DEPTH = 8;
const MAX_FANOUT = 4;

/**
 * A flow followed across functions and files, from where data enters to where it leaves.
 * @typedef {object} TracedFlow
 * @property {object} source where the data enters, as the local flow it starts in gives it, with that flow's function
 *   and file
 * @property {{op: string, confidence: string, by?: string, conditionalOnParam?: number}[]} ops what is done to it on
 *   the way, in order, repeats in a row collapsed
 * @property {object} sink where it leaves, with the function and file it leaves from
 * @property {'one'|'many'|null} cardinality
 * @property {string[]} identity
 * @property {{function: string, key: string, file: string, line: number, ops: string[], conditions?: object[],
 *   literals?: object[], returns?: true, site?: string, awaited?: true, unwrapped?: true, reads?: true, nested?: true, into?: true, label?: string}[]}
 *   via each function the
 *   data passes through, in order, with its key, the line it enters at and the operations done there, those done only
 *   under a test of a parameter ({op, param, truthy}), the true, false and null literal arguments of the call the data
 *   leaves it by, whether it leaves as the returned value, where the call whose result it starts at is (pos:end) and
 *   whether that call is awaited or
 *   unwrapped by a field read, whether the function reads a field or calls a method of the value itself and whether it
 *   puts the value into a field of another value, and whether that value is a record the code got from outside its own
 *   making (into), not one made fresh, and what a
 *   recognizer calls the function, like hook; a function the
 *   data comes back to
 *   after a call is listed again
 * @property {number} outer the index in via of the first step in the function that calls the others, like a job that
 *   gets rows from a shared reader and hands them to a shared sender
 * @property {boolean} resolved false when the data passes into a call whose function cannot be told, the path is cut
 *   by the depth limit, or it enters a call that calls back into its own caller
 * @property {boolean} weak whether a call on the way was linked only by name and number of arguments
 */

/**
 * How many of the calls that carry data between functions are linked, and how many traced flows pass only linked
 * calls.
 * @typedef {object} Resolution
 * @property {number} calls the calls a value is handed to or whose result goes on, each counted once
 * @property {number} strong
 * @property {number} weak
 * @property {number} unresolved
 * @property {number} share the share of those calls with a strong or weak link
 * @property {number} flows the traced flows
 * @property {number} resolvedFlows the traced flows that pass only linked calls
 */

/**
 * The step of a path through one local flow, marked awaited when the call whose result the flow starts at is awaited,
 * unwrapped when the flow goes on as a field read from that result, reads, nested and into as the local flow is, with the
 * function's label when it has one, and, for a flow that starts at a call's result, where that call is (site).
 * @param {object} record a function of buildFlows
 * @param {object} flow one of its local flows
 * @returns {{key: string, function: string, file: string, line: number, ops: object[], literals?: object[], returns:
 *   boolean, site?: string, awaited?: true, unwrapped?: true, reads?: true, nested?: true, into?: true, label?: string}}
 */
function hopOf(record, flow) {
  return { key: record.key, function: record.name, file: record.file, line: flow.source.line, ops: flow.ops, literals: flow.sink.literals, returns: flow.sink.kind === 'return', ...(flow.source.kind === 'callee' ? { site: flow.source.site } : {}), ...(flow.source.awaited ? { awaited: true } : {}), ...(flow.unwrapped ? { unwrapped: true } : {}), ...(flow.reads ? { reads: true } : {}), ...(flow.nested ? { nested: true } : {}), ...(flow.into ? { into: true } : {}), ...(record.label ? { label: record.label } : {}) };
}

/**
 * The index of the first step of a path in the function that calls the others: each step after one the data leaves
 * as its returned value is one call out, each other step one call in, and the first step at the outermost level is
 * the one.
 * @param {{returns: boolean}[]} hops
 * @returns {number}
 */
function outerHop(hops) {
  let depth = 0;
  let best = 0;
  let bestDepth = 0;
  hops.forEach((hop, index) => {
    if (index > 0) depth += hops[index - 1].returns ? -1 : 1;
    if (depth < bestDepth) {
      best = index;
      bestDepth = depth;
    }
  });
  return best;
}

/**
 * A path held to the depth limit: one with more steps keeps the first ones and is marked unresolved.
 * @param {object} path
 * @returns {object}
 */
function bounded(path) {
  return path.hops.length > MAX_DEPTH ? { ...path, hops: path.hops.slice(0, MAX_DEPTH), resolved: false } : path;
}

/**
 * The paths with one kept per end, the shortest, at most MAX_FANOUT of them, shortest first: the fan-out cap of a
 * summary.
 * @param {object[]} paths
 * @param {(path: object) => string} keyOf what makes two paths the same
 * @returns {object[]}
 */
function capped(paths, keyOf) {
  const kept = new Map();
  for (const path of paths) {
    const key = keyOf(path);
    if (!kept.has(key) || kept.get(key).hops.length > path.hops.length) kept.set(key, path);
  }
  return [...kept.values()].sort((a, b) => a.hops.length - b.hops.length).slice(0, MAX_FANOUT);
}

/**
 * What makes two paths of a summary end the same way: the function they leave and how they leave it.
 * @param {object} path
 * @returns {string}
 */
function endKey(path) {
  return `${path.hops[path.hops.length - 1].key}|${path.sink.kind}@${path.sink.line}|${path.returns}`;
}

/**
 * The strongly connected parts of the call graph: functions that call each other, directly or through others, share
 * one. Calls inside one part are not followed, so every path ends.
 * @param {object[]} records
 * @param {(record: object, end: object) => object|null} link
 * @returns {Map<string, string>} the part of each function, by key
 */
function components(records, link) {
  const edges = new Map(records.map((record) => [record.key, new Set()]));
  for (const record of records) {
    for (const flow of record.flows) {
      for (const end of [flow.source, flow.sink]) {
        const found = end.site || end.tag ? link(record, end) : null;
        for (const target of found ? found.targets : []) edges.get(record.key).add(target.key);
      }
    }
  }
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const part = new Map();
  const enter = (node, work) => {
    index.set(node, index.size);
    low.set(node, index.get(node));
    stack.push(node);
    onStack.add(node);
    work.push([node, edges.get(node).values()]);
  };
  for (const start of edges.keys()) {
    if (index.has(start)) continue;
    const work = [];
    enter(start, work);
    while (work.length) {
      const [node, targets] = work[work.length - 1];
      const next = targets.next();
      if (!next.done) {
        if (!edges.has(next.value)) continue;
        if (!index.has(next.value)) enter(next.value, work);
        else if (onStack.has(next.value)) low.set(node, Math.min(low.get(node), index.get(next.value)));
        continue;
      }
      work.pop();
      if (work.length) low.set(work[work.length - 1][0], Math.min(low.get(work[work.length - 1][0]), low.get(node)));
      if (low.get(node) !== index.get(node)) continue;
      for (let member = null; member !== node;) {
        member = stack.pop();
        onStack.delete(member);
        part.set(member, node);
      }
    }
  }
  return part;
}

/**
 * The parameter of a function a call hands a value to: the one the argument's keyword names, or else a last
 * parameter that takes any number of arguments, like Python **kwargs; the one at the argument's place, or the first
 * parameter that takes any number of arguments when the place is past it, like Python *args or a rest parameter; -1
 * when no parameter takes the keyword.
 * @param {object} target
 * @param {object} sink
 * @returns {number}
 */
function paramIndex(target, sink) {
  const { params } = target.summary;
  if (sink.keyword) {
    const named = params.findIndex((param) => param.name === sink.keyword);
    return named < 0 && params.length && params[params.length - 1].variadic ? params.length - 1 : named;
  }
  const rest = params.findIndex((param) => param.variadic);
  return rest >= 0 && sink.argIndex > rest ? rest : sink.argIndex;
}

/**
 * The local flows of a function that start at the result of the call at a site.
 * @param {object} state
 * @param {object} record
 * @param {string} site
 * @returns {object[]}
 */
function resultFlows(state, record, site) {
  if (!state.results.has(record.key)) {
    const bySite = new Map();
    for (const flow of record.flows.filter((item) => item.source.kind === 'callee')) bySite.set(flow.source.site, [...(bySite.get(flow.source.site) || []), flow]);
    state.results.set(record.key, bySite);
  }
  return state.results.get(record.key).get(site) || [];
}

/**
 * The paths a local flow continues on, remembered: to its own sink, into the function a call or a component in markup
 * hands the value to, and, when that function gives the value back, on from the call's result in this function. A
 * path that leaves the function as its returned value is marked returns. A call with no link, or one into the caller's
 * own part of the call graph, ends the path unresolved.
 * @param {object} state
 * @param {object} record
 * @param {object} flow
 * @returns {object[]}
 */
function forward(state, record, flow) {
  if (state.forward.has(flow)) return state.forward.get(flow);
  state.forward.set(flow, []);
  const start = hopOf(record, flow);
  const sink = { ...flow.sink, function: record.name, file: record.file };
  const link = flow.sink.site || flow.sink.tag ? state.link(record, flow.sink) : null;
  let paths;
  if (flow.sink.kind === 'return') paths = [{ hops: [start], sink, returns: true, resolved: true, weak: false }];
  else if (link && link.targets.length) paths = intoCallee(state, record, flow, link, start, sink);
  else paths = [{ hops: [start], sink, returns: false, resolved: flow.sink.kind !== 'call', weak: false }];
  state.forward.set(flow, paths);
  return paths;
}

/**
 * The paths of a value handed to a function: on through the function's summary for the parameter it is handed to,
 * and, for what the function gives back, on from the call's result in the caller. A function that does nothing with
 * the value ends the path at the call.
 * @param {object} state
 * @param {object} record the caller
 * @param {object} flow the caller's local flow that ends at the call
 * @param {object} link
 * @param {object} start
 * @param {object} sink the call as a sink
 * @returns {object[]}
 */
function intoCallee(state, record, flow, link, start, sink) {
  const target = state.byKey.get(link.targets[0].key);
  const weak = link.kind === 'weak';
  const ui = flow.sink.kind === 'ui';
  const index = target ? (ui ? 0 : paramIndex(target, flow.sink)) : -1;
  if (index < 0 || state.component.get(target.key) === state.component.get(record.key)) return [{ hops: [start], sink, returns: false, resolved: false, weak }];
  const inner = intoParam(state, target, index, ui ? flow.sink.prop : null);
  if (!inner.length) return [{ hops: [start], sink, returns: false, resolved: true, weak }];
  const paths = [];
  for (const path of inner) {
    const hops = [start, ...path.hops];
    if (!path.returns) paths.push(bounded({ ...path, hops, weak: weak || path.weak }));
    else if (!ui) {
      for (const next of resultFlows(state, record, flow.sink.site)) {
        for (const after of forward(state, record, next)) paths.push(bounded({ hops: [...hops, ...after.hops], sink: after.sink, returns: after.returns, resolved: path.resolved && after.resolved, weak: weak || path.weak || after.weak }));
      }
    }
  }
  return paths;
}

/**
 * The summary of one parameter of a function, remembered per function, parameter and field: the paths a value handed
 * to it takes inside the function and on, capped. A field limits it to the flows of the name a destructured parameter
 * binds from that field, and to flows of the whole parameter.
 * @param {object} state
 * @param {object} target
 * @param {number} index
 * @param {string|null|undefined} field
 * @returns {object[]}
 */
function intoParam(state, target, index, field) {
  const key = `${target.key}#${index}#${field === null || field === undefined ? '*' : field}`;
  if (state.params.has(key)) return state.params.get(key);
  state.params.set(key, []);
  const flows = target.flows.filter((flow) => flow.source.kind === 'param' && flow.source.param === index && (field === null || field === undefined || flow.source.field === undefined || flow.source.field === field));
  const paths = capped(flows.flatMap((flow) => forward(state, target, flow)), endKey);
  state.params.set(key, paths);
  return paths;
}

/**
 * A path from its origin joined with the path it goes on along.
 * @param {object} start
 * @param {object} path
 * @returns {object}
 */
function join(start, path) {
  return bounded({ origin: start.origin, hops: [...start.hops, ...path.hops], sink: path.sink, returns: path.returns, resolved: start.resolved && path.resolved, weak: start.weak || path.weak });
}

/**
 * Where the data a call's result holds comes from: the paths from sources inside the function the call links to, or
 * deeper, that reach its returned value. None when the link is unknown or goes into the caller's own part of the call
 * graph.
 * @param {object} state
 * @param {object} record the caller
 * @param {object} flow the caller's local flow that starts at the call's result
 * @returns {object[]}
 */
function calleeOrigins(state, record, flow) {
  const link = state.link(record, flow.source);
  const target = link && link.targets.length ? state.byKey.get(link.targets[0].key) : null;
  if (!target || state.component.get(target.key) === state.component.get(record.key)) return [];
  return origins(state, target).map((path) => ({ ...path, weak: path.weak || link.kind === 'weak' }));
}

/**
 * The summary of what a function returns, remembered: the paths from sources inside it, or inside the functions whose
 * results it uses, to its returned value, capped. A parameter it returns is its caller's data and is no origin.
 * @param {object} state
 * @param {object} record
 * @returns {object[]}
 */
function origins(state, record) {
  if (state.origins.has(record.key)) return state.origins.get(record.key);
  state.origins.set(record.key, []);
  const found = [];
  for (const flow of record.flows) {
    if (flow.source.kind === 'param') continue;
    const starts = flow.source.kind === 'callee' ? calleeOrigins(state, record, flow) : [{ origin: { record, flow }, hops: [], resolved: true, weak: false }];
    for (const start of starts) for (const path of forward(state, record, flow)) if (path.returns) found.push(join(start, path));
  }
  const kept = capped(found, (path) => `${path.origin.record.key}|${path.origin.flow.source.kind}@${path.origin.flow.source.line}`);
  state.origins.set(record.key, kept);
  return kept;
}

/**
 * Operations with repeats in a row collapsed.
 * @param {object[]} ops
 * @returns {object[]}
 */
function collapsed(ops) {
  return ops.filter((item, index) => index === 0 || ops[index - 1].op !== item.op);
}

/**
 * One step of a path as a traced flow reports it: the function, its key, file and line, the operations done there,
 * those of them done only under a test of a parameter, the true, false and null literals the call it leaves by is
 * given, whether the data leaves it as its returned value, where the call whose result the step starts at is and
 * whether it is awaited or unwrapped by a field read, whether the step reads the value itself or puts it into another value, and the
 * function's label, like hook, when a recognizer gives one.
 * @param {object} hop
 * @returns {object}
 */
function viaHop(hop) {
  const conditions = hop.ops.filter((item) => item.conditionalOnParam !== undefined).map((item) => ({ op: item.op, param: item.conditionalOnParam, truthy: item.conditionTruthy }));
  return {
    function: hop.function,
    key: hop.key,
    file: hop.file,
    line: hop.line,
    ops: hop.ops.map((item) => item.op),
    ...(conditions.length ? { conditions } : {}),
    ...(hop.literals ? { literals: hop.literals } : {}),
    ...(hop.returns ? { returns: true } : {}),
    ...(hop.site ? { site: hop.site } : {}),
    ...(hop.awaited ? { awaited: true } : {}),
    ...(hop.unwrapped ? { unwrapped: true } : {}),
    ...(hop.reads ? { reads: true } : {}),
    ...(hop.nested ? { nested: true } : {}),
    ...(hop.into ? { into: true } : {}),
    ...(hop.label ? { label: hop.label } : {}),
  };
}

/**
 * A path as the traced flow it reports.
 * @param {object} path
 * @returns {TracedFlow}
 */
function tracedFlow(path) {
  const { record, flow } = path.origin;
  return {
    source: { ...flow.source, function: record.name, file: record.file },
    ops: collapsed(path.hops.flatMap((hop) => hop.ops)),
    sink: path.sink,
    cardinality: flow.cardinality,
    identity: flow.identity,
    via: path.hops.map(viaHop),
    outer: outerHop(path.hops),
    resolved: path.resolved,
    weak: path.weak,
  };
}

/**
 * How many of the calls that carry data are linked, by kind, and how many traced flows are resolved.
 * @param {object[]} records
 * @param {object} state
 * @param {TracedFlow[]} flows
 * @returns {Resolution}
 */
function resolutionOf(records, state, flows) {
  const sites = new Map();
  for (const record of records) {
    for (const flow of record.flows) for (const end of [flow.source, flow.sink]) if (end.site) sites.set(`${record.file}#${end.site}`, state.link(record, end));
  }
  const links = [...sites.values()];
  const strong = links.filter((link) => link && link.kind === 'strong').length;
  const weak = links.filter((link) => link && link.kind === 'weak').length;
  return {
    calls: links.length,
    strong,
    weak,
    unresolved: links.length - strong - weak,
    share: links.length ? Math.round(((strong + weak) / links.length) * 10000) / 10000 : 1,
    flows: flows.length,
    resolvedFlows: flows.filter((flow) => flow.resolved).length,
  };
}

/**
 * Follows the local flows of a codebase across functions and files. A value handed to a function goes on through the
 * function's summary for that parameter; a value a function gives back goes on from the call's result in its caller;
 * a call's result whose data comes from a source in the function called, or deeper, starts there. Summaries are
 * remembered per function and parameter and capped at MAX_FANOUT ends; calls inside one strongly connected part of the
 * call graph are not followed; a path is held to MAX_DEPTH functions. Each flow is reported once, where the data
 * leaves: a function's returned value is reported only when no caller links to it and uses it. Of several paths from
 * one source to one sink through the same calling function, the shortest is kept, so jobs that each get rows from one
 * shared reader and hand them to one shared sender stay one flow each.
 * @param {object[]} records the functions of buildFlows, each with its key, name, file, local flows and summary
 * @param {(record: object, end: object) => {kind: string, targets: object[]}|null} linkOf the link of a call sink or
 *   callee source by its site, or of a ui sink by its component tag
 * @returns {{flows: TracedFlow[], resolution: Resolution}}
 */
function traceFlows(records, linkOf) {
  const links = new Map();
  const link = (record, end) => {
    const key = `${record.key}#${end.site || `tag:${end.tag}`}`;
    if (!links.has(key)) links.set(key, linkOf(record, end));
    return links.get(key);
  };
  const state = { byKey: new Map(records.map((record) => [record.key, record])), link, component: components(records, link), forward: new Map(), params: new Map(), origins: new Map(), results: new Map() };
  const used = new Set();
  for (const record of records) {
    for (const flow of record.flows.filter((item) => item.source.kind === 'callee')) for (const target of (link(record, flow.source) || { targets: [] }).targets) used.add(target.key);
  }
  const reported = new Map();
  for (const record of records) {
    for (const flow of record.flows) {
      if (flow.source.kind === 'param') continue;
      const known = flow.source.kind === 'callee' ? link(record, flow.source) : null;
      const linked = known && known.targets.length && state.component.get(known.targets[0].key) !== state.component.get(record.key);
      let starts = [{ origin: { record, flow }, hops: [], resolved: flow.source.kind !== 'callee', weak: false }];
      if (linked) starts = calleeOrigins(state, record, flow);
      for (const start of starts) {
        for (const path of forward(state, record, flow)) {
          if (path.returns && used.has(record.key)) continue;
          const joined = join(start, path);
          const key = `${joined.origin.record.key}|${joined.origin.flow.source.kind}@${joined.origin.flow.source.line}|${joined.hops[outerHop(joined.hops)].key}|${joined.sink.file}|${joined.sink.function}|${joined.sink.kind}@${joined.sink.line}`;
          if (!reported.has(key) || reported.get(key).hops.length > joined.hops.length) reported.set(key, joined);
        }
      }
    }
  }
  const flows = [...reported.values()].map(tracedFlow);
  return { flows, resolution: resolutionOf(records, state, flows) };
}

module.exports = { traceFlows, collapsed, paramIndex };
