const { languageName, languageOf } = require('../extract');
const { commonSteps } = require('../sequence');
const { isErrorOp } = require('./taxonomy');
const { words, saysAuth, stemOf, buildIdentities, readType } = require('./identity');

const SAME_AS = { TYPE_CHECK: 'VALIDATE' };
const FAILING = ['CRASH', 'SWALLOW'];
const HANDLING = ['HANDLE', 'PROPAGATE', 'CONVERT'];
const DRIFT_STEPS = ['VALIDATE', 'AUTHORIZE', 'MAP', 'TRANSACTION'];
const EDGE_OPS = ['NULL_GUARD', 'MAP', 'PARSE'];
const EDGE_STEPS = { awaited: 'await', 'result unwrapped': 'unwrap' };
const STRONG_KEY = /^(type|store|endpoint):/;
const OPEN_WORDS = new Set(['anonymous']);
const SYNONYMS = { error: ['error', 'message', 'detail', 'error_message'], items: ['items', 'data', 'results', 'records'], total: ['total', 'count', 'total_count'] };
const MIN_SYNONYM_OBJECTS = 8;
const TIME_WORDS = ['at', 'on', 'date', 'time', 'timestamp', 'utc', 'dt', 'when'];
const TIME_ENDS = ['at', 'on'];
const ID_WORDS = ['id', 'uuid', 'guid'];
const MIN_SIBLING_FIELDS = 3;
const IDEAS = [
  ['created timestamp', (list, stem) => timestamp(list, ['created', 'creation'], stem)],
  ['updated timestamp', (list, stem) => timestamp(list, ['updated', 'modified', 'modification'], stem)],
  ['deleted timestamp', (list, stem) => timestamp(list, ['deleted', 'deletion'], stem)],
  ['loading flag', (list) => list.some((word) => ['loading', 'fetching', 'pending', 'busy', 'saving', 'submitting'].includes(word))],
  ['error', (list) => list.some((word) => ['error', 'errors', 'failure', 'err'].includes(word))],
  ['id', (list, stem) => (list.length === 1 && ID_WORDS.includes(list[0])) || (list.length === 2 && list[0] === stem && list[1] === 'id')],
  ['total count', (list) => SYNONYMS.total.includes(list.join('_'))],
  ['word that ends a time', (list) => list.length > 1 && TIME_ENDS.includes(list[list.length - 1]), (field) => words(field).pop()],
];
const TIME_IDEAS = new Set(['created timestamp', 'updated timestamp', 'deleted timestamp', 'word that ends a time']);
const SYNONYM_IDEAS = new Set(['total count']);
const WRAPPING = new Set(['HANDLE', 'PROPAGATE', 'CONVERT', 'SWALLOW', 'CRASH', 'TRANSACTION']);
const UNORDERED = new Set(['MAP|SORT', 'FILTER|MAP']);
const STEPS = new Set(['VALIDATE', 'MAP', 'NULL_GUARD', 'PAGINATE', 'FILTER', 'TRANSACTION', 'HANDLE', 'PROPAGATE', 'CONVERT']);
const LIST_STEPS = new Set(['PAGINATE', 'FILTER']);
const GATED_MISSING = new Set(['VALIDATE', 'TRANSACTION']);
const REVIEWED_EXTRA = new Set(['SQL']);
const OPEN_SOURCES = new Set(['callee', 'param']);
const NO_SINKS = new Set(['call']);
const QUIET_SINKS = new Set(['return', 'log']);
const QUIET_ENDS = new Set(['error', 'log']);
const LEVELS = {
  'missing-step': 'gate',
  'extra-step': 'gate',
  'step-order': 'gate',
  'layer-skip': 'review',
  'edge-handling': 'review',
  'conditional-step': 'gate',
  'drifted-copy': 'gate',
  'split-convention': 'review',
  'same-data-different-route': 'review',
  'data-owner': 'review',
  'shape-drift': 'review',
  'field-vocabulary': 'review',
  'missing-authorization': 'review',
};
const FALSY = new Set(['false', 'False', 'null', 'None', 'undefined', 'nil']);
const TRUTHY = new Set(['true', 'True']);
const EXAMPLES = 3;

/**
 * The name an operation is compared under: TYPE_CHECK counts as VALIDATE.
 * @param {string} op
 * @returns {string}
 */
function canonical(op) {
  return SAME_AS[op] || op;
}

/**
 * Whether a literal argument, as a caller writes it, turns off an operation done only under a test of the parameter
 * it is given to: a false or null literal for an operation done when the parameter is truthy, or a true literal for one
 * done when it is falsy.
 * @param {{param: number, truthy?: boolean}} condition
 * @param {{value: string}} literal
 * @returns {boolean}
 */
function turnsOff(condition, literal) {
  if (condition.truthy === true) return FALSY.has(literal.value);
  if (condition.truthy === false) return TRUTHY.has(literal.value);
  return false;
}

/**
 * The operations of a flow that the call into a function leaves out: for each operation the function does only under
 * a test of a parameter, the caller's literal argument for that parameter, by place or by keyword, turns it off.
 * @param {object} flow
 * @param {Map<string, object>} records
 * @returns {{op: string, hop: number}[]}
 */
function skippedOps(flow, records) {
  const skipped = [];
  flow.via.forEach((hop, index) => {
    const caller = index > 0 ? flow.via[index - 1] : null;
    if (!hop.conditions || !caller || !caller.literals) return;
    const params = records.has(hop.key) ? records.get(hop.key).summary.params : [];
    for (const condition of hop.conditions) {
      const name = params[condition.param] ? params[condition.param].name : null;
      const literal = caller.literals.find((item) => (item.keyword ? item.keyword === name : item.index === condition.param));
      if (literal && turnsOff(condition, literal)) skipped.push({ op: canonical(condition.op), hop: index });
    }
  });
  return skipped;
}

/**
 * The function a flow is compared and reported at: the first entry function it passes through, or else the function
 * that calls the others, like a job that reads the store and hands the rows to a shared sender, never a shared helper
 * the data is handed to or comes back from.
 * @param {object} flow
 * @param {Map<string, object>} records
 * @returns {{index: number, key: string, id: string, function: string, file: string, line: number,
 *   entry: object|null}} id is the function's id of buildFlows, which holds across two versions of the code
 */
function anchorOf(flow, records) {
  const found = flow.via.findIndex((hop) => records.has(hop.key) && records.get(hop.key).entry);
  const index = found >= 0 ? found : flow.outer;
  const hop = flow.via[index];
  const record = records.get(hop.key);
  return { index, key: hop.key, id: record ? record.id : hop.key, function: hop.function, file: hop.file, line: hop.line, entry: record ? record.entry : null };
}

/**
 * The step of a flow where it crosses the process edge: the function that makes the port call it leaves by, or else
 * the one that makes the port call it enters by; null for a flow with no port call.
 * @param {object} flow
 * @returns {object|null}
 */
function portHopOf(flow) {
  if (flow.sink.port) return flow.via[flow.via.length - 1];
  if (flow.source.port) return flow.via[0];
  return null;
}

/**
 * Whether a traced flow is one the comparison reads: it starts where data enters, at a source the code shows for
 * certain rather than at the result of a call or a parameter.
 * @param {object} flow
 * @returns {boolean}
 */
function isCandidate(flow) {
  return !OPEN_SOURCES.has(flow.source.kind) && flow.source.certain !== false;
}

/**
 * Whether a resolved candidate flow is grouped: it leaves at a sink the code shows for certain, other than a call that
 * does nothing with it, and a flow that only reaches a return or a log does something to the data on the way.
 * @param {object} flow
 * @returns {boolean}
 */
function isGrouped(flow) {
  if (flow.sink.certain === false || NO_SINKS.has(flow.sink.kind)) return false;
  return !(QUIET_SINKS.has(flow.sink.kind) && !flow.ops.length);
}

/**
 * Whether a resolved candidate flow reads from a port and only reaches a return or a log, with nothing done to it on
 * the way, like a client function that returns what an HTTP call gives back. It is not grouped by kind, but it is a
 * call on the port, so edge-handling compares how it treats what comes back.
 * @param {object} flow
 * @returns {boolean}
 */
function isQuietRead(flow) {
  return Boolean(flow.source.port) && flow.sink.certain !== false && QUIET_SINKS.has(flow.sink.kind) && !flow.ops.length;
}

/**
 * The facts of one flow the comparison reads: where it is compared, where that function runs (side) and the kind of
 * work it runs under (start: request, task, handler or ui, as buildFlows tells), whether that
 * function is where work starts (starts: an entry a route binds, a function that puts data into markup or is written
 * inside one, or a root of
 * the calls in a file the codebase loads, as buildFlows tells), whether it is in the layer work starts in (layer: one
 * of those, or a function reached only by its name handed to a call, like a store action another dispatches), whether
 * it is part of a script a tool runs (script: a
 * function in a file nothing loads that is neither an entry nor puts data into markup, like a migration), the
 * operations it does under their compared names, each once, in the order it first does them, leaving out a null guard
 * done after a step that put the value into a field of another value, which checks that value instead, which of them a
 * name alone says and which the code shows for certain, the function that does each,
 * the operations a caller turns off, where it crosses the process edge and whether that is in the function it is
 * compared at, whether it is left out of the comparison, whether it passes other ignored code, and what is written
 * around the function it is compared at that can say who may call it (marks). A flow is left out,
 * with the reason of the ignore comment, when the function it is compared at or the one that makes its port call is
 * ignored, or when it carries a record type an ignore comment covers.
 * @param {object} flow
 * @param {Map<string, object>} records
 * @param {Map<string, string|null>} ignoredData identity keys of ignored record types, with each one's reason
 * @returns {object}
 */
function itemOf(flow, records, ignoredData) {
  const skipped = skippedOps(flow, records);
  const present = new Set();
  const nestedAt = flow.via.findIndex((hop) => hop.nested);
  flow.via.forEach((hop, index) => {
    const container = nestedAt >= 0 && index > nestedAt;
    for (const op of hop.ops) if (!skipped.some((item) => item.hop === index && item.op === canonical(op)) && !(container && op === 'NULL_GUARD')) present.add(canonical(op));
  });
  const ops = [...new Set(flow.ops.map((item) => canonical(item.op)))].filter((op) => present.has(op));
  const certain = new Set(flow.ops.filter((item) => item.confidence === 'certain').map((item) => canonical(item.op)));
  const by = new Map();
  for (const op of present) {
    const named = flow.ops.find((item) => canonical(item.op) === op && item.by);
    const hop = flow.via.find((step) => step.ops.some((name) => canonical(name) === op));
    by.set(op, named ? named.by : hop ? hop.function : null);
  }
  const anchor = anchorOf(flow, records);
  const portHop = portHopOf(flow);
  const portEnd = flow.sink.port ? flow.sink : flow.source.port ? flow.source : null;
  const ignored = (hop) => Boolean(hop && records.has(hop.key) && records.get(hop.key).ignored);
  const anchorHop = flow.via[anchor.index];
  const leftAt = [anchorHop, portHop].find(ignored);
  const data = flow.identity.find((key) => ignoredData.has(key));
  const record = records.get(anchor.key);
  return {
    flow,
    language: languageName(anchor.file),
    side: record ? record.side || null : null,
    start: record ? record.start || null : null,
    starts:Boolean(anchor.entry) || Boolean(record && (record.root || record.presents)),
    layer: Boolean(anchor.entry) || Boolean(record && (record.root || record.dispatched || record.presents)),
    script: !anchor.entry && Boolean(record && record.script && !record.presents),
    anchor,
    ops,
    present,
    certain,
    by,
    skipped,
    port: portEnd ? portEnd.port : null,
    portCertain: Boolean(portEnd && portEnd.certain !== false),
    store: Boolean(portEnd && portEnd.kind.startsWith('store.')),
    sql: Boolean(portEnd && portEnd.sql),
    direct: portHop ? portHop.key === anchor.key : null,
    portFunction: portHop ? portHop.function : null,
    marks: records.has(anchor.key) ? records.get(anchor.key).marks || [] : [],
    left: leftAt ? { reason: records.get(leftAt.key).ignoreReason } : data ? { reason: ignoredData.get(data) } : null,
    passesIgnored: flow.via.some((hop) => hop !== anchorHop && hop !== portHop && ignored(hop)),
  };
}

/**
 * The kind of a flow, which makes its main group: where it enters, where it leaves and how many records it holds,
 * like "external.body -> store.write.create (one)".
 * @param {object} flow
 * @returns {string}
 */
function kindOf(flow) {
  return `${flow.source.kind} -> ${flow.sink.kind}${flow.cardinality ? ` (${flow.cardinality})` : ''}`;
}

