const { endpointPath, locatorText, fillArguments, continuesPath } = require('./boundaries');
const { placeKey, moduleIndex, heldString, givenMethod } = require('./ports');
const { bindersIn } = require('./mounts');
const { collapsed } = require('./trace');

const GET = 'GET';
const PLACEHOLDER = /\{(\d+)\}/g;
const HAS_PLACEHOLDER = /\{\d+\}/;
const HOST = /^https?:\/\/[^/]+/i;
const BODY_PARTS = new Set(['body', 'form']);
const URL_PARTS = new Set(['route', 'query']);

/**
 * One path from the front end through the API to where the server leaves the data, or back: a traced flow that makes
 * an HTTP request joined with a traced flow of the entry function of the same codebase that serves it.
 * @typedef {object} CrossFlow
 * @property {'out'|'in'} direction out when the request carries data to the entry, in when the entry's response
 *   comes back to the request
 * @property {string|null} verb the HTTP method, as the entry's route or else the request tells
 * @property {string} endpoint the route both sides name, normalized
 * @property {{function: string, file: string, verb: string|null, path: string}} entry the entry function that serves it
 * @property {object} source where the data enters, on the side it starts on
 * @property {{op: string, confidence: string}[]} ops what is done to it on both sides, in order, repeats in a row
 *   collapsed
 * @property {object} sink where it leaves, on the side it ends on
 * @property {'one'|'many'|null} cardinality
 * @property {string[]} identity the strong identity keys of both sides
 * @property {object[]} via the functions it passes through on both sides, in order
 * @property {boolean} resolved whether both sides pass only linked calls
 * @property {boolean} weak whether a call on either side was linked only by name
 */

/**
 * A URL template with each {i} written out as what a call hands parameter i of the function it calls: the string it
 * is handed there, with the caller's own parameters as {j} and plain-text constants written out, or the parameter's
 * default when the call hands nothing there, or else :p.
 * @param {object} state
 * @param {string} template
 * @param {import('../core').CallFact} fact the call
 * @param {object} from the function the call is made in
 * @param {object} to the function it calls
 * @returns {string}
 */
function filledBy(state, template, fact, from, to) {
  const params = from.params.map((param) => param.name);
  const defaults = fillArguments(to.params, []);
  return template.replace(PLACEHOLDER, (match, index) => {
    const at = Number(index);
    const name = to.params[at] ? to.params[at].name : null;
    const arg = fact.args.find((item) => (item.keyword ? item.keyword === name : item.index === at));
    if (!arg) return typeof defaults[at] === 'string' ? defaults[at] : ':p';
    const held = heldString(arg, fact, from, bindersIn(state, from), state.context, state.modules);
    if (held.parts) return locatorText(held.parts, params) || ':p';
    const own = arg.ref ? params.indexOf(arg.ref) : -1;
    return own >= 0 ? `{${own}}` : ':p';
  });
}

/**
 * The calls a function makes to another one.
 * @param {object} state
 * @param {object} from
 * @param {object} to
 * @returns {import('../core').CallFact[]}
 */
function callsInto(state, from, to) {
  return from.calls.filter((fact) => {
    const link = state.context.links.at(from.file, placeKey(fact.call));
    return Boolean(link) && link.targets.some((target) => target.key === to.key);
  });
}

/**
 * The URL and HTTP method of a request, with each {i} filled in by the callers on a traced flow's way: the step that
 * called the function of a step is the one before it, or, for data a function returns, the one after it. Every call
 * the caller makes to that function has to give the same URL. The method is the request's own, or else the first one
 * a caller hands in an options object, like { method: 'POST' }. A host in front of the path is cut off. A {i} left
 * when the way has no more callers is one value in the path, :p, like id in `/orders/${id}`; null when it would go on
 * with the path, as continuesPath tells, or when the calls of one caller give different URLs.
 * @param {object} state
 * @param {{template: string, method: string|null}} start
 * @param {object[]} via the traced flow's steps
 * @param {number} index the step the template belongs to
 * @param {boolean} incoming whether the data comes back from the request
 * @returns {{endpoint: string, verb: string|null}|null}
 */
function filledRequest(state, start, via, index, incoming) {
  let { template, method } = start;
  for (let at = index; HAS_PLACEHOLDER.test(template);) {
    const caller = incoming ? (via[at].returns && at + 1 < via.length ? at + 1 : -1) : (at > 0 && !via[at - 1].returns ? at - 1 : -1);
    const from = caller >= 0 ? state.raw.get(via[caller].key) : null;
    const sites = from ? callsInto(state, from, state.raw.get(via[at].key)) : [];
    const texts = new Set(sites.map((fact) => filledBy(state, template, fact, from, state.raw.get(via[at].key))));
    if (!texts.size && !continuesPath(template)) break;
    if (texts.size !== 1) return null;
    method = method || sites.map((fact) => givenMethod(fact.args)).find(Boolean) || null;
    [template] = [...texts];
    at = caller;
  }
  return { endpoint: endpointPath(template.replace(HOST, '')), verb: method ? String(method).toUpperCase() : null };
}

