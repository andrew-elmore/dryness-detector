const { languageName } = require('../extract');
const { commonSteps } = require('../sequence');
const { isErrorOp } = require('./taxonomy');
const { words, saysAuth, stemOf, buildIdentities } = require('./identity');

const SAME_AS = { TYPE_CHECK: 'VALIDATE' };
const FAILING = ['CRASH', 'SWALLOW'];
const HANDLING = ['HANDLE', 'PROPAGATE', 'CONVERT'];
const DRIFT_STEPS = ['VALIDATE', 'AUTHORIZE', 'MAP', 'TRANSACTION'];
const EDGE_OPS = ['NULL_GUARD', 'MAP', 'PARSE'];
const EDGE_STEPS = { awaited: 'await', 'result unwrapped': 'unwrap' };
const STRONG_KEY = /^(type|store|endpoint):/;
const OPEN_WORDS = new Set(['anonymous']);
const SYNONYMS = [['error', 'message', 'detail', 'error_message'], ['items', 'data', 'results', 'records'], ['total', 'count', 'total_count']];
const MIN_SYNONYM_OBJECTS = 8;
const TIME_WORDS = ['at', 'on', 'date', 'time', 'timestamp', 'utc', 'dt', 'when'];
const IDEAS = [
  ['created timestamp', (list) => timestamp(list, ['created', 'creation'])],
  ['updated timestamp', (list) => timestamp(list, ['updated', 'modified', 'modification'])],
  ['deleted timestamp', (list) => timestamp(list, ['deleted', 'deletion'])],
  ['loading flag', (list) => list.some((word) => ['loading', 'fetching', 'pending', 'busy', 'saving', 'submitting'].includes(word))],
  ['error', (list) => list.some((word) => ['error', 'errors', 'failure', 'err'].includes(word))],
  ['id', (list, stem) => (list.length === 1 && ['id', 'uuid', 'guid'].includes(list[0])) || (list.length === 2 && list[0] === stem && list[1] === 'id')],
];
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
 * The facts of one flow the comparison reads: where it is compared, the operations it does under their compared
 * names, each once, in the order it first does them, which of them a name alone says and which the code shows for certain, the function that does each,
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
  flow.via.forEach((hop, index) => {
    for (const op of hop.ops) if (!skipped.some((item) => item.hop === index && item.op === canonical(op))) present.add(canonical(op));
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
  return {
    flow,
    language: languageName(anchor.file),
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
 * Items gathered into groups by a key; items of different languages stay apart unless crossLanguage is set.
 * @param {object[]} items
 * @param {(item: object) => string|null} keyOf
 * @param {object} options
 * @returns {{key: string, language: string, items: object[]}[]}
 */
function groupBy(items, keyOf, options) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const language = options.crossLanguage ? '' : item.language;
    const id = `${language}\n${key}`;
    if (!groups.has(id)) groups.set(id, { key, language, items: [] });
    groups.get(id).items.push(item);
  }
  return [...groups.values()];
}

/**
 * Groups with the items left out of the comparison that share each one's key and language, as left; they are judged
 * against a group's usual way but never count in it.
 * @param {{key: string, language: string, items: object[]}[]} groups
 * @param {object[]} left
 * @param {(item: object) => string|null} keyOf
 * @param {object} options
 * @returns {{key: string, language: string, items: object[], left: object[]}[]}
 */
function withLeft(groups, left, keyOf, options) {
  const byId = new Map(groupBy(left, keyOf, options).map((group) => [`${group.language}\n${group.key}`, group.items]));
  return groups.map((group) => ({ ...group, left: byId.get(`${group.language}\n${group.key}`) || [] }));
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
 * order, the function most flows use for each usual operation, where flows usually cross the process edge, the most
 * common sequence and its shortest flow, and the dimensions split between two ways.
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
  const routed = items.filter((item) => item.direct !== null);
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
 * it starts neither at a value the code holds, like a field or a module-level value, nor at a port whose kind no call
 * shows, like one known only because its calls are awaited, and it ends neither at such a port nor only in an error
 * or a log. Flows of those kinds mix unrelated data, so what they differ in is listed for review only.
 * @param {object} flow
 * @returns {boolean}
 */
function settled(flow) {
  return !/^(held|port\.)/.test(flow.source.kind) && !flow.sink.kind.startsWith('port.') && !QUIET_ENDS.has(flow.sink.kind);
}

/**
 * A finding with the facts every rule reports: the rule, its level and how certain it is, the group, where the flow is
 * compared, the data it carries and the boundary it enters by, the flow with its steps, what differs, the usual way
 * with its share and examples, whether an ignore comment suppresses it, with that comment's reason, and the
 * explanation as sentences. key tells the finding from others across two versions of the code: the rule, the flow's
 * key and the operation, with no line numbers; flowKey is the flow's key alone. A finding gates only when its rule's
 * level is gate, what differs is certain and the flow is linked by more than names; with the default level it must
 * also be a case the rule does not keep for review (reviewOnly) on a settled flow, as settled tells, while a level the
 * config file sets for the rule or the rule and operation applies to every flow. Otherwise it is for review.
 * @param {string} rule
 * @param {object} item
 * @param {object} group
 * @param {object} stats
 * @param {{op?: string|null, certain: boolean, missing?: string[], extra?: string[], order?: string[], share: string,
 *   examples: object[], says: string[], reviewOnly?: boolean}} detail
 * @param {object} options
 * @returns {object|null} null when the rule is off
 */
function findingOf(rule, item, group, stats, detail, options) {
  const configured = levelOf(rule, detail.op || null, options);
  if (configured === 'off') return null;
  const { flow, anchor } = item;
  const rules = options.rules || {};
  const chosen = Boolean(rules[rule] || (detail.op && rules[`${rule}:${detail.op}`]));
  const level = configured === 'gate' && detail.certain && !flow.weak && (chosen || (!detail.reviewOnly && settled(flow))) ? 'gate' : 'review';
  const boundary = anchor.entry ? `${anchor.entry.verb || 'ANY'} ${anchor.entry.path}` : null;
  const end = (point) => ({ kind: point.kind, function: point.function, file: point.file, line: point.line });
  const text = [
    `${group.key}: ${stats.n} flows compared${group.language ? ` (${group.language})` : ''}.`,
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
 * Whether a missing step is covered out of view: the config assumes it for the flow's source kind, or the flow passes
 * ignored code, which may do it.
 * @param {object} item
 * @param {string} op
 * @param {object} options
 * @returns {boolean}
 */
function cleared(item, op, options) {
  const kinds = (options.assume && options.assume[op]) || [];
  const source = item.flow.source.kind;
  return kinds.some((kind) => source === kind || source.startsWith(`${kind}.`)) || item.passesIgnored;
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
 * The missing-step and conditional-step findings of a judged group: for each usual step (validation, a null guard,
 * projection, error handling, a transaction, and paging or filtering of a many-record read), the flows that leave it
 * out, when they are at most the minority cap. An error operation counts as left out only by a flow that does no error
 * handling at all; one that a caller turns off with a literal argument is a conditional step. A usual operation only a
 * name says is review only, and only in a group of heuristicMinGroup flows or more. Left-out flows of the group that
 * leave the step out get the same findings, suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function missingSteps(group, stats, options) {
  const found = [];
  for (const op of stats.usual) {
    if (!STEPS.has(op)) continue;
    const lacks = (item) => !item.present.has(op) && !(isErrorOp(op) && handlesErrors(item)) && (!LIST_STEPS.has(op) || item.flow.cardinality === 'many');
    const lacking = group.items.filter(lacks);
    if (lacking.length > minorityCap(stats.n)) continue;
    const certain = (stats.certainCounts.get(op) || 0) / stats.n >= options.usualShare;
    if (!certain && stats.n < options.heuristicMinGroup) continue;
    const doing = group.items.filter((item) => item.present.has(op));
    const examples = examplesOf(doing, (item) => item.by.get(op));
    const share = `${doing.length}/${stats.n}`;
    for (const item of [...lacking, ...group.left.filter(lacks)]) {
      if (cleared(item, op, options)) continue;
      const turnedOff = item.skipped.find((skip) => skip.op === op);
      if (turnedOff) {
        const at = item.flow.via[turnedOff.hop];
        const caller = item.flow.via[turnedOff.hop - 1];
        const says = [`${at.function} (${at.file}) does ${op} only under a test of a parameter, and ${caller.function} (${caller.file}:${caller.line}) passes a literal that turns it off.`, `${doing.length} of ${stats.n} flows of this kind do ${op}.`];
        found.push(findingOf('conditional-step', item, group, stats, { op, certain, missing: [op], share, examples, says }, options));
        continue;
      }
      const says = [`${doing.length} of ${stats.n} flows of this kind do ${op}; this one does not.`, ...missingText(item.ops, stats.sequence, item.flow.sink.kind).filter((line) => line.op === op).map((line) => line.text)];
      const reviewOnly = op === 'VALIDATE' && !item.flow.source.kind.startsWith('external');
      found.push(findingOf('missing-step', item, group, stats, { op, certain, missing: [op], share, examples, says, reviewOnly }, options));
    }
  }
  return found;
}

/**
 * The flows of a group that crash or swallow errors where the group does not: an operation of CRASH or SWALLOW that at
 * most rareShare of the flows do, while at least usualShare of them do neither, within the minority cap. The left-out
 * flows of the group that do the operation are listed with them.
 * @param {{items: object[], left: object[]}} group
 * @param {object} options
 * @returns {{op: string, flows: object[], others: object[]}[]}
 */
function rareFailures(group, options) {
  const { items } = group;
  const n = items.length;
  const calm = items.filter((item) => !FAILING.some((op) => item.present.has(op)));
  if (calm.length / n < options.usualShare) return [];
  return FAILING.map((op) => ({ op, flows: items.filter((item) => item.present.has(op)), others: calm }))
    .filter((entry) => entry.flows.length / n <= options.rareShare && entry.flows.length <= minorityCap(n))
    .map((entry) => ({ ...entry, flows: [...entry.flows, ...group.left.filter((item) => item.present.has(entry.op))] }));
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
  if (stores.length && raw.length / stores.length <= options.rareShare && typed.length / stores.length >= options.usualShare && raw.length <= minorityCap(stores.length)) {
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
 * The layer-skip findings of a judged group: a flow whose own entry, or the function it is compared at, makes the port
 * call itself while at least usualShare of the group's flows that cross the process edge do it in another function,
 * within the minority cap. A flow linked by name only never makes this finding gate. Left-out flows of the group that
 * make the port call in place get the same findings, suppressed.
 * @param {object} group
 * @param {object} stats
 * @param {object} options
 * @returns {object[]}
 */
function layerSkips(group, stats, options) {
  const routed = group.items.filter((item) => item.direct !== null);
  const direct = routed.filter((item) => item.direct);
  const through = routed.filter((item) => !item.direct);
  if (!routed.length || through.length / routed.length < options.usualShare || direct.length > minorityCap(routed.length)) return [];
  const examples = examplesOf(through, (item) => item.portFunction);
  return [...direct, ...group.left.filter((item) => item.direct)].map((item) => {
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
 * The flows that read from a port and pass through a function, on their way from the port call or back to it as a
 * call's result, other than those that end in an error, which are the failure path and not what comes back being used.
 * @param {object[]} items
 * @param {string} port
 * @param {string} key the function's key
 * @returns {object[]}
 */
function readsThrough(items, port, key) {
  return items.filter((item) => item.flow.source.port === port && item.flow.sink.kind !== 'error' && item.flow.via.some((hop) => hop.key === key));
}

/**
 * What the flows of one function on a port do with what comes back from the edge, one field at a time: which error
 * handling they do, unless they crash or swallow errors, which rareFailures compares, and whether a failure is
 * recorded into a holder; and, for the flows that read from the port through the function, whether they check what
 * comes back for null, reshape or parse it, whether the port call is awaited and whether a field is read from what
 * comes back, like .data, in the function that makes the call or in the callers it is handed back to. A flow that
 * only hands what comes back on as a returned value or to a log leaves its errors, the steps done to it and whether
 * it is awaited to code out of view, so it tells only whether a field is read from what comes back, which shapes what
 * it hands on.
 * @param {object[]} flows the items of one function on the port
 * @param {object[]} reads the items that read from the port through the function, as readsThrough gives them
 * @returns {Object<string, string>}
 */
function edgeFields(flows, reads) {
  const has = (op, list) => list.some((item) => item.present.has(op));
  const handling = flows.filter((item) => !isQuietRead(item.flow));
  const used = reads.filter((item) => !isQuietRead(item.flow));
  return {
    ...(!handling.length || FAILING.some((op) => has(op, handling)) ? {} : { 'error handling': HANDLING.filter((op) => has(op, handling)).join(' and ') || 'none' }),
    ...(used.length ? Object.fromEntries(EDGE_OPS.map((op) => [op, has(op, used) ? 'yes' : 'no'])) : {}),
    ...(used.length ? { awaited: used.some((item) => shownBack(item.flow, 'awaited')) ? 'yes' : 'no' } : {}),
    ...(reads.length ? { 'result unwrapped': reads.some((item) => shownBack(item.flow, 'unwrapped')) ? 'yes' : 'no' } : {}),
    ...(handling.length ? { 'failure recorded': handling.some((item) => item.present.has('HANDLE') && item.flow.sink.kind === 'held') ? 'yes' : 'no' } : {}),
  };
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
 * minority cap: other error handling where the others handle errors, or leaving out a step the others do. A function
 * that handles errors where the others show no handling does more than they do and is not listed. Each field is
 * compared alone, so one difference gives one finding. Left-out functions on the port that differ get the same
 * findings, suppressed.
 * @param {object} group a port group, with its left-out items
 * @param {object} options
 * @returns {object[]}
 */
function edgeDifferences(group, options) {
  const port = group.key.replace(/^port /, '');
  const members = byAnchor(group.items).map((member) => ({ ...member, fields: edgeFields(member.items, readsThrough(group.items, port, member.key)) }));
  const outside = byAnchor(group.left).map((member) => ({ ...member, fields: edgeFields(member.items, readsThrough([...group.items, ...group.left], port, member.key)) }));
  if (members.length < options.minFunctions) return [];
  const found = [];
  for (const field of new Set(members.flatMap((member) => Object.keys(member.fields)))) {
    const valued = members.filter((member) => field in member.fields);
    if (valued.length < options.minFunctions) continue;
    const usual = mostCommon(valued.map((member) => member.fields[field]));
    const doing = valued.filter((member) => member.fields[field] === usual);
    const others = valued.filter((member) => member.fields[field] !== usual);
    const differing = [...others, ...outside.filter((other) => field in other.fields && other.fields[field] !== usual)];
    if (!differing.length || doing.length / valued.length < options.usualShare || others.length > minorityCap(valued.length)) continue;
    if (field === 'error handling' ? usual === 'none' : usual !== 'yes') continue;
    const examples = examplesOf(doing.map((member) => member.items[0]), () => null);
    for (const member of differing) {
      const item = member.items[0];
      const value = member.fields[field];
      const diff = edgeDiff(field, usual, value);
      const certain = !EDGE_OPS.includes(field) || member.items.some((each) => each.certain.has(field)) || doing.some((each) => each.items.some((one) => one.certain.has(field)));
      const says = [`On port ${port}, ${doing.length} of ${valued.length} functions show ${edgeText(field, usual)}; ${item.anchor.function} shows ${edgeText(field, value)}.`];
      found.push(findingOf('edge-handling', item, group, { n: group.items.length }, { ...diff, certain, share: `${doing.length}/${valued.length}`, examples, says }, options));
    }
  }
  return found;
}

/**
 * The edge-handling findings of the groups of flows that cross the process edge at one port: a flow that crashes or
 * swallows errors where the other flows on the same port do not, and a function that treats what comes back from the
 * port differently from the others in one field, as edgeDifferences tells. Left-out flows on the port that do so get
 * the same findings, suppressed.
 * @param {object[]} items the grouped items and those of quiet port reads, as isQuietRead tells
 * @param {object[]} left the items left out of the comparison
 * @param {object} options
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
    for (const { op, flows, others } of rareFailures(group, options)) {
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
 * with the keys a port call names together; null for a flow that names none.
 * @param {object} item
 * @param {import('./identity').Identities} identities
 * @returns {string|null}
 */
function identityOf(item, identities) {
  const key = item.flow.identity.find((each) => STRONG_KEY.test(each));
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
 * and a few by another. A route is the first function on the way to the port call that more than one of them passes
 * through, or else the function that makes the port call, or the function's own port call, with the port and whether
 * the call carries SQL text. Compared per function, among at least minGroup functions; left-out functions that take
 * another route get the same findings, suppressed.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @returns {object[]}
 */
function differentRoutes(items, left, options) {
  const keyOf = (item) => (item.data && edgeOf(item) ? `${edgeOf(item).direction} ${item.data}` : null);
  const found = [];
  for (const group of withLeft(groupBy(items, keyOf, options), left, keyOf, options)) {
    const members = byAnchor(group.items);
    if (!enoughMembers(members, options)) continue;
    const uses = new Map();
    for (const member of members) for (const key of new Set(stepsToPort(member.items[0]).map((hop) => hop.key))) uses.set(key, (uses.get(key) || 0) + 1);
    const routeOf = (item) => {
      const steps = stepsToPort(item);
      const end = edgeOf(item);
      const hop = steps.find((step) => uses.get(step.key) > 1) || steps[steps.length - 1];
      return `${hop ? `through ${hop.function}` : 'by its own port call'} on ${end.port}${end.sql ? ' with SQL text' : ''}`;
    };
    const routed = (member) => ({ ...member, value: routeOf(member.items[0]) });
    const split = minorityOf(members.map(routed), byAnchor(group.left).map(routed), options);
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
 * The owner a function keeps data it reads in: the holder of a flow of it that is kept, with a field of an instance or
 * a module-level value named by its kind, or else a local value.
 * @param {object[]} flows the items of one function for one data identity
 * @returns {string}
 */
function ownerOf(flows) {
  const kept = flows.find((item) => item.flow.sink.kind === 'held' && item.flow.sink.holder);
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
 * flows first, as settled tells, and says how many other near-copies it differs from in that step. Every item compared
 * this way counts as eligible. Block matches are left out.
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
 * Whether a field name, as its words, names when one event happened: a word for the event, like created, alone or
 * with a word for a time, like CreatedAt, DateCreated or created_on, but not who made it happen, like CreatedBy.
 * @param {string[]} list
 * @param {string[]} events
 * @returns {boolean}
 */
function timestamp(list, events) {
  return list.some((word) => events.includes(word)) && (list.length === 1 || list.some((word) => TIME_WORDS.includes(word)));
}

/**
 * The shape-drift findings: the same data identity leaving through the same kind of sink with fields no other function
 * sends, or without fields every other function sends; and, across the literal objects one kind of sink is handed,
 * a name from a small table of synonyms, like message where the others use error, or data where the others use items.
 * Compared per function, among at least minGroup functions for one identity and at least eight for a synonym; left-out
 * functions that differ get the same findings, suppressed.
 * @param {object[]} items
 * @param {object[]} left
 * @param {object} options
 * @returns {object[]}
 */
function shapeDrift(items, left, options) {
  const fieldsOf = (member) => ({ ...member, fields: member.items[0].flow.sink.fields });
  const shaped = (item) => Boolean(item.flow.sink.fields && item.flow.sink.fields.length);
  const keyOf = (item) => (shaped(item) && item.data ? `${item.flow.sink.kind} ${item.data}` : null);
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
    for (const family of SYNONYMS) {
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
 * response, state for a name that ends in State, or record for any other.
 * @param {{name: string, role?: string}} record
 * @returns {string}
 */
function recordRole(record) {
  if (record.role) return record.role;
  const { role } = stemOf(record.name);
  if (role) return role;
  return words(record.name).pop() === 'state' ? 'state' : 'record';
}

/**
 * The field-vocabulary findings: data records of the same role and language that name the same idea differently,
 * like CreatedAt where the others use DateCreated, isLoading where the others use loading, or OrderId where the others
 * use Id. Ideas are timestamps of creation, update and deletion, loading flags, errors and a record's own id. A name
 * is compared once its case is set aside, among at least minGroup records that name the idea. The usual name is the
 * one most of those records use; a record that uses it names the idea the usual way, even when it also has related
 * fields, like CreatedBy beside CreatedAt or saving beside loading, and one that does not is listed with the names it
 * uses instead. A recognizer that is on can give more names for an idea in records of one role, like status as a
 * loading flag of a Redux slice. Names only, so these are never certain.
 * @param {{name: string, file: string, line: number, fields: string[], role?: string}[]} dataRecords
 * @param {object} options
 * @param {Object<string, Object<string, string[]>>} [ideas] more names for an idea, by record role and idea
 * @returns {object[]}
 */
function fieldVocabulary(dataRecords, options, ideas = {}) {
  const level = levelOf('field-vocabulary', null, options);
  if (level === 'off') return [];
  const groups = new Map();
  for (const record of dataRecords) {
    const id = `${options.crossLanguage ? '' : languageName(record.file)}\n${recordRole(record)}`;
    groups.set(id, [...(groups.get(id) || []), record]);
  }
  const found = [];
  for (const [id, records] of groups) {
    const [language, role] = id.split('\n');
    for (const [idea, test] of IDEAS) {
      const more = (ideas[role] && ideas[role][idea]) || [];
      const named = records.map((record) => {
        const { stem } = stemOf(record.name);
        const hits = record.fields.filter((field) => test(words(field), stem) || more.includes(fieldWords(field)));
        return hits.length ? { record, names: [...new Set(hits.map((field) => fieldWords(field, stem)))].sort() } : null;
      }).filter(Boolean);
      if (named.length < options.minGroup) continue;
      const usual = mostCommon(named.flatMap((member) => member.names));
      const doing = named.filter((member) => member.names.includes(usual));
      const others = named.filter((member) => !member.names.includes(usual));
      if (!others.length || doing.length / named.length < options.usualShare || others.length > minorityCap(named.length)) continue;
      const examples = doing.slice(0, EXAMPLES).map(({ record }) => ({ ...recordPlace(record), by: null }));
      for (const { record, names } of others) {
        const value = names.join(', ');
        found.push({
          key: ['field-vocabulary', language, role, record.name, idea].join(' | '),
          rule: 'field-vocabulary',
          level: 'review',
          confidence: 'heuristic',
          group: `${role} records`,
          language,
          ...recordPlace(record),
          data: { identity: `type:${record.name}`, boundary: null },
          missing: [],
          extra: [value],
          order: [],
          usual: { share: `${doing.length}/${named.length}`, examples },
          weak: false,
          suppressed: null,
          text: [
            `${role} records${language ? ` (${language})` : ''}: ${named.length} name the ${idea}.`,
            `${doing.length} of ${named.length} call it ${usual}; ${record.name} calls it ${value}.`,
            examplesText(examples),
          ],
        });
      }
    }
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
    key: ['split-convention', group.language, group.key].join(' | '),
    rule: 'split-convention',
    level: 'review',
    confidence: 'certain',
    group: group.key,
    language: group.language,
    splits: stats.splits,
    suppressed: null,
    text: [`${group.key}: ${stats.n} flows compared${group.language ? ` (${group.language})` : ''}, with no usual way for ${stats.splits.map((split) => `${split.dimension} (${split.with} do, ${split.without} do not)`).join(', ')}.`],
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
 * Compares the traced flows of a codebase. Resolved flows that start where data enters and leave at a sink are put
 * into groups by kind; each group large and spread enough has a usual way, and the flows that differ from it in a few
 * places are findings: a usual step left out (missing-step), or turned off by a caller's literal argument
 * (conditional-step); a crash, a swallowed error or SQL text where the group has none (extra-step); two usual steps in
 * the opposite order (step-order); a port call made in place where the group makes it in another function
 * (layer-skip); an entry that writes or reads one record by its route key with no authorization where the group's
 * entries show it (missing-authorization). Flows on one port, with the port reads that only reach a return or a log,
 * are compared for crashing and swallowing, and for each other field of how what comes back is treated
 * (edge-handling). A dimension with no usual way is reported once per
 * group (split-convention). Two functions the duplication check matched where one leaves out a step the other does are
 * a drifted copy. One data identity reached by another route than usual (same-data-different-route), kept in another
 * owner than usual (data-owner) or sent with other fields than usual (shape-drift), and records of one role that name
 * one idea differently (field-vocabulary), are compared across groups. Flows whose entry or port call is in ignored
 * code, or that carry an ignored record type, are left out: they never count in a group or its usual way, but each one
 * that differs from the usual way of its group gets the finding it would get, marked suppressed with the ignore
 * comment's reason. The steps done out of view are those the configuration assumes when it names any (an empty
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
  for (const group of withLeft(groupBy(items, (item) => kindOf(item.flow), options), left, (item) => kindOf(item.flow), options)) {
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
  const edges = edgeHandling([...items, ...quiet.filter((item) => !item.left)], [...left, ...quiet.filter((item) => item.left)], options);
  judged.push(...edges.groups);
  findings.push(...edges.findings);
  const drifted = driftedCopies(all, matches, records, options);
  findings.push(...drifted.findings, ...differentRoutes(items, left, options), ...dataOwners(items, left, options), ...shapeDrift(items, left, options), ...fieldVocabulary(flows.dataRecords || [], options, recognized.ideas));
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
 * @returns {{key: string, language: string, usual: string[], functions: string[], flagged: string[],
 *   doers: Object<string, string[]>}}
 */
function usualHandling(group, stats, found, records) {
  const placeOfKey = (key) => (records.has(key) ? `${records.get(key).file}\n${records.get(key).line}\n${records.get(key).name}` : null);
  const flagged = new Set(found.filter((finding) => finding.flow).map((finding) => finding.flowKey));
  return {
    key: group.key,
    language: group.language,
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

module.exports = { compareFlows, flowId, RULES: Object.keys(LEVELS) };