/**
 * Items gathered into groups by a key; items of different languages stay apart unless crossLanguage is set, and items
 * compared at functions that run on different sides, client and server, always stay apart, as do those whose side
 * cannot be told.
 * @param {object[]} items
 * @param {(item: object) => string|null} keyOf
 * @param {object} options
 * @returns {{key: string, language: string, side: string|null, items: object[]}[]}
 */
function groupBy(items, keyOf, options) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const language = options.crossLanguage ? '' : item.language;
    const id = groupId(language, item.side, key);
    if (!groups.has(id)) groups.set(id, { key, language, side: item.side, items: [] });
    groups.get(id).items.push(item);
  }
  return [...groups.values()];
}

/**
 * What tells one group from another: its language, side and key.
 * @param {string} language
 * @param {string|null} side
 * @param {string} key
 * @returns {string}
 */
function groupId(language, side, key) {
  return `${language}\n${side || ''}\n${key}`;
}

/**
 * Where a group's flows are compared, as a report names it: its language and side, like
 * "JavaScript/TypeScript, client side".
 * @param {{language: string, side?: string|null}} group
 * @returns {string}
 */
function groupWhere(group) {
  return [group.language, group.side ? `${group.side} side` : ''].filter(Boolean).join(', ');
}

/**
 * Groups with the items left out of the comparison that share each one's key, language and side, as left; they are judged
 * against a group's usual way but never count in it.
 * @param {{key: string, language: string, items: object[]}[]} groups
 * @param {object[]} left
 * @param {(item: object) => string|null} keyOf
 * @param {object} options
 * @returns {{key: string, language: string, items: object[], left: object[]}[]}
 */
function withLeft(groups, left, keyOf, options) {
  const byId = new Map(groupBy(left, keyOf, options).map((group) => [groupId(group.language, group.side, group.key), group.items]));
  return groups.map((group) => ({ ...group, left: byId.get(groupId(group.language, group.side, group.key)) || [] }));
}

/**
 * Whether a group is large and spread enough to have a usual way: at least minGroup flows from at least minFunctions
 * functions in at least minFiles files.
 * @param {{items: object[]}} group
 * @param {object} options
 * @returns {boolean}
 */
function isJudged(group, options) {
  const functions = new Set(group.items.map((item) => item.anchor.key));
  const files = new Set(group.items.map((item) => item.anchor.file));
  return group.items.length >= options.minGroup && functions.size >= options.minFunctions && files.size >= options.minFiles;
}

/**
 * The most common sequence of a group's usual operations, read from each flow's operations with the others left out;
 * the longer and then the first in text order on a tie.
 * @param {object[]} items
 * @param {Set<string>} usual
 * @returns {string[]}
 */
function dominantSequence(items, usual) {
  const counts = new Map();
  for (const item of items) {
    const text = item.ops.filter((op) => usual.has(op)).join('>');
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].split('>').length - a[0].split('>').length || (a[0] < b[0] ? -1 : 1));
  return best && best[0] ? best[0].split('>') : [];
}

/**
 * How many items of a list pass a test.
 * @param {object[]} items
 * @param {(item: object) => boolean} test
 * @returns {number}
 */
function countOf(items, test) {
  return items.filter(test).length;
}

/**
 * Whether two operations are a pair whose order is compared: neither wraps a call rather than working on the value
 * (error handling, transactions), neither is LOG, and the pair is not one whose order does not matter, like MAP and
 * SORT.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function ordered(a, b) {
  if (WRAPPING.has(a) || WRAPPING.has(b) || a === 'LOG' || b === 'LOG') return false;
  return !UNORDERED.has([a, b].sort().join('|'));
}

/**
 * The usual order of a group's usual operations: each pair a before b that at least orderShare of the flows doing both
 * do in that order.
 * @param {object[]} items
 * @param {string[]} usual
 * @param {object} options
 * @returns {{first: string, then: string, share: number, both: number}[]}
 */
function usualOrder(items, usual, options) {
  const pairs = [];
  for (const a of usual) {
    for (const b of usual) {
      if (a >= b || !ordered(a, b)) continue;
      const both = items.filter((item) => item.present.has(a) && item.present.has(b));
      const first = countOf(both, (item) => item.ops.indexOf(a) < item.ops.indexOf(b));
      if (!both.length) continue;
      if (first / both.length >= options.orderShare) pairs.push({ first: a, then: b, share: first, both: both.length });
      else if ((both.length - first) / both.length >= options.orderShare) pairs.push({ first: b, then: a, share: both.length - first, both: both.length });
    }
  }
  return pairs;
}

/**
 * The value most items give, the first seen on a tie; null when none gives one.
 * @param {(string|null)[]} values
 * @returns {string|null}
 */
function mostCommon(values) {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
  let best = null;
  for (const [value, count] of counts) if (best === null || count > counts.get(best)) best = value;
  return best;
}

/**
 * Where an item is compared, as a place a report names.
 * @param {object} item
 * @returns {{function: string, file: string, line: number}}
 */
function placeOf(item) {
  return { function: item.anchor.function, file: item.anchor.file, line: item.anchor.line };
}

/**
 * The statistics and usual way of one group: how many flows do each operation, which operations are usual and in what
 * order, the function most flows use for each usual operation, where flows that start at an entry usually cross the
 * process edge, the most common sequence and its shortest flow, and the dimensions split between two ways.
 * @param {{key: string, language: string, items: object[]}} group
 * @param {object} options
 * @returns {object}
 */
function statsOf(group, options) {
  const { items } = group;
  const n = items.length;
  const counts = new Map();
  const certainCounts = new Map();
  for (const item of items) {
    for (const op of item.present) {
      counts.set(op, (counts.get(op) || 0) + 1);
      if (item.certain.has(op)) certainCounts.set(op, (certainCounts.get(op) || 0) + 1);
    }
  }
  const common = new Set([...counts.keys()].filter((op) => counts.get(op) / n >= options.usualShare));
  const sequence = dominantSequence(items, common);
  const rank = (op) => (sequence.includes(op) ? sequence.indexOf(op) : sequence.length);
  const usual = [...common].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
  const by = Object.fromEntries(usual.map((op) => [op, mostCommon(items.map((item) => item.by.get(op)))]));
  const routed = items.filter((item) => item.starts && item.direct !== null);
  const indirect = routed.filter((item) => !item.direct);
  const stores = items.filter((item) => item.store);
  const exemplar = items.filter((item) => item.ops.filter((op) => common.has(op)).join('>') === sequence.join('>')).sort((a, b) => a.flow.via.length - b.flow.via.length || a.ops.length - b.ops.length)[0];
  const split = (share) => share > 1 - options.usualShare && share < options.usualShare;
  const splits = [...counts.keys()].filter((op) => split(counts.get(op) / n)).sort().map((op) => ({ dimension: op, with: counts.get(op), without: n - counts.get(op) }));
  if (routed.length && split(indirect.length / routed.length)) splits.push({ dimension: 'port call in another function', with: indirect.length, without: routed.length - indirect.length });
  if (stores.length && split(countOf(stores, (item) => item.sql) / stores.length)) splits.push({ dimension: 'SQL text', with: countOf(stores, (item) => item.sql), without: stores.length - countOf(stores, (item) => item.sql) });
  return {
    n,
    counts,
    certainCounts,
    sequence,
    usual,
    order: usualOrder(items, usual, options),
    by,
    route: routed.length ? { through: indirect.length, flows: routed.length, by: mostCommon(indirect.map((item) => item.portFunction)) } : null,
    exemplar: exemplar ? placeOf(exemplar) : null,
    splits,
  };
}

/**
 * The most flows that may differ from a usual way for it to stay usual: max(2, 20% of the group).
 * @param {number} n
 * @returns {number}
 */
function minorityCap(n) {
  return Math.max(2, n * 0.2);
}

/**
 * The level a rule has, for one operation when given: the config's level for "rule:OP", then for the rule, then the
 * default. missing-step gates by default only for VALIDATE and TRANSACTION, and extra-step for a crash or a swallowed
 * error but not for SQL text.
 * @param {string} rule
 * @param {string|null} op
 * @param {object} options
 * @returns {'gate'|'review'|'off'}
 */
function levelOf(rule, op, options) {
  const rules = options.rules || {};
  if (op && rules[`${rule}:${op}`]) return rules[`${rule}:${op}`];
  if (rules[rule]) return rules[rule];
  if (rule === 'missing-step') return GATED_MISSING.has(op) ? 'gate' : 'review';
  if (rule === 'extra-step' && REVIEWED_EXTRA.has(op)) return 'review';
  return LEVELS[rule];
}

/**
 * A flow's steps as a report lists them: each function it passes through, with what a recognizer calls it, like hook,
 * its place and what is done there.
 * @param {object} flow
 * @returns {string}
 */
function hopsText(flow) {
  return flow.via.map((hop) => `${hop.label ? `${hop.label} ` : ''}${hop.function} (${hop.file}:${hop.line}${hop.ops.length ? `: ${hop.ops.join(' > ')}` : ''})`).join(' > ');
}

/**
 * Where a flow leaves out steps of the usual sequence of its group, as sentences, from the longest run both do in the
 * same order: each usual operation the flow leaves out, with the step of the usual sequence it should come before, or
 * the sink.
 * @param {string[]} own
 * @param {string[]} usual
 * @param {string} sink
 * @returns {{op: string, text: string}[]}
 */
function missingText(own, usual, sink) {
  const kept = new Set(commonSteps(usual, own));
  const out = [];
  usual.forEach((op, index) => {
    if (kept.has(index)) return;
    const next = usual.slice(index + 1).find((later, offset) => kept.has(index + 1 + offset));
    out.push({ op, text: `Missing ${op} before ${next || sink}.` });
  });
  return out;
}

/**
 * Up to three flows of a group that do what a finding's flow does not, one per function, shortest first, each with the
 * function that does the step.
 * @param {object[]} items
 * @param {(item: object) => string|null} byOf the function that does the step in an item
 * @returns {{function: string, file: string, line: number, by: string|null}[]}
 */
function examplesOf(items, byOf) {
  const seen = new Set();
  const out = [];
  for (const item of [...items].sort((a, b) => a.flow.via.length - b.flow.via.length)) {
    if (seen.has(item.anchor.key) || out.length >= EXAMPLES) continue;
    seen.add(item.anchor.key);
    out.push({ ...placeOf(item), by: byOf(item) });
  }
  return out;
}

/**
 * The sentence that names where the usual flows do a step, so the fix is to reuse it.
 * @param {{function: string, file: string, line: number, by: string|null}[]} examples
 * @returns {string|null}
 */
function examplesText(examples) {
  if (!examples.length) return null;
  return `For example ${examples.map((item) => `${item.function} (${item.file}:${item.line})${item.by && item.by !== item.function ? ` through ${item.by}` : ''}`).join(', ')}.`;
}

/**
 * What tells one flow from another across two versions of the code, with no line numbers or counts: the language and
 * key of its group, the data it carries and the id of the function it is compared at.
 * @param {{key: string, language: string}} group
 * @param {object} item
 * @returns {string}
 */
function flowKey(group, item) {
  return [group.language, group.key, item.flow.identity[0] || '', item.anchor.id].join(' | ');
}

/**
 * Whether a flow starts and ends at kinds of place the code shows for what they are, on the main path of the data:
 * it neither starts nor ends at a port whose kind no call shows, like one known only because its calls are awaited,
 * and it does not end only in an error or a log, which is the failure path or a note rather than where the data goes.
 * Flows of those kinds mix unrelated data, so they are not put into groups of a kind.
 * @param {object} flow
 * @returns {boolean}
 */
function placed(flow) {
  return !flow.source.kind.startsWith('port.') && !flow.sink.kind.startsWith('port.') && !QUIET_ENDS.has(flow.sink.kind);
}

/**
 * Whether a flow is placed, as placed tells, and does not start at a value the code holds, like a field, a
 * module-level value or UI state, which can hold data of any origin; what rules find on other flows is listed for
 * review only.
 * @param {object} flow
 * @returns {boolean}
 */
function settled(flow) {
  return placed(flow) && !flow.source.kind.startsWith('held');
}

/**
 * A finding with the facts every rule reports: the rule, its level and how certain it is, the group, where the flow is
 * compared, the data it carries and the boundary it enters by, the flow with its steps, what differs, the usual way
 * with its share and examples, whether an ignore comment suppresses it, with that comment's reason, and the
 * explanation as sentences. key tells the finding from others across two versions of the code: the rule, the flow's
 * key and the operation, with no line numbers; flowKey is the flow's key alone. A finding gates only when its rule's
 * level is gate, what differs is certain and the flow is linked by more than names; with the default level it must
 * also be on a settled flow, as settled tells, while a level the
 * config file sets for the rule or the rule and operation applies to every flow. Otherwise it is for review.
 * @param {string} rule
 * @param {object} item
 * @param {object} group
 * @param {object} stats
 * @param {{op?: string|null, certain: boolean, missing?: string[], extra?: string[], order?: string[], share: string,
 *   examples: object[], says: string[]}} detail
 * @param {object} options
 * @returns {object|null} null when the rule is off
 */