/**
 * The HTTP request calls written in a function, those of the functions nested in it included, since a function's
 * flows follow its data into them, like a submit handler in a component that posts the component's state.
 * @param {object} state
 * @param {object} fn a function of the consistency input
 * @returns {object[]}
 */
function requestsIn(state, fn) {
  const places = new Set(fn.calls.map((fact) => placeKey(fact.call)));
  return state.requests.filter((call) => call.file === fn.file && places.has(placeKey(call)));
}

/**
 * The HTTP request call of a function on a port at the place a flow names: the one on the line, or else the nearest
 * one after it, since a chain like fetch(url).then(...) is kept by its last call.
 * @param {object} state
 * @param {string} key
 * @param {string} port
 * @param {number} line
 * @returns {object|null}
 */
function requestAt(state, key, port, line) {
  const lineOf = (call) => state.parts.get(call.file).lineAt(call.pos);
  const found = requestsIn(state, state.raw.get(key)).filter((call) => call.port === port && lineOf(call) >= line);
  return found.sort((a, b) => lineOf(a) - lineOf(b))[0] || null;
}

/**
 * The HTTP request a traced flow makes, and which way its data goes: in, for a flow that starts at what a request
 * gives back; out, for one that leaves as what a request sends, which is the request's body, or for one handed to a
 * function of the codebase that makes one request, where the data is part of the URL when that function puts the
 * parameter it is handed into the URL, and the body otherwise.
 * @param {object} state
 * @param {import('./trace').TracedFlow} flow
 * @returns {{direction: 'out'|'in', endpoint: string, verb: string|null, part: 'url'|'body'|null}|null}
 */
function requestOf(state, flow) {
  const { source, sink, via } = flow;
  const last = via.length - 1;
  if (source.port && source.kind === 'net.in') {
    const call = requestAt(state, via[0].key, source.port, source.line);
    const filled = call ? filledRequest(state, call, via, 0, true) : null;
    return filled ? { direction: 'in', part: null, ...filled } : null;
  }
  if (sink.port && sink.kind === 'net.out') {
    const call = requestAt(state, via[last].key, sink.port, sink.line);
    const filled = call ? filledRequest(state, call, via, last, false) : null;
    return filled ? { direction: 'out', part: 'body', ...filled } : null;
  }
  const link = sink.kind === 'call' && sink.site ? state.context.links.at(sink.file, sink.site) : null;
  const target = link && link.targets.length === 1 ? state.raw.get(link.targets[0].key) : null;
  const calls = target ? requestsIn(state, target) : [];
  if (new Set(calls.map((call) => call.template)).size !== 1) return null;
  const from = state.raw.get(via[last].key);
  const fact = from.calls.find((item) => placeKey(item.call) === sink.site);
  if (!fact) return null;
  const param = sink.keyword ? target.params.findIndex((item) => item.name === sink.keyword) : sink.argIndex;
  const start = { template: filledBy(state, calls[0].template, fact, from, target), method: calls[0].method || givenMethod(fact.args) };
  const filled = filledRequest(state, start, via, last, false);
  return filled ? { direction: 'out', part: calls[0].template.includes(`{${param}}`) ? 'url' : 'body', ...filled } : null;
}

/**
 * The entry functions that serve a request: those whose route is its URL and whose verb is its method, or any, when
 * either is not told. A request whose method is not told goes to the one entry of its URL, or, of several, to the one
 * GET when it reads or puts its data into the URL, or the one other verb when it sends a body.
 * @param {Map<string, object[]>} routes entry functions by route
 * @param {{direction: string, endpoint: string, verb: string|null, part: string|null}} request
 * @returns {object[]}
 */
function servingEntries(routes, request) {
  const fitting = (routes.get(request.endpoint) || []).filter((record) => !request.verb || record.entry.verb === null || record.entry.verb === request.verb);
  if (request.verb || fitting.length <= 1) return fitting;
  const reads = request.direction === 'in' || request.part === 'url';
  const preferred = fitting.filter((record) => (record.entry.verb === GET) === reads);
  return preferred.length === 1 ? preferred : [];
}

/**
 * Whether a flow of an entry starts at the part of the request a client puts its data in: the body or a form for data
 * sent as the body, the route or query for data put into the URL; any part when either side does not tell.
 * @param {import('./trace').TracedFlow} flow
 * @param {string|null} part
 * @returns {boolean}
 */