function findingOf(rule, item, group, stats, detail, options) {
  const configured = levelOf(rule, detail.op || null, options);
  if (configured === 'off') return null;
  const { flow, anchor } = item;
  const rules = options.rules || {};
  const chosen = Boolean(rules[rule] || (detail.op && rules[`${rule}:${detail.op}`]));
  const level = configured === 'gate' && detail.certain && !flow.weak && (chosen || settled(flow)) ? 'gate' : 'review';
  const boundary = anchor.entry ? `${anchor.entry.verb || 'ANY'} ${anchor.entry.path}` : null;
  const end = (point) => ({ kind: point.kind, function: point.function, file: point.file, line: point.line });
  const text = [
    `${group.key}: ${stats.n} flows compared${groupWhere(group) ? ` (${groupWhere(group)})` : ''}.`,
    ...(flow.identity.length || boundary ? [`Data: ${[flow.identity[0], boundary].filter(Boolean).join(' at ')}.`] : []),
    `This flow: ${hopsText(flow)}.`,
    ...detail.says,
    ...[examplesText(detail.examples)].filter(Boolean),
  ];
  const own = flowKey(group, item);
  return {
    key: [rule, own, detail.op || ''].join(' | '),
    flowKey: own,
    rule,
    level,
    confidence: detail.certain ? 'certain' : 'heuristic',
    group: group.key,
    language: group.language,
    side: group.side || null,
    ...placeOf(item),
    data: { identity: flow.identity[0] || null, boundary },
    flow: { source: end(flow.source), ops: item.ops, sink: end(flow.sink), via: flow.via.map((hop) => ({ key: hop.key, function: hop.function, file: hop.file, line: hop.line, ops: hop.ops })) },
    missing: detail.missing || [],
    extra: detail.extra || [],
    order: detail.order || [],
    usual: { share: detail.share, examples: detail.examples },
    weak: Boolean(flow.weak),
    suppressed: item.left,
    text,
  };
}

/**
 * Whether a missing step is covered out of view: the config assumes it for the flow's source kind, or, for
 * authorization assumed for outside input, the flow is compared at an entry, which every request reaches from outside;
 * or the flow passes ignored code, which may do it.
 * @param {object} item
 * @param {string} op
 * @param {object} options
 * @returns {boolean}
 */
function cleared(item, op, options) {
  const kinds = (options.assume && options.assume[op]) || [];
  const source = item.flow.source.kind;
  const requested = op === 'AUTHORIZE' && Boolean(item.anchor.entry) && kinds.includes('external');
  return requested || kinds.some((kind) => source === kind || source.startsWith(`${kind}.`)) || item.passesIgnored;
}

/**
 * Whether an item has an error operation, which is a way of treating an error other than leaving it out.
 * @param {object} item
 * @returns {boolean}
 */
function handlesErrors(item) {
  return [...item.present].some(isErrorOp);
}

/**
 * Whether a flow leaves the process at its sink: a response, or a port call that writes, like a store write or an
 * outgoing request.
 * @param {object} flow
 * @returns {boolean}
 */
function leavesProcess(flow) {
  return flow.sink.kind === 'response' || Boolean(flow.sink.port);
}

/**
 * Whether a flow uses the value it started with as itself: it does not put it into a field of another value before it
 * reads a field or calls a method of it, since a missing record kept in a field, like a related record that may be
 * none, stays a missing value there rather than breaking the flow.
 * @param {object} flow
 * @returns {boolean}
 */
function usedItself(flow) {
  for (const hop of flow.via) {
    if (hop.reads) return true;
    if (hop.nested) return false;
  }
  return true;
}

/**
 * Whether the read a flow starts at is made inside a try whose handler handles the failure, in the function that makes
 * the port call or in one it hands what it read back to, so a missing or broken value that breaks a later use there
 * is handled.
 * @param {object} flow
 * @returns {boolean}
 */
function caught(flow) {
  return flow.ops.some((op) => op.edge === 'source' && canonical(op.op) === 'HANDLE');
}

/**
 * Whether a step is one a flow of a kind can be expected to do, from what the step is for: validation for data that
 * comes from outside the process, a request or what an HTTP call gives back; projection for data that leaves the
 * process, since inside it a value is shaped by what each use needs, but not for a record written back to the port it
 * was read from, like a row read and then deleted or updated, which does not leave, for a value put into a record the
 * code got from outside its own making on the way (into), like comment.data = data on a row read, which leaves as
 * part of that record, but still for one put into a value made fresh, like a literal or a new instance, or for request input that goes
 * back out in the response, which is no stored record to project; a null guard for a read of a port known to give
 * one record, which can find nothing, when the flow uses the record itself, as usedItself tells, unless the key it reads
 * by comes from inside the code (keyFrom, as buildFlows tells), like the id of a record a caller already holds, which
 * the read finds again, or the read is made inside a try whose handler handles the failure, as caught tells; paging
 * and filtering for a read of many records; error handling only in a language whose failures go up by themselves, since
 * where a failure is a value, like a Rust Result, the compiler makes every caller do something with it, so a flow that
 * shows no error handling there either cannot fail or deals with it in a way read as a guard; a transaction and the
 * rest for any flow. A null guard, paging or filtering is not expected of a flow that only hands what it read back to
 * code out of view, since that code can still do it.
 * @param {string} op
 * @param {object} flow
 * @returns {boolean}
 */
function expected(op, flow) {
  const open = flow.sink.kind === 'return';
  if (HANDLING.includes(op)) return !languageOf(flow.source.file).vocab.errorValues;
  if (op === 'VALIDATE') return flow.source.kind.startsWith('external') || flow.source.kind === 'net.in';
  if (op === 'MAP') return leavesProcess(flow) && !(flow.source.port && flow.sink.port === flow.source.port) && !(flow.via || []).some((hop) => hop.into) && !(flow.source.kind.startsWith('external') && flow.sink.kind === 'response');
  if (op === 'NULL_GUARD') return Boolean(flow.source.port) && flow.cardinality === 'one' && !open && usedItself(flow) && flow.keyFrom !== 'inside' && !caught(flow);
  if (LIST_STEPS.has(op)) return flow.cardinality === 'many' && !open;
  return true;
}

/**
 * The missing-step and conditional-step findings of a judged group: for each usual step flows of the group can be
 * expected to do, as expected tells (validation, a null guard, projection, error handling, a transaction, and paging of
 * a many-record read), the flows expected to do it that leave it out, when they are at most the minority cap. An aggregate, like a count
 * or a sum, sends a new value rather than the records, so it counts as projection. An error operation counts
 * as left out only by a flow that does no error handling at all and is compared where work starts, as itemOf tells,
 * since a function others call hands a failure it does not handle to them; each step is usual or not among the flows
 * it is asked of, as askedParts tells; such a flow gets one finding for the first usual error operation, not one for each. A step that a caller turns off with a literal argument is a conditional
 * step. A usual operation only a name says is review only, and only in a group of heuristicMinGroup
 * flows or more. Filtering depends on the data more than on the kind of flow, so it is compared among the flows of the
 * group that carry the same data, as filteringOf tells. Left-out flows of the group that leave the step out get the
 * same findings, suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function missingSteps(group, stats, options) {
  const found = [];
  const lists = [...askedParts(group, stats, options)];
  if (group.items.some((item) => expected('FILTER', item.flow))) lists.push(...filteringOf(group, options));
  const unhandled = new Set();
  for (const { op, items, left, stats: own, says: what } of lists) {
    const does = (item) => item.present.has(op) || (op === 'MAP' && item.present.has('AGGREGATE'));
    const lacks = (item) => !does(item) && expected(op, item.flow) && !(isErrorOp(op) && (handlesErrors(item) || !item.starts));
    const lacking = items.filter(lacks);
    if (lacking.length > minorityCap(own.n)) continue;
    const certain = (own.certainCounts.get(op) || 0) / own.n >= options.usualShare;
    if (!certain && own.n < options.heuristicMinGroup) continue;
    const doing = items.filter(does);
    const examples = examplesOf(doing, (item) => item.by.get(op));
    const share = `${doing.length}/${own.n}`;
    for (const item of [...lacking, ...left.filter(lacks)]) {
      if (cleared(item, op, options) || (isErrorOp(op) && unhandled.has(item))) continue;
      if (isErrorOp(op)) unhandled.add(item);
      const turnedOff = item.skipped.find((skip) => skip.op === op);
      if (turnedOff) {
        const at = item.flow.via[turnedOff.hop];
        const caller = item.flow.via[turnedOff.hop - 1];
        const says = [`${at.function} (${at.file}) does ${op} only under a test of a parameter, and ${caller.function} (${caller.file}:${caller.line}) passes a literal that turns it off.`, `${doing.length} of ${own.n} ${what} do ${op}.`];
        found.push(findingOf('conditional-step', item, group, stats, { op, certain, missing: [op], share, examples, says }, options));
        continue;
      }
      const says = [`${doing.length} of ${own.n} ${what} do ${op}; this one does not.`, ...missingText(item.ops, own.sequence, item.flow.sink.kind).filter((line) => line.op === op).map((line) => line.text)];
      found.push(findingOf('missing-step', item, group, stats, { op, certain, missing: [op], share, examples, says }, options));
    }
  }
  return found;
}

/**
 * The parts of a group each step other than filtering is compared in: the flows the step is asked of, as expected tells,
 * and for error handling only those compared where work starts, as itemOf tells, with the left-out flows it is asked
 * of. A step is usual or not among the flows it is asked of, so flows that are not, like one that only puts a record
 * into another value or a helper that hands its failures to its callers, neither count for nor against it. A part that
 * is not the whole group must be large and spread enough to have a usual way, as isJudged tells.
 * @param {object} group
 * @param {object} stats the whole group's statistics
 * @param {object} options
 * @returns {{op: string, items: object[], left: object[], stats: object, says: string}[]}
 */
function askedParts(group, stats, options) {
  const parts = [];
  for (const op of [...STEPS].filter((step) => step !== 'FILTER')) {
    const asked = (item) => expected(op, item.flow) && !(isErrorOp(op) && !item.starts);
    const items = group.items.filter(asked);
    const whole = items.length === group.items.length;
    const part = { ...group, items, left: group.left.filter(asked) };
    const own = whole ? stats : items.length && isJudged(part, options) ? statsOf(part, options) : null;
    if (own && own.usual.includes(op)) parts.push({ op, items, left: part.left, stats: own, says: whole ? 'flows of this kind' : `flows of this kind ${isErrorOp(op) ? 'where work starts' : `${op} is asked of`}` });
  }
  return parts;
}

/**
 * The parts of a group filtering is compared in: for each data identity, the group's flows that carry it, when they
 * are large and spread enough to have a usual way, as isJudged tells, and filter usually, with the left-out flows that
 * carry it.
 * @param {object} group
 * @param {object} options
 * @returns {{op: string, items: object[], left: object[], stats: object, says: string}[]}
 */
function filteringOf(group, options) {
  const parts = [];
  for (const data of new Set(group.items.map((item) => item.data).filter(Boolean))) {
    const part = { ...group, items: group.items.filter((item) => item.data === data), left: group.left.filter((item) => item.data === data) };
    if (!isJudged(part, options)) continue;
    const stats = statsOf(part, options);
    if (stats.usual.includes('FILTER')) parts.push({ op: 'FILTER', items: part.items, left: part.left, stats, says: `flows of this kind that carry ${data}` });
  }
  return parts;
}

/**
 * Whether a few of some items are rare among them: at most rareShare of them, and never fewer than one, so a single
 * flow that differs counts as rare in a group of any judged size.
 * @param {number} few
 * @param {number} n
 * @param {object} options
 * @returns {boolean}
 */
function rare(few, n, options) {
  return few <= Math.max(1, Math.floor(n * options.rareShare + 1e-9));
}

/**
 * The flows of a group that crash or swallow errors where the group does not: an operation of CRASH or SWALLOW that
 * rarely is done, as rare tells, while at least usualShare of the flows do neither. The left-out flows of the group that
 * do the operation are listed with them. What a flow does to errors is read by errorsOf, all of its error operations
 * unless told otherwise.
 * @param {{items: object[], left: object[]}} group
 * @param {object} options
 * @param {(item: object) => Set<string>} [errorsOf]
 * @returns {{op: string, flows: object[], others: object[]}[]}
 */
function rareFailures(group, options, errorsOf = (item) => item.present) {
  const { items } = group;
  const n = items.length;
  const calm = items.filter((item) => !FAILING.some((op) => errorsOf(item).has(op)));
  if (calm.length / n < options.usualShare) return [];
  return FAILING.map((op) => ({ op, flows: items.filter((item) => errorsOf(item).has(op)), others: calm }))
    .filter((entry) => rare(entry.flows.length, n, options))
    .map((entry) => ({ ...entry, flows: [...entry.flows, ...group.left.filter((item) => errorsOf(item).has(entry.op))] }))
    .filter((entry) => entry.flows.length);
}

/**
 * The extra-step findings of a judged group: a flow that crashes or swallows errors where the group handles or passes
 * them on, and a flow that reaches the store with SQL text where the group reaches it without. Left-out flows of the
 * group that do the same get the same findings, suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function extraSteps(group, stats, options) {
  const found = [];
  for (const { op, flows, others } of rareFailures(group, options)) {
    const examples = examplesOf(others, (item) => [...item.present].filter(isErrorOp).map((name) => item.by.get(name)).find(Boolean) || null);
    for (const item of flows) {
      const says = [`It does ${op}; ${others.length} of ${stats.n} flows of this kind neither crash nor swallow errors.`];
      found.push(findingOf('extra-step', item, group, stats, { op, certain: item.certain.has(op), extra: [op], share: `${others.length}/${stats.n}`, examples, says }, options));
    }
  }
  const stores = group.items.filter((item) => item.store);
  const raw = stores.filter((item) => item.sql);
  const typed = stores.filter((item) => !item.sql);
  if (stores.length && rare(raw.length, stores.length, options) && typed.length / stores.length >= options.usualShare) {
    const examples = examplesOf(typed, (item) => item.portFunction);
    for (const item of [...raw, ...group.left.filter((other) => other.store && other.sql)]) {
      const says = [`It reaches the store with SQL text; ${typed.length} of ${stores.length} store flows of this kind reach it without.`];
      found.push(findingOf('extra-step', item, group, stats, { op: 'SQL', certain: item.portCertain, extra: ['SQL'], share: `${typed.length}/${stores.length}`, examples, says }, options));
    }
  }
  return found;
}

/**
 * The step-order findings of a judged group: a flow that does two usual operations in the opposite order from the
 * usual order, within the minority cap. Left-out flows of the group that flip the pair get the same findings,
 * suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function stepOrders(group, stats, options) {
  const found = [];
  for (const pair of stats.order) {
    const flips = (item) => item.present.has(pair.first) && item.present.has(pair.then) && item.ops.indexOf(pair.then) < item.ops.indexOf(pair.first);
    const flipped = group.items.filter(flips);
    if (flipped.length > minorityCap(pair.both)) continue;
    const right = group.items.filter((item) => item.present.has(pair.first) && item.present.has(pair.then) && !flipped.includes(item));
    const examples = examplesOf(right, (item) => item.by.get(pair.first));
    for (const item of [...flipped, ...group.left.filter(flips)]) {
      const says = [`${pair.then} before ${pair.first}; ${pair.share} of ${pair.both} flows of this kind that do both do ${pair.first} first.`];
      found.push(findingOf('step-order', item, group, stats, { op: `${pair.first}>${pair.then}`, certain: item.certain.has(pair.first) && item.certain.has(pair.then), order: [pair.then, pair.first], share: `${pair.share}/${pair.both}`, examples, says }, options));
    }
  }
  return found;
}

/**
 * The layer-skip findings of a judged group: a flow whose entry makes the port call itself while at least usualShare of
 * the group's flows that start at an entry and cross the process edge do it in another function, within the minority
 * cap. Only flows compared in the layer work starts in count, an entry a route binds, a function that puts data into
 * markup, a root of the calls in a file the codebase loads, like a job or a store action, or a function reached only by
 * its name handed to a call, like a store action another dispatches,
 * since a helper the others call, or a script or a migration a tool runs, that calls a port itself is no layer
 * skipped. Those flows must be large and spread enough to have a usual way of their own, as isJudged tells, so two
 * jobs that each write in place and through a helper are not judged by each other. A flow linked by name
 * only never makes this finding gate. Left-out flows of the group that make the port call in place get the same
 * findings, suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function layerSkips(group, stats, options) {
  const routed = group.items.filter((item) => item.layer && item.direct !== null);
  const direct = routed.filter((item) => item.direct);
  const through = routed.filter((item) => !item.direct);
  if (!routed.length || !isJudged({ items: routed }, options) || through.length / routed.length < options.usualShare || direct.length > minorityCap(routed.length)) return [];
  const examples = examplesOf(through, (item) => item.portFunction);
  return [...direct, ...group.left.filter((item) => item.layer && item.direct)].map((item) => {
    const says = [`${item.anchor.function} makes the port call itself; ${through.length} of ${routed.length} flows of this kind reach the port through another function${stats.route.by ? `, usually ${stats.route.by}` : ''}.`];
    return findingOf('layer-skip', item, group, stats, { op: null, certain: item.portCertain, extra: ['port call in place'], share: `${through.length}/${routed.length}`, examples, says }, options);
  });
}

/**
 * Items gathered by the function they are compared at, in first-seen order, each with its items shortest first.
 * @param {object[]} items
 * @returns {{key: string, items: object[]}[]}
 */
function byAnchor(items) {
  const found = new Map();
  for (const item of items) found.set(item.anchor.key, [...(found.get(item.anchor.key) || []), item]);
  return [...found.entries()].map(([key, list]) => ({ key, items: [...list].sort((a, b) => a.flow.via.length - b.flow.via.length) }));
}

/**
 * Whether what comes back from the port call a flow starts at shows a mark, awaited or unwrapped, in the function that
 * makes the call or in a caller it is handed back to as a call's result before it goes anywhere else, like a handler
 * that awaits a reader that returns the call's promise, or one that reads .data from what a client function returns.
 * A field read unwraps what comes back only while nothing has been done to it, so one read from a record a reader
 * already reshaped is not one.
 * @param {object} flow
 * @param {'awaited'|'unwrapped'} mark
 * @returns {boolean}
 */
function shownBack(flow, mark) {
  for (const hop of flow.via) {
    if (hop[mark]) return true;
    if (!hop.returns || (mark === 'unwrapped' && hop.ops.length)) return false;
  }
  return false;
}

/**
 * The steps of a flow from the port call it reads at back to the function that takes what comes back: each function
 * it is handed back to as a call's result, up to the first one that does not hand it back as it is.
 * @param {object[]} via
 * @returns {object[]}
 */
function takenPath(via) {
  const end = via.findIndex((hop) => !hop.returns || hop.nested || hop.ops.includes('MAP'));
  return end < 0 ? via : via.slice(0, end + 1);
}

/**
 * The flows that read from a port and pass through a function on their way from the port call or back to it as a
 * call's result, as takenPath tells, other than those that end in an error, which are the failure path and not what
 * comes back being used. A function the data is handed to after the one that takes it gets something it did not read.
 * @param {object[]} items
 * @param {string} port
 * @param {string} key the function's key
 * @returns {object[]}
 */
function readsThrough(items, port, key) {
  return items.filter((item) => item.flow.source.port === port && item.flow.sink.kind !== 'error' && takenPath(item.flow.via).some((hop) => hop.key === key));
}

/**
 * For each edge step a read can be asked to do (a null guard, reshaping, parsing), the reads of a port through a
 * function one at a time, each with whether it does the step: a read is the port call with the calls it is handed back
 * through to the function that takes it, as takenPath tells, so two reads of one function are judged apart, and it
 * does the step when one of its flows does. A step is asked only where it is expected, as expected tells, and parsing
 * only of what an HTTP request gives back outside a try whose handler handles the failure, as caught tells.
 * @param {object[]} reads the items that read from the port through the function, as readsThrough gives them
 * @returns {{op: string, read: string, has: boolean, items: object[]}[]}
 */
function readSteps(reads) {
  const used = reads.filter((item) => !isQuietRead(item.flow));
  const units = new Map();
  for (const op of EDGE_OPS) {
    for (const item of used.filter((each) => expected(op, each.flow) && (op !== 'PARSE' || (each.flow.source.kind === 'net.in' && !caught(each.flow))))) {
      const read = takenPath(item.flow.via).map((hop) => `${hop.key}:${hop.line}:${hop.site || ''}`).join('>');
      const id = `${op}\n${read}`;
      if (!units.has(id)) units.set(id, { op, read, has: false, items: [] });
      units.get(id).has = units.get(id).has || item.present.has(op);
      units.get(id).items.push(item);
    }
  }
  return [...units.values()];
}

/**
 * What the flows of one function on a port do with what comes back from the edge, one field at a time: which error
 * handling they do to what crosses the edge, as edgeErrors tells, unless they crash or swallow errors, which
 * rareFailures compares, and whether a failure is recorded into a holder; and, for the flows that read from the port
 * through the function, whether the port call is awaited,
 * unless the flow hands what comes back to code out of view as a returned value or handles the call's failure itself,
 * like a promise given a catch, and whether a field is read from what
 * an HTTP request gives back, like .data, in the function that makes the call or in the callers it is handed back to,
 * also on a flow of the read that is not compared itself, like one into a call that does nothing the code shows, as
 * unwrappedElsewhere tells.
 * A flow that only hands what comes back on as a returned value or to a log leaves its errors and the steps done to it
 * to code out of view, so it tells only whether a field is read from what comes back, which shapes what it hands on.
 * The steps done to each read, like a null guard, are judged one read at a time, as readSteps tells.
 * @param {object[]} flows the items of one function on the port
 * @param {object[]} reads the items that read from the port through the function, as readsThrough gives them
 * @param {boolean} unwrappedElsewhere whether any flow of the port through the function, compared or not, reads a
 *   field from what comes back
 * @returns {Object<string, string>}
 */
function edgeFields(flows, reads, unwrappedElsewhere) {
  const handles = (op, list) => list.some((item) => edgeErrors(item).has(op));
  const handling = flows.filter((item) => !isQuietRead(item.flow));
  const used = reads.filter((item) => !isQuietRead(item.flow));
  const kept = used.filter((item) => item.flow.sink.kind !== 'return' && !item.flow.ops.some((op) => op.edge === 'source' && isErrorOp(op.op)));
  const requested = reads.filter((item) => item.flow.source.kind === 'net.in');
  return {
    ...(!handling.length || FAILING.some((op) => handles(op, handling)) ? {} : { 'error handling': HANDLING.filter((op) => handles(op, handling)).join(' and ') || 'none' }),
    ...(kept.length ? { awaited: kept.some((item) => shownBack(item.flow, 'awaited')) ? 'yes' : 'no' } : {}),
    ...(requested.length ? { 'result unwrapped': unwrappedElsewhere || requested.some((item) => shownBack(item.flow, 'unwrapped')) ? 'yes' : 'no' } : {}),
    ...(handling.length ? { 'failure recorded': handling.some((item) => item.present.has('HANDLE') && item.flow.sink.kind === 'held') ? 'yes' : 'no' } : {}),
  };
}

/**
 * The error operations of a flow that are done to what crosses the process edge at its port: every one on the way to a
 * port call the flow leaves by, since a failure there goes back along the whole way, and, for a flow that only starts
 * at a port call, those done to the call it starts at or to a call that hands back what it read, not those done
 * around a later call the data is handed to, whose failures are that call's own.
 * @param {object} item
 * @returns {Set<string>}
 */
function edgeErrors(item) {
  if (item.flow.sink.port) return item.present;
  return new Set(item.flow.ops.filter((op) => op.edge === 'source' && isErrorOp(op.op)).map((op) => canonical(op.op)));
}

/**
 * One field of edge handling in words, as a function does it.
 * @param {string} field
 * @param {string} value
 * @returns {string}
 */
function edgeText(field, value) {
  if (field === 'error handling') return value === 'none' ? 'no error handling' : `errors handled with ${value}`;
  if (field === 'awaited') return value === 'yes' ? 'the call awaited' : 'the call not awaited';
  if (field === 'result unwrapped') return value === 'yes' ? 'a field read from what comes back, like .data' : 'what comes back used whole, with no field read from it';
  if (field === 'failure recorded') return value === 'yes' ? 'a failure recorded into a holder' : 'no failure recorded into a holder';
  return value === 'yes' ? `${field} done on what comes back` : `no ${field} on what comes back`;
}

/**
 * The kind of work a function runs under in words, as buildFlows tells it, like "a request" or "a request or a
 * background task".
 * @param {string|null} start
 * @returns {string}
 */