function samePart(flow, part) {
  if (!part || !flow.source.part) return true;
  return (part === 'body' ? BODY_PARTS : URL_PARTS).has(flow.source.part);
}

/**
 * The traced flows of each entry function: those that start at the request it is given (inputs) and those that leave
 * as its response (responses), by the function's key.
 * @param {import('./trace').TracedFlow[]} traced
 * @param {object[]} entries
 * @returns {Map<string, {inputs: object[], responses: object[]}>}
 */
function servedFlows(traced, entries) {
  const byEntry = new Map(entries.map((record) => [record.key, { inputs: [], responses: [] }]));
  for (const flow of traced) {
    const first = byEntry.get(flow.via[0].key);
    const last = byEntry.get(flow.via[flow.via.length - 1].key);
    if (first && flow.source.kind.startsWith('external')) first.inputs.push(flow);
    if (last && flow.sink.kind === 'response') last.responses.push(flow);
  }
  return byEntry;
}

/**
 * Two traced flows as one cross-stack flow, the first one's data going on as the second one's.
 * @param {{direction: string, endpoint: string, verb: string|null}} request
 * @param {object} record the entry function
 * @param {import('./trace').TracedFlow} first
 * @param {import('./trace').TracedFlow} second
 * @returns {CrossFlow}
 */
function crossFlow(request, record, first, second) {
  return {
    direction: request.direction,
    verb: record.entry.verb || request.verb,
    endpoint: request.endpoint,
    entry: { function: record.name, file: record.file, verb: record.entry.verb, path: record.entry.path },
    source: first.source,
    ops: collapsed([...first.ops, ...second.ops]),
    sink: second.sink,
    cardinality: first.cardinality || second.cardinality,
    identity: [...new Set([...first.identity, ...second.identity])],
    via: [...first.via, ...second.via],
    resolved: first.resolved && second.resolved,
    weak: first.weak || second.weak,
  };
}

/**
 * Joins the HTTP requests of a codebase to the routes it serves, so one path runs from the front end through the API
 * to the store, or back. A request's URL is filled in by the callers on its traced flow's way, with plain-text
 * constants written out, as filledRequest tells; it joins an entry function whose route, with the literal prefixes the
 * route is mounted under, is the same, as servingEntries tells. Data a request sends goes on as each flow of the entry
 * that starts at the same part of the request; data a request gets back comes from each flow that leaves the entry as
 * its response. Any language can be on either side. Nothing is joined when the codebase serves no route or makes no
 * request, or when a URL is not literal all the way. A joined request flow that names no endpoint itself, like one
 * through a shared request helper whose URL its callers fill in, is given the endpoint key of the route it joins, so
 * the rules that compare one data identity see it; the two sides are still compared apart.
 * @param {{records: object[], traced: import('./trace').TracedFlow[], portCalls: object[], parts: object[],
 *   context: object, raw: Map<string, object>}} input records are the functions of buildFlows, raw the functions of the
 *   consistency input, by key
 * @returns {{crossStack: CrossFlow[], traced: import('./trace').TracedFlow[]}} traced is the traced flows with those
 *   endpoint keys
 */
function joinStacks({ records, traced, portCalls, parts, context, raw }) {
  const entries = records.filter((record) => record.entry);
  const requests = portCalls.filter((call) => call.class === 'http' && call.template);
  if (!entries.length || !requests.length) return { crossStack: [], traced };
  const routes = new Map();
  for (const record of entries) routes.set(record.entry.path, [...(routes.get(record.entry.path) || []), record]);
  const state = { context, raw, requests, parts: new Map(parts.map((part) => [part.file, part])), modules: moduleIndex(context), binders: new Map() };
  const joins = traced.map((flow) => {
    const request = requestOf(state, flow);
    const serving = request ? servingEntries(routes, request) : [];
    const key = `endpoint:${request ? request.endpoint : ''}`;
    const named = serving.length && !flow.identity.some((item) => item.startsWith('endpoint:')) ? { ...flow, identity: [...flow.identity, key] } : flow;
    return { flow: named, request, serving };
  });
  const identified = joins.map((item) => item.flow);
  const served = servedFlows(identified, entries);
  const crossStack = [];
  for (const { flow, request, serving } of joins) {
    for (const record of serving) {
      const { inputs, responses } = served.get(record.key);
      if (request.direction === 'out') for (const input of inputs.filter((item) => item !== flow && samePart(item, request.part))) crossStack.push(crossFlow(request, record, flow, input));
      else for (const response of responses.filter((item) => item !== flow)) crossStack.push(crossFlow(request, record, response, flow));
    }
  }
  return { crossStack, traced: identified };
}

module.exports = { joinStacks };