function startText(start) {
  const names = { request: 'a request', task: 'a background task', handler: 'a handler or job', ui: 'the UI' };
  return start ? start.split('+').map((kind) => names[kind]).join(' or ') : 'nothing known';
}

/**
 * What an edge-handling field differs by, for a finding: the error handling operations left out and added, or the
 * step left out, and the operation the finding is about.
 * @param {string} field
 * @param {string} usual
 * @param {string} value
 * @returns {{op: string, missing: string[], extra: string[]}}
 */
function edgeDiff(field, usual, value) {
  if (field === 'error handling') {
    const ops = (text) => (text === 'none' ? [] : text.split(' and '));
    const missing = ops(usual).filter((op) => !ops(value).includes(op));
    const extra = ops(value).filter((op) => !ops(usual).includes(op));
    return { op: [...missing, ...extra][0], missing, extra };
  }
  return { op: field, missing: [EDGE_STEPS[field] || field], extra: [] };
}

/**
 * The edge-handling findings of one port's group beyond crashing and swallowing: for each field edgeFields reads, the
 * functions whose value differs from the one at least usualShare of the functions on the port have, within the
 * minority cap: no error handling where the others handle errors, or leaving out a step the others do. Error handling
 * is compared only among functions where work starts, as itemOf tells, since a function others call hands a failure it
 * does not handle to them, and any way of handling counts, so handling it differently, more or less, is not listed.
 * Each field is compared alone, so one difference gives one finding. The steps done to each read, like a null guard,
 * are compared one read at a time, as readSteps tells, among the reads of functions that run under the same kind of
 * work (start, as itemOf tells), so reads that answer a request, which must tell a caller what was not found, are not
 * judged by reads of handlers and background tasks; a function is listed when one of its reads leaves the step out
 * where at least usualShare of those reads do it, within the minority cap, and the finding is shown on such a read, a
 * settled one first, as settled tells. Left-out functions on the port that differ get the same findings, suppressed.
 * @param {object} group a port group, with its left-out items
 * @param {object} options
 * @returns {object[]}
 */
function edgeDifferences(group, options) {
  const port = group.key.replace(/^port /, '');
  const memberOf = (member, items) => {
    const reads = readsThrough(items, port, member.key);
    return { ...member, start: member.items[0].start, fields: edgeFields(member.items, reads, (options.unwrappedReads || new Set()).has(`${port}|${member.key}`)), steps: readSteps(reads) };
  };
  const members = byAnchor(group.items).map((member) => memberOf(member, group.items));
  const outside = byAnchor(group.left).map((member) => memberOf(member, [...group.items, ...group.left]));
  if (members.length < options.minFunctions) return [];
  const found = [];
  const handled = (value) => (value === 'none' ? 'none' : 'handled');
  for (const field of new Set(members.flatMap((member) => Object.keys(member.fields)))) {
    const errors = field === 'error handling';
    const asked = (member) => field in member.fields && (!errors || member.items.some((item) => item.starts));
    const valueOf = (member) => (errors ? handled(member.fields[field]) : member.fields[field]);
    const valued = members.filter(asked);
    if (valued.length < options.minFunctions) continue;
    const usual = mostCommon(valued.map(valueOf));
    const doing = valued.filter((member) => valueOf(member) === usual);
    const others = valued.filter((member) => valueOf(member) !== usual);
    const differing = [...others, ...outside.filter((other) => asked(other) && valueOf(other) !== usual)];
    if (!differing.length || doing.length / valued.length < options.usualShare || others.length > minorityCap(valued.length)) continue;
    if (usual !== (errors ? 'handled' : 'yes')) continue;
    const examples = examplesOf(doing.map((member) => member.items[0]), () => null);
    const shown = errors ? mostCommon(doing.map((member) => member.fields[field])) : usual;
    for (const member of differing) {
      const item = member.items[0];
      const value = member.fields[field];
      const says = [`On port ${port}, ${doing.length} of ${valued.length} functions show ${edgeText(field, shown)}; ${item.anchor.function} shows ${edgeText(field, value)}.`];
      found.push(findingOf('edge-handling', item, group, { n: group.items.length }, { ...edgeDiff(field, shown, value), certain: true, share: `${doing.length}/${valued.length}`, examples, says }, options));
    }
  }
  for (const op of EDGE_OPS) {
    for (const start of new Set(members.map((member) => member.start))) {
      const unitsOf = (member) => (member.start === start ? member.steps.filter((unit) => unit.op === op).map((unit) => ({ ...unit, member })) : []);
      const units = members.flatMap(unitsOf);
      if (new Set(units.map((unit) => unit.member.key)).size < options.minFunctions) continue;
      const doing = units.filter((unit) => unit.has);
      const others = units.filter((unit) => !unit.has);
      const differing = [...new Set([...others, ...outside.flatMap(unitsOf).filter((unit) => !unit.has)].map((unit) => unit.member))];
      if (!differing.length || doing.length / units.length < options.usualShare || others.length > minorityCap(units.length)) continue;
      const examples = examplesOf(doing.map((unit) => unit.items[0]), () => null);
      for (const member of differing) {
        const lacking = unitsOf(member).filter((unit) => !unit.has).flatMap((unit) => unit.items);
        const item = lacking.find((each) => settled(each.flow)) || lacking[0];
        const certain = lacking.some((each) => each.certain.has(op)) || doing.some((unit) => unit.items.some((one) => one.certain.has(op)));
        const says = [`On port ${port}, ${doing.length} of ${units.length} reads in work started by ${startText(start)} show ${edgeText(op, 'yes')}; this read in ${item.anchor.function} shows ${edgeText(op, 'no')}.`];
        found.push(findingOf('edge-handling', item, group, { n: group.items.length }, { ...edgeDiff(op, 'yes', 'no'), certain, share: `${doing.length}/${units.length}`, examples, says }, options));
      }
    }
  }
  return found;
}

/**
 * The edge-handling findings of the groups of flows that cross the process edge at one port: a flow that crashes or
 * swallows the errors of what crosses the edge there, as edgeErrors tells, where the other flows on the same port do
 * not, and a function that treats what comes back from the
 * port differently from the others in one field, as edgeDifferences tells. Left-out flows on the port that do so get
 * the same findings, suppressed.
 * @param {object[]} items the grouped items and those of quiet port reads, as isQuietRead tells
 * @param {object[]} left the items left out of the comparison
 * @param {object} options the thresholds, with unwrappedReads: the port and function key of each read any flow, compared
 *   or not, shows a field read from, as port|key
 * @returns {{groups: object[], findings: object[]}}
 */
function edgeHandling(items, left, options) {
  const onPort = (item) => item.port && item.portCertain;
  const keyOf = (item) => `port ${item.port}`;
  const groups = withLeft(groupBy(items.filter(onPort), keyOf, options).filter((group) => isJudged(group, options)), left.filter(onPort), keyOf, options);
  const findings = [];
  for (const group of groups) {
    const n = group.items.length;
    const stats = { n };
    for (const { op, flows, others } of rareFailures(group, options, edgeErrors)) {
      const examples = examplesOf(others, () => null);
      for (const item of flows) {
        const says = [`It does ${op} with what comes back from ${item.port}; ${others.length} of ${n} flows on this port neither crash nor swallow errors.`];
        findings.push(findingOf('edge-handling', item, group, stats, { op, certain: item.certain.has(op), extra: [op], share: `${others.length}/${n}`, examples, says }, options));
      }
    }
    findings.push(...edgeDifferences(group, options));
  }
  return { groups, findings };
}

/**
 * The data a flow carries, as one strong identity key: the set its first type, store or endpoint key is in, joined
 * with the keys a port call names together; null for a flow that names none. A flow that writes at a port it did not
 * read from carries what that port call names, like the table written, before what it started from, since what it
 * started from can be a related record handed into the write.
 * @param {object} item
 * @param {import('./identity').Identities} identities
 * @returns {string|null}
 */
function identityOf(item, identities) {
  const { source, sink, identity } = item.flow;
  const keys = !source.port && sink.port ? [...(sink.identity || []), ...identity] : identity;
  const key = keys.find((each) => STRONG_KEY.test(each));
  return key ? identities.find(identities.add(key)) : null;
}

/**
 * Where a flow crosses the process edge for the data it carries: reading at the port call it starts at, or else
 * writing at the port call it leaves by, with that step's place in its via chain, the port and whether the call
 * carries SQL text; null for a flow with no port call.
 * @param {object} item
 * @returns {{direction: 'read'|'write', index: number, port: string, sql: boolean}|null}
 */
function edgeOf(item) {
  const { source, sink, via } = item.flow;
  if (source.port) return { direction: 'read', index: 0, port: source.port, sql: Boolean(source.sql) };
  if (sink.port) return { direction: 'write', index: via.length - 1, port: sink.port, sql: Boolean(sink.sql) };
  return null;
}

/**
 * The functions a flow passes through between the function it is compared at and the port call, nearest first.
 * @param {object} item
 * @returns {object[]}
 */
function stepsToPort(item) {
  const end = edgeOf(item);
  const at = item.anchor.index;
  return end.index < at ? item.flow.via.slice(end.index, at).reverse() : item.flow.via.slice(at + 1, end.index + 1);
}

/**
 * Whether a group of data that crosses the process edge is large and spread enough to compare: at least minGroup
 * functions in at least minFiles files.
 * @param {{key: string, items: object[]}[]} members the group's items by function
 * @param {object} options
 * @returns {boolean}
 */
function enoughMembers(members, options) {
  return members.length >= options.minGroup && new Set(members.map((member) => member.items[0].anchor.file)).size >= options.minFiles;
}

/**
 * The members whose value differs from the value at least usualShare of the members have, within the minority cap,
 * and the left-out members whose value differs from it; nothing when no value is usual.
 * @param {object[]} members each with a value
 * @param {object[]} outside the left-out members, each with a value
 * @param {object} options
 * @returns {{usual: string, doing: object[], others: object[]}|null}
 */
function minorityOf(members, outside, options) {
  const usual = mostCommon(members.map((member) => member.value));
  const doing = members.filter((member) => member.value === usual);
  const others = members.filter((member) => member.value !== usual);
  const differing = [...others, ...outside.filter((member) => member.value !== usual)];
  if (!differing.length || doing.length / members.length < options.usualShare || others.length > minorityCap(members.length)) return null;
  return { usual, doing, others: differing };
}

/**
 * The same-data-different-route findings: one data identity, read or written, that most functions reach by one route
 * and a few by another. A route is a function of the codebase the function goes through, or its own port call, with
 * the port and whether the call carries SQL text; which access function it goes through, and the port that one uses,
 * is no route of its own, since reading the same record by another key, or a helper that calls the same access
 * function, takes the same way to the store. A method of a record class that is itself a port, like a static
 * findByClientId of a Sequelize model, belongs to the port, so going through it is the port's own route. A function
 * that makes the port call itself is compared only where work
 * starts, as itemOf tells, since an access function's own port call is the route the others take. Compared per
 * function, among at least minGroup functions; left-out functions that take another route get the same findings,
 * suppressed.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @param {(hop: object) => boolean} portLayer whether a step of a flow is a method of a class that is a port
 * @returns {object[]}
 */
function differentRoutes(items, left, options, portLayer) {
  const keyOf = (item) => (item.data && edgeOf(item) ? `${edgeOf(item).direction} ${item.data}` : null);
  const found = [];
  for (const group of withLeft(groupBy(items, keyOf, options), left, keyOf, options)) {
    const through = (item) => stepsToPort(item).filter((hop) => !portLayer(hop));
    const compared = (item) => item.starts || through(item).length > 0;
    const members = byAnchor(group.items.filter(compared));
    if (!enoughMembers(members, options)) continue;
    const routeOf = (item) => {
      const end = edgeOf(item);
      return through(item).length ? 'through a function of the codebase' : `by its own port call on ${end.port}${end.sql ? ' with SQL text' : ''}`;
    };
    const routed = (member) => ({ ...member, value: routeOf(member.items[0]) });
    const split = minorityOf(members.map(routed), byAnchor(group.left.filter(compared)).map(routed), options);
    if (!split) continue;
    const direction = group.key.split(' ')[0];
    const examples = examplesOf(split.doing.map((member) => member.items[0]), () => null);
    for (const member of split.others) {
      const item = member.items[0];
      const says = [`${split.doing.length} of ${members.length} functions that ${direction} ${item.data} reach it ${split.usual}; ${item.anchor.function} reaches it ${member.value}.`];
      found.push(findingOf('same-data-different-route', item, group, { n: members.length }, { op: null, certain: item.portCertain, extra: [member.value], share: `${split.doing.length}/${members.length}`, examples, says }, options));
    }
  }
  return found;
}

/**
 * The owner a function keeps data it reads in: the holder of a flow of it that the function itself keeps, the record
 * itself rather than a value it was put into on the way, with a field of an instance or a module-level value named by
 * its kind, or else a local value. A holder a later function keeps it in, after the data was handed on, is that
 * function's owner, not this one's. A field of an instance that a method of the record's own class keeps it in, like
 * this.ownerIds in a method of Collection for a Collection read, is the record itself, not an owner.
 * @param {object[]} flows the items of one function for one data identity
 * @returns {string}
 */
function ownerOf(flows) {
  const own = (item) => item.flow.sink.holder.startsWith('instance ') && item.flow.sink.function.includes('.') && item.data === `type:${item.flow.sink.function.split(' > ')[0].split('.').slice(-2)[0]}`;
  const kept = flows.find((item) => item.flow.sink.kind === 'held' && item.flow.sink.holder && item.flow.sink.file === item.anchor.file && item.flow.sink.function === item.anchor.function && !item.flow.via.some((hop) => hop.nested) && !own(item));
  if (!kept) return 'a local value';
  const { holder } = kept.flow.sink;
  if (holder.startsWith('instance ')) return 'a field of an instance';
  if (holder.startsWith('module ')) return 'a module-level value';
  return `holder ${holder.replace(/^external /, '')}`;
}

/**
 * The data-owner findings: read results of one data identity that most functions keep in one owner and a few in
 * another, like the result of a call such as useState where the others keep it in the result of a call such as
 * dispatch, or a field of an instance where the others keep it local. Compared only inside one identity, per function,
 * among at least minGroup functions; left-out functions that keep it elsewhere get the same findings, suppressed.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @returns {object[]}
 */
function dataOwners(items, left, options) {
  const keyOf = (item) => (item.data && item.flow.source.port ? `read ${item.data}` : null);
  const found = [];
  for (const group of withLeft(groupBy(items, keyOf, options), left, keyOf, options)) {
    const members = byAnchor(group.items);
    if (!enoughMembers(members, options)) continue;
    const owned = (member) => ({ ...member, value: ownerOf(member.items) });
    const split = minorityOf(members.map(owned), byAnchor(group.left).map(owned), options);
    if (!split) continue;
    const examples = examplesOf(split.doing.map((member) => member.items[0]), () => null);
    for (const member of split.others) {
      const item = member.items[0];
      const says = [`${split.doing.length} of ${members.length} functions that read ${item.data} keep it in ${split.usual}; ${item.anchor.function} keeps it in ${member.value}.`];
      found.push(findingOf('data-owner', item, group, { n: members.length }, { op: null, certain: true, extra: [`kept in ${member.value}`], share: `${split.doing.length}/${members.length}`, examples, says }, options));
    }
  }
  return found;
}

/**
 * Whether an entry flow is one whose caller is usually checked: it writes to the store, or reads one record by a key
 * its route holds.
 * @param {object} item
 * @returns {boolean}
 */
function needsAuthorization(item) {
  const { entry } = item.anchor;
  if (!entry) return false;
  if (item.flow.sink.kind.startsWith('store.write')) return true;
  return entry.path.includes(':p') && item.flow.source.kind === 'store.read' && item.flow.cardinality !== 'many';
}

/**
 * What a function's flows and the text around it say about who may call it: authorized when a flow authorizes, or a
 * decorator, attribute, registration argument or parameter says it checks who may call, as saysAuth reads names;
 * open when one names anonymous access, an explicit choice.
 * @param {string[]} marks what is written around the function, as marksOf reads it
 * @param {object[]} flows the items of the function
 * @returns {{authorized: boolean, open: boolean}}
 */
function authorizationOf(marks, flows) {
  const open = marks.some((mark) => words(mark).some((word) => OPEN_WORDS.has(word)));
  return { authorized: marks.some(saysAuth) || flows.some((item) => item.present.has('AUTHORIZE')), open };
}

/**
 * The missing-authorization findings of a judged group: an entry that writes, or reads one record by a route key, and
 * shows no authorization while at least usualShare of the group's such entries do, within the minority cap. An entry
 * marked for anonymous access is left out, and so is one whose source kind the config assumes AUTHORIZE for, or whose
 * flow passes ignored code. Authorization is read from names only, so these are never certain.
 * Left-out entries that show none get the same findings, suppressed.
 * @param {object} group
 * @param {object} options
 * @returns {object[]}
 */
function missingAuthorization(group, options) {
  const checked = (member) => ({ ...member, ...authorizationOf(member.items[0].marks, member.items) });
  const members = byAnchor(group.items.filter(needsAuthorization)).map(checked).filter((member) => !member.open);
  if (members.length < options.minFunctions) return [];
  const valued = (member) => ({ ...member, value: member.authorized ? 'authorized' : 'none' });
  const split = minorityOf(members.map(valued), byAnchor(group.left.filter(needsAuthorization)).map(checked).filter((member) => !member.open).map(valued), options);
  if (!split || split.usual !== 'authorized') return [];
  const examples = examplesOf(split.doing.map((member) => member.items[0]), () => null);
  return split.others.filter((member) => !cleared(member.items[0], 'AUTHORIZE', options)).map((member) => {
    const item = member.items[0];
    const says = [`${split.doing.length} of ${members.length} entries of this kind show authorization (a call, an attribute, a decorator, middleware or a parameter); ${item.anchor.function} shows none.`];
    return findingOf('missing-authorization', item, group, { n: members.length }, { op: 'AUTHORIZE', certain: false, missing: ['AUTHORIZE'], share: `${split.doing.length}/${members.length}`, examples, says }, options);
  });
}

/**
 * Where a function of buildFlows is, as a report names it.
 * @param {{name: string, file: string, line: number}} record
 * @returns {{function: string, file: string, line: number}}
 */
function recordPlace(record) {
  return { function: record.name, file: record.file, line: record.line };
}

/**
 * What one copy of a near-duplicate pair does differently from the other on flows of one kind: each step of
 * validation, authorization, projection or a transaction the other does and it does not, error handling the other does
 * where it does none, and a crash or a swallowed error the other does not do. A copy authorizes when a flow of it does,
 * or when its attributes, decorators, registration arguments or parameters name authorization, as authorizationOf
 * reads them; a copy marked for anonymous access has made a choice and never lacks it.
 * @param {{items: object[], marks: string[]}} own the copy's items of the kind and what is written around it
 * @param {{items: object[], marks: string[]}} other the other copy's items of the kind and what is written around it
 * @returns {{op: string, missing?: string[], extra?: string[], certain: boolean}[]}
 */
function driftsOf(own, other) {
  const opsOf = (side) => new Set(side.items.flatMap((item) => [...item.present]));
  const certainIn = (side, op) => side.items.some((item) => item.certain.has(op));
  const mine = opsOf(own);
  const theirs = opsOf(other);
  const access = authorizationOf(own.marks, own.items);
  if (access.authorized || access.open) mine.add('AUTHORIZE');
  if (authorizationOf(other.marks, other.items).authorized) theirs.add('AUTHORIZE');
  const handled = HANDLING.filter((op) => theirs.has(op));
  const unhandled = !HANDLING.some((op) => mine.has(op)) && !FAILING.some((op) => mine.has(op));
  return [
    ...DRIFT_STEPS.filter((op) => theirs.has(op) && !mine.has(op)).map((op) => ({ op, missing: [op], certain: certainIn(other, op) })),
    ...(handled.length && unhandled ? [{ op: handled[0], missing: handled, certain: certainIn(other, handled[0]) }] : []),
    ...FAILING.filter((op) => mine.has(op) && !theirs.has(op)).map((op) => ({ op, extra: [op], certain: certainIn(own, op) })),
  ];
}

/**
 * An item as one function of its flow sees it: only the operations done in that function and in the functions it
 * calls on the way, never those of a caller the data comes from or goes back to. Each step after one the data leaves
 * as its returned value is one call out and each other step one call in, so the function's part of the flow is the
 * run of steps around it that are at its depth or deeper.
 * @param {object} item
 * @param {string} key the function's key of buildFlows
 * @returns {object}
 */
function withinFunction(item, key) {
  const { via } = item.flow;
  const depths = [];
  via.forEach((hop, index) => depths.push(index ? depths[index - 1] + (via[index - 1].returns ? -1 : 1) : 0));
  const own = new Set();
  via.forEach((hop, index) => {
    if (hop.key !== key) return;
    let start = index;
    while (start > 0 && depths[start - 1] >= depths[index]) start -= 1;
    let end = index;
    while (end < via.length - 1 && depths[end + 1] >= depths[index]) end += 1;
    for (const step of via.slice(start, end + 1)) for (const op of step.ops) own.add(canonical(op));
  });
  return { ...item, present: new Set([...item.present].filter((op) => own.has(op))) };
}

/**
 * The drifted-copy findings: two functions the duplication check matched as near-duplicates that handle data of the
 * same kind, where one does a step the other leaves out. Only the steps each copy does itself, or through the
 * functions it calls, are compared, so a step a caller of one copy does is never put down to the copy. Each pair is
 * its own group and needs no minimum size; the finding is placed at the copy that differs and names the first
 * near-duplicate it differs from, once per copy and step, at the first kind of flow it differs on, kinds of settled
 * flows first, as settled tells, and says how many other near-copies it differs from in that step. A step the copy
 * leaves out that is covered out of view for all its flows of the kind, as cleared tells, like authorization the
 * startup code does for every request, is no drift. Every item compared this way counts as eligible. Block matches are
 * left out.
 * @param {object[]} all the items, those left out of the comparison included
 * @param {object[]} matches the matches of analyze()
 * @param {Map<string, object>} records the functions of buildFlows by key
 * @param {object} options
 * @returns {{findings: object[], paired: object[]}}
 */
function driftedCopies(all, matches, records, options) {
  const byPlace = new Map([...records.values()].map((record) => [`${record.file}\n${record.line}\n${record.name}`, record]));
  const through = new Map();
  for (const item of all) for (const key of new Set(item.flow.via.map((hop) => hop.key))) through.set(key, [...(through.get(key) || []), item]);
  const kindKey = (item) => `${item.language}\n${kindOf(item.flow)}`;
  const findings = [];
  const paired = new Set();
  const reported = new Map();
  for (const match of matches.filter((each) => !each.block)) {
    const pair = [match.a, match.b].map((unit) => byPlace.get(`${unit.file}\n${unit.startLine}\n${unit.name}`));
    if (!pair[0] || !pair[1]) continue;
    const sides = pair.map((record) => through.get(record.key) || []);
    const shared = [...new Set(sides[0].map(kindKey))].filter((kind) => sides[1].some((item) => kindKey(item) === kind));
    const loose = (kind) => !sides.flat().some((item) => kindKey(item) === kind && settled(item.flow));
    shared.sort((a, b) => Number(loose(a)) - Number(loose(b)));
    for (const kind of shared) {
      const [language, key] = kind.split('\n');
      const group = { key, language };
      const lists = sides.map((side) => side.filter((item) => kindKey(item) === kind).sort((a, b) => a.flow.via.length - b.flow.via.length));
      lists.flat().filter((item) => !item.left).forEach((item) => paired.add(item));
      const owned = lists.map((list, side) => list.map((item) => withinFunction(item, pair[side].key)));
      for (const [mine, theirs] of [[0, 1], [1, 0]]) {
        for (const drift of driftsOf({ items: owned[mine], marks: pair[mine].marks }, { items: owned[theirs], marks: pair[theirs].marks })) {
          const [copy, other] = [pair[mine], pair[theirs]];
          if (drift.missing && lists[mine].every((item) => cleared(item, drift.op, options))) continue;
          const seen = `${copy.key}|${drift.op}`;
          if (reported.has(seen)) {
            reported.get(seen).add(other.key);
            continue;
          }
          reported.set(seen, new Set([other.key]));
          const what = drift.missing ? `never does ${drift.missing.join(' or ')}, which ${other.name} does` : `does ${drift.extra.join(', ')}, which ${other.name} does not`;
          const says = [`${copy.name} (${copy.file}:${copy.line}) and ${other.name} (${other.file}:${other.line}) are near-copies, ${Math.round(match.score * 100)}% alike, and both handle data of this kind, but ${copy.name} ${what}.`];
          const examples = examplesOf(lists[theirs], (item) => item.by.get(drift.op) || null);
          const finding = findingOf('drifted-copy', lists[mine][0], group, { n: lists[0].length + lists[1].length }, { ...drift, share: '1/2', examples, says }, options);
          if (finding) findings.push({ ...finding, seen, key: ['drifted-copy', language, key, copy.id, drift.op].join(' | '), ...recordPlace(copy), related: { duplication: { similarity: match.score, functions: [recordPlace(copy), recordPlace(other)] } } });
        }
      }
    }
  }
  for (const finding of findings) {
    const others = reported.get(finding.seen).size - 1;
    if (others) finding.text.push(`${others} other near-cop${others === 1 ? 'y' : 'ies'} of ${finding.function} also differ${others === 1 ? 's' : ''} from it in this step; this finding stands for all of them.`);
    delete finding.seen;
  }
  return { findings, paired: [...paired] };
}

/**
 * The field names of a value, each as its words joined by _, with the record's own stem as <name>, so CreatedAt and
 * created_at read the same and OrderId in Order reads as <name>_id.
 * @param {string} field
 * @param {string} [stem]
 * @returns {string}
 */
function fieldWords(field, stem) {
  return words(field).map((word) => (word === stem ? '<name>' : word)).join('_');
}

/**
 * Whether a field name, as its words, names when one event of the record itself happened: a word for the event, like
 * created, alone or with a word for a time and the record's own name, like CreatedAt, DateCreated, created_on or
 * OrderCreatedAt in Order, but not who made it happen, like CreatedBy, nor when something else's happened, like
 * previous_comment_created_at.
 * @param {string[]} list
 * @param {string[]} events
 * @param {string} [stem] the record's own name, as stemOf gives it
 * @returns {boolean}
 */
function timestamp(list, events, stem) {
  const own = list.every((word) => events.includes(word) || TIME_WORDS.includes(word) || word === stem);
  return own && list.some((word) => events.includes(word)) && (list.length === 1 || list.some((word) => TIME_WORDS.includes(word)));
}

/**
 * Whether a field's written type can hold a time: none written, or one that is no true-or-false value and holds no
 * other values, like a list of modifications named modified.
 * @param {string|undefined} type
 * @returns {boolean}
 */
function timeType(type) {
  const read = type ? readType(type) : null;
  return !read || (!read.args.length && !/^(bool|boolean)$/i.test(read.name));
}

/**
 * The shape-drift findings: the same data identity leaving through the same kind of sink with fields no other function
 * sends, or without fields every other function sends; and, across the literal objects one kind of sink is handed,
 * a name from a small table of synonyms, like message where the others use error, or data where the others use items.
 * The identity part compares only literal objects the flow builds from fields of its own data (MAP), since a value of
 * a declared type always has that type's fields, and a literal the data is only one part of, like a new record that
 * names a related one, or a record written to a port that names other data, like a membership written with a user's
 * id, has the shape of something else. Compared per function, among at least minGroup functions for
 * one identity and at least eight for a synonym; left-out functions that differ get the same findings, suppressed.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @param {(key: string) => string} canonical the data identity an identity key stands for, as items carry it
 * @returns {object[]}
 */
function shapeDrift(items, left, options, canonical) {
  const fieldsOf = (member) => ({ ...member, fields: member.items[0].flow.sink.fields });
  const shaped = (item) => Boolean(item.flow.sink.literal && item.flow.sink.fields && item.flow.sink.fields.length && item.present.has('MAP'));
  const named = (item) => (item.flow.sink.identity || []).filter((key) => STRONG_KEY.test(key)).map(canonical);
  const another = (item) => named(item).length > 0 && !named(item).includes(item.data);
  const keyOf = (item) => (shaped(item) && item.data && !another(item) ? `${item.flow.sink.kind} ${item.data}` : null);
  const found = [];
  for (const group of withLeft(groupBy(items, keyOf, options), left, keyOf, options)) {
    const members = byAnchor(group.items).map(fieldsOf);
    if (members.length < options.minGroup) continue;
    for (const member of [...members, ...byAnchor(group.left).map(fieldsOf)]) {
      const rest = members.filter((other) => other.key !== member.key);
      const extra = member.fields.filter((field) => !rest.some((other) => other.fields.includes(field)));
      const missing = [...new Set(rest.flatMap((other) => other.fields))].filter((field) => !member.fields.includes(field) && rest.every((other) => other.fields.includes(field)));
      if (!extra.length && !missing.length) continue;
      const item = member.items[0];
      const says = [
        ...(extra.length ? [`It sends ${extra.join(', ')}, which none of the other ${rest.length} functions that send ${item.data} to ${item.flow.sink.kind} send.`] : []),
        ...(missing.length ? [`It leaves out ${missing.join(', ')}, which all ${rest.length} others send.`] : []),
      ];
      found.push(findingOf('shape-drift', item, group, { n: members.length }, { op: 'fields', certain: true, missing, extra, share: `${rest.length}`, examples: [], says }, options));
    }
  }
  const flagged = new Set(found.filter(Boolean).map((finding) => finding.flowKey));
  const reported = (item) => flagged.has(flowKey({ key: keyOf(item), language: options.crossLanguage ? '' : item.language }, item));
  return [...found, ...synonymDrift(items.filter((item) => !reported(item)), left, options)];
}

/**
 * The synonym part of shape-drift: for each family of synonyms, the functions that name it differently from the name
 * at least usualShare of the literal objects of one kind of sink use, when at least eight use one of its names.
 * Functions the identity part already reports for the same data and sink are left out.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @returns {object[]}
 */
function synonymDrift(items, left, options) {
  const keyOf = (item) => (item.flow.sink.literal && item.flow.sink.fields ? item.flow.sink.kind : null);
  const found = [];
  for (const group of withLeft(groupBy(items, keyOf, options), left, keyOf, options)) {
    for (const family of Object.values(SYNONYMS)) {
      const named = (member) => {
        const used = family.filter((name) => member.items[0].flow.sink.fields.some((field) => fieldWords(field) === name));
        return used.length === 1 ? { ...member, value: used[0] } : null;
      };
      const members = byAnchor(group.items).map(named).filter(Boolean);
      if (members.length < MIN_SYNONYM_OBJECTS) continue;
      const split = minorityOf(members, byAnchor(group.left).map(named).filter(Boolean), options);
      if (!split) continue;
      for (const member of split.others) {
        const item = member.items[0];
        const says = [`It names ${member.value} what ${split.doing.length} of ${members.length} objects handed to ${group.key} name ${split.usual}.`];
        found.push(findingOf('shape-drift', item, group, { n: members.length }, { op: `synonym ${family[0]}`, certain: true, missing: [split.usual], extra: [member.value], share: `${split.doing.length}/${members.length}`, examples: examplesOf(split.doing.map((each) => each.items[0]), () => null), says }, options));
      }
    }
  }
  return found;
}

/**
 * The role of a record, for comparing the names of its fields with records of the same role: the role a recognizer
 * gave it, like slice for the initial state of a Redux slice, or else its name's role suffix, like dto, entity or
 * response, state for a name that ends in State, the last word of its name when that word ends the names of at least
 * minGroup records of its language with no role, like event for OrderShippedIntegrationEvent or meta for
 * KeywordListMeta, or record for any other.
 * @param {{name: string, role?: string}} record
 * @param {Set<string>} [shared] the last words that end the names of enough records with no role
 * @returns {string}
 */
function recordRole(record, shared = new Set()) {
  if (record.role) return record.role;
  const { role } = stemOf(record.name);
  if (role) return role;
  const last = words(record.name).pop();
  if (last === 'state') return 'state';
  return shared.has(last) ? last : 'record';
}

/**
 * The record a field ending in an id names, like CatalogBrand for CatalogBrandId or for BrandId: the data record of the
 * language whose name is the words before the id, or else the only one whose name ends in those words; null when no
 * record or more than one does, or when the field is the record's own id.
 * @param {string[]} list the field's words
 * @param {string} stem the record's own name, as stemOf gives it
 * @param {Map<string, string[]>} named the words of each data record name of the language, by name
 * @returns {string|null}
 */
function referencedRecord(list, stem, named) {
  if (list.length < 2 || !ID_WORDS.includes(list[list.length - 1])) return null;
  const before = list.slice(0, -1);
  if (before.join('') === stem) return null;
  const ends = [...named].filter(([, name]) => name.length >= before.length && before.every((word, index) => name[name.length - before.length + index] === word));
  const exact = ends.find(([, name]) => name.length === before.length);
  if (exact) return exact[0];
  return ends.length === 1 ? ends[0][0] : null;
}

/**
 * The records of a group that name one idea differently from the name at least usualShare of the records that name it
 * use, among at least minGroup of them and within the minority cap; a record that uses the usual name names the idea
 * the usual way, even when it also has related fields, and one that does not is left out when every name it uses is a
 * field some record that uses the usual name has beside it, which is then a field of its own rather than another name
 * for the idea. Nothing when no name is usual.
 * @param {{record: object, names: string[]}[]} named each record that names the idea, with the names it uses
 * @param {object} options
 * @returns {{usual: string, doing: object[], others: object[]}|null}
 */
function namedDifferently(named, options) {
  if (named.length < options.minGroup) return null;
  const usual = mostCommon(named.flatMap((member) => member.names));
  const doing = named.filter((member) => member.names.includes(usual));
  const beside = new Set(doing.flatMap((member) => member.names).filter((name) => name !== usual));
  const others = named.filter((member) => !member.names.includes(usual) && !member.names.every((name) => beside.has(name)));
  if (!others.length || doing.length / named.length < options.usualShare || others.length > minorityCap(named.length)) return null;
  return { usual, doing, others };
}

/**
 * The field-vocabulary findings: data records that name the same idea differently, like CreatedAt where the others use
 * DateCreated, isLoading where the others use loading, OrderId where the others use Id, count where the others use
 * total, or lastUsedOn where the others end a time in At. Compared among records of the same role and language: the
 * fixed ideas are timestamps of creation, update and deletion, loading flags, errors, a record's own id, a total count
 * (the total family of the synonym table, only among records of one role, since across records of no role the words
 * count different things) and the word that ends the name of a time field (At or On); a field whose
 * written type cannot hold a time, as timeType tells, names no time. Two ideas are read from the data instead. A
 * reference to another record is compared among all records of the language that name that record, as
 * referencedRecord tells, like BrandId where the others say CatalogBrandId. And among records of one role whose fields
 * are the same, in the same order, but one, the one field is an idea of its own when its names share their first word
 * and their written type, like BuyerUserId where the sibling events say BuyerIdentityGuid. A name is compared once its
 * case is set aside, as namedDifferently decides; a recognizer that is on can give more names for an idea in records
 * of one role, like status as a loading flag of a Redux slice. Names only, so these are never certain.
 * @param {{name: string, file: string, line: number, fields: string[], types?: Object<string, string>, role?: string}[]}
 *   dataRecords
 * @param {object} options
 * @param {Object<string, Object<string, string[]>>} [ideas] more names for an idea, by record role and idea
 * @returns {object[]}
 */
function fieldVocabulary(dataRecords, options, ideas = {}) {
  const level = levelOf('field-vocabulary', null, options);
  if (level === 'off') return [];
  const languageOf = (record) => (options.crossLanguage ? '' : languageName(record.file));
  const lasts = new Map();
  for (const record of dataRecords.filter((item) => !item.role && !stemOf(item.name).role)) {
    const key = `${languageOf(record)}\n${words(record.name).pop()}`;
    lasts.set(key, (lasts.get(key) || 0) + 1);
  }
  const groups = new Map();
  const languages = new Map();
  for (const record of dataRecords) {
    const language = languageOf(record);
    const shared = new Set([...lasts].filter(([key, count]) => count >= options.minGroup && key.startsWith(`${language}\n`)).map(([key]) => key.split('\n')[1]));
    const id = `${language}\n${recordRole(record, shared)}`;
    groups.set(id, [...(groups.get(id) || []), record]);
    languages.set(language, [...(languages.get(language) || []), record]);
  }
  const found = [];
  const report = (language, group, idea, named) => {
    const split = namedDifferently(named, options);
    if (!split) return;
    const examples = split.doing.slice(0, EXAMPLES).map(({ record }) => ({ ...recordPlace(record), by: null }));
    for (const { record, names } of split.others) {
      const value = names.join(', ');
      found.push({
        key: ['field-vocabulary', language, group, record.name, idea].join(' | '),
        rule: 'field-vocabulary',
        level: 'review',
        confidence: 'heuristic',
        group: `${group} records`,
        language,
        ...recordPlace(record),
        data: { identity: `type:${record.name}`, boundary: null },
        missing: [],
        extra: [value],
        order: [],
        usual: { share: `${split.doing.length}/${named.length}`, examples },
        weak: false,
        suppressed: null,
        text: [
          `${group} records${language ? ` (${language})` : ''}: ${named.length} name the ${idea}.`,
          `${split.doing.length} of ${named.length} call it ${split.usual}; ${record.name} calls it ${value}.`,
          examplesText(examples),
        ],
      });
    }
  };
  for (const [id, records] of groups) {
    const [language, role] = id.split('\n');
    for (const [idea, test, nameOf = fieldWords] of IDEAS) {
      if (SYNONYM_IDEAS.has(idea) && role === 'record') continue;
      const more = (ideas[role] && ideas[role][idea]) || [];
      const named = records.map((record) => {
        const { stem } = stemOf(record.name);
        const typed = (field) => !TIME_IDEAS.has(idea) || timeType((record.types || {})[field]);
        const hits = record.fields.filter((field) => typed(field) && (test(words(field), stem) || more.includes(fieldWords(field))));
        return hits.length ? { record, names: [...new Set(hits.map((field) => nameOf(field, stem)))].sort() } : null;
      }).filter(Boolean);
      report(language, role, idea, named);
    }
    const slots = new Map();
    for (const record of records.filter((item) => item.fields.length >= MIN_SIBLING_FIELDS)) {
      record.fields.forEach((field, index) => {
        const slot = record.fields.map((each, at) => (at === index ? '*' : each)).join('\n');
        slots.set(slot, [...(slots.get(slot) || []), { record, field }]);
      });
    }
    for (const members of slots.values()) {
      const usual = mostCommon(members.map((member) => member.field));
      const typeOf = (member) => (member.record.types || {})[member.field] || null;
      const usualType = typeOf(members.find((member) => member.field === usual));
      if (members.some((member) => member.field !== usual && (words(member.field)[0] !== words(usual)[0] || typeOf(member) !== usualType))) continue;
      const beside = members[0].record.fields.filter((field) => field !== members[0].field).join(', ');
      report(language, role, `field beside ${beside}`, members.map(({ record, field }) => ({ record, names: [fieldWords(field)] })));
    }
  }
  for (const [language, records] of languages) {
    const named = new Map(records.map((record) => [record.name, words(record.name)]));
    const byTarget = new Map();
    for (const record of records) {
      const { stem } = stemOf(record.name);
      const hits = new Map();
      for (const field of record.fields) {
        const target = referencedRecord(words(field), stem, named);
        if (target) hits.set(target, [...new Set([...(hits.get(target) || []), fieldWords(field)])].sort());
      }
      for (const [target, names] of hits) byTarget.set(target, [...(byTarget.get(target) || []), { record, names }]);
    }
    for (const [target, members] of byTarget) report(language, 'all', `id of ${target}`, members);
  }
  return found;
}

/**
 * The split-convention finding of a judged group with dimensions that have no usual way: one review entry with the
 * tally of each, and no flow flagged.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object|null}
 */
function splitConvention(group, stats, options) {
  const level = levelOf('split-convention', null, options);
  if (!stats.splits.length || level === 'off') return null;
  return {
    key: ['split-convention', groupWhere(group), group.key].join(' | '),
    rule: 'split-convention',
    level: 'review',
    confidence: 'certain',
    group: group.key,
    language: group.language,
    splits: stats.splits,
    suppressed: null,
    text: [`${group.key}: ${stats.n} flows compared${groupWhere(group) ? ` (${groupWhere(group)})` : ''}, with no usual way for ${stats.splits.map((split) => `${split.dimension} (${split.with} do, ${split.without} do not)`).join(', ')}.`],
  };
}

/**
 * A group as the report and --flows list it: its key, language, size, spread, whether it is judged, how many flows do
 * each operation, and its usual way.
 * @param {object} group
 * @param {object} stats
 * @param {boolean} judged
 * @returns {object}
 */
function groupSummary(group, stats, judged) {
  return {
    key: group.key,
    language: group.language,
    side: group.side || null,
    size: stats.n,
    functions: new Set(group.items.map((item) => item.anchor.key)).size,
    files: new Set(group.items.map((item) => item.anchor.file)).size,
    judged,
    counts: Object.fromEntries([...stats.counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))),
    usual: {
      ops: stats.usual,
      order: stats.order.map((pair) => [pair.first, pair.then]),
      sequence: stats.sequence,
      by: stats.by,
      route: stats.route,
      exemplar: stats.exemplar,
    },
    splits: stats.splits,
  };
}

/**
 * Compares the traced flows of a codebase. Resolved flows that start where data enters and leave at a sink, placed
 * ones only, as placed tells, and none of a script a tool runs, are put into groups by kind, apart by language and by
 * the side the function they are
 * compared at runs on; each group large and spread enough has a usual way, and the flows that differ from it in a few
 * places are findings: a usual step left out (missing-step), or turned off by a caller's literal argument
 * (conditional-step); a crash, a swallowed error or SQL text where the group has none (extra-step); two usual steps in
 * the opposite order (step-order); a port call made in place where the group makes it in another function
 * (layer-skip); an entry that writes or reads one record by its route key with no authorization where the group's
 * entries show it (missing-authorization). Flows on one port, with the port reads that only reach a return or a log,
 * none of a script a tool runs, are compared for crashing and swallowing, and for each other field of how what comes back is treated
 * (edge-handling). A dimension with no usual way is reported once per
 * group (split-convention). Two functions the duplication check matched where one leaves out a step the other does are
 * a drifted copy. One data identity reached by another route than usual (same-data-different-route), kept in another
 * owner than usual (data-owner) or sent with other fields than usual (shape-drift), and records of one role that name
 * one idea differently (field-vocabulary), are compared across groups, the first three among placed flows outside scripts only.
 * Flows whose entry or port call is in ignored code, or that carry an ignored record type, are left out: they never count in a group or its usual way, but each one
 * that differs from the usual way of its group gets the finding it would get, marked suppressed with the ignore
 * comment's reason. A read used with no null check that edge-handling reports at the function that uses it is not
 * reported again by missing-step at a function the same flow passes on to, and a read sent on with no projection that
 * missing-step reports where it leaves is not reported again by edge-handling, so each step left out of a read is
 * reported once, where it belongs. The steps done out of view are those the
 * configuration assumes when it names any (an empty
 * object assumes none), and otherwise those the recognizers find the startup code does for every request, so the
 * configuration overrides what the recognizers assume.
 * @param {ReturnType<import('./flows').buildFlows>} flows
 * @param {object} given thresholds, rule levels, assumed steps and crossLanguage
 * @param {object[]} [matches] the matches of analyze(), for drifted copies
 * @returns {{candidates: number, resolved: number, groups: object[], judged: object[], paired: object[],
 *   compared: {key: string, ops: string}[], findings: object[], handling: object[]}} compared holds each grouped flow
 *   that counts, by its key with no line numbers, with its operations in order; paired holds the items drifted copies
 *   are compared on; handling holds the usual handling of each judged group, as usualHandling gives it
 */
function compareFlows(flows, given, matches = []) {
  const recognized = flows.recognizers || { ideas: {}, assumed: {} };
  const options = { ...given, assume: given.assume || recognized.assumed };
  const records = new Map(flows.functions.map((record) => [record.key, record]));
  const ignoredData = flows.ignoredData || new Map();
  const identities = buildIdentities({ declarations: [], portCalls: flows.portCalls || [], routes: [] });
  const candidates = flows.traced.filter(isCandidate);
  const resolved = candidates.filter((flow) => flow.resolved);
  const all = resolved.filter(isGrouped).map((flow) => itemOf(flow, records, ignoredData));
  for (const item of all) item.data = identityOf(item, identities);
  const items = all.filter((item) => !item.left);
  const left = all.filter((item) => item.left);
  const quiet = resolved.filter(isQuietRead).map((flow) => itemOf(flow, records, ignoredData));
  const groups = [];
  const judged = [];
  const findings = [];
  const compared = [];
  const handling = [];
  const kinded = (item) => (placed(item.flow) && !item.script ? kindOf(item.flow) : null);
  for (const group of withLeft(groupBy(items, kinded, options), left, kinded, options)) {
    const stats = statsOf(group, options);
    const isOn = isJudged(group, options);
    groups.push(groupSummary(group, stats, isOn));
    compared.push(...group.items.map((item) => ({ key: flowKey(group, item), ops: item.ops.join('>') })));
    if (!isOn) continue;
    judged.push(group);
    const own = [...missingSteps(group, stats, options), ...extraSteps(group, stats, options), ...stepOrders(group, stats, options), ...layerSkips(group, stats, options), ...missingAuthorization(group, options)];
    findings.push(...own);
    handling.push(usualHandling(group, stats, own.filter(Boolean), records));
    const split = splitConvention(group, stats, options);
    if (split) findings.push(split);
  }
  const run = (item) => !item.script;
  const unwrappedReads = new Set(candidates.filter((flow) => flow.source.kind === 'net.in' && shownBack(flow, 'unwrapped')).flatMap((flow) => takenPath(flow.via).map((hop) => `${flow.source.port}|${hop.key}`)));
  const edges = edgeHandling([...items, ...quiet.filter((item) => !item.left)].filter(run), [...left, ...quiet.filter((item) => item.left)].filter(run), { ...options, unwrappedReads });
  judged.push(...edges.groups);
  const readAt = (finding, hop) => `${finding.flow.source.file}:${finding.flow.source.line}|${hop.key}`;
  const toldBy = (list, rule, op) => new Set(list.filter((finding) => finding && finding.rule === rule && finding.missing.includes(op)).flatMap((finding) => finding.flow.via.filter((hop) => hop.function === finding.function && hop.file === finding.file).map((hop) => readAt(finding, hop))));
  const guarded = toldBy(edges.findings, 'edge-handling', 'NULL_GUARD');
  const mapped = toldBy(findings, 'missing-step', 'MAP');
  const again = (finding, rule, op, told) => finding && finding.rule === rule && finding.missing.includes(op) && finding.flow.via.some((hop) => told.has(readAt(finding, hop)));
  findings.splice(0, findings.length, ...findings.filter((finding) => !again(finding, 'missing-step', 'NULL_GUARD', guarded)), ...edges.findings.filter((finding) => !again(finding, 'edge-handling', 'MAP', mapped)));
  const drifted = driftedCopies(all, matches, records, options);
  const known = items.filter((item) => placed(item.flow) && !item.script);
  const knownLeft = left.filter((item) => placed(item.flow) && !item.script);
  const portIds = new Set(flows.ports ? flows.ports.keys() : []);
  const portLayer = (hop) => hop.function.includes('.') && portIds.has(`${hop.file}#${hop.function.split(' > ')[0].split('.').slice(-2)[0]}`);
  findings.push(...drifted.findings, ...differentRoutes(known, knownLeft, options, portLayer), ...dataOwners(known, knownLeft, options), ...shapeDrift(known, knownLeft, options, (key) => identities.find(identities.add(key))), ...fieldVocabulary(flows.dataRecords || [], options, recognized.ideas));
  return { candidates: candidates.length, resolved: resolved.length, groups, judged, paired: drifted.paired, compared, findings: findings.filter(Boolean), handling };
}

/**
 * The usual handling of a judged group, for tags between the two checks: the functions the group's flows are compared
 * at, each by file, first line and name, those of them with a finding, and for each usual operation the functions
 * that do it.
 * @param {object} group
 * @param {object} stats
 * @param {object[]} found the group's findings
 * @param {Map<string, object>} records
 * @returns {{key: string, language: string, side: string|null, usual: string[], functions: string[], flagged: string[],
 *   doers: Object<string, string[]>}}
 */
function usualHandling(group, stats, found, records) {
  const placeOfKey = (key) => (records.has(key) ? `${records.get(key).file}\n${records.get(key).line}\n${records.get(key).name}` : null);
  const flagged = new Set(found.filter((finding) => finding.flow).map((finding) => finding.flowKey));
  return {
    key: group.key,
    language: group.language,
    side: group.side || null,
    usual: stats.usual,
    functions: [...new Set(group.items.map((item) => placeOfKey(item.anchor.key)).filter(Boolean))],
    flagged: [...new Set(group.items.filter((item) => flagged.has(flowKey(group, item))).map((item) => placeOfKey(item.anchor.key)).filter(Boolean))],
    doers: Object.fromEntries(stats.usual.map((op) => [op, [...new Set(group.items.map((item) => item.by.get(op)).filter(Boolean))]])),
  };
}

/**
 * What tells one flow from another in findings and groups: its source and sink, each by kind, function, file and line.
 * @param {{source: object, sink: object}} flow a traced flow or a finding's flow
 * @returns {string}
 */
function flowId(flow) {
  const end = (point) => `${point.kind}|${point.function}|${point.file}|${point.line}`;
  return `${end(flow.source)}>${end(flow.sink)}`;
}

module.exports = { compareFlows, flowId, groupWhere, RULES: Object.keys(LEVELS) };
