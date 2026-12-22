const { languageOf } = require('../extract');
const { commonSteps } = require('../sequence');
const { isErrorOp } = require('./taxonomy');

const SAME_AS = { TYPE_CHECK: 'VALIDATE' };
const FAILING = ['CRASH', 'SWALLOW'];
const WRAPPING = new Set(['HANDLE', 'PROPAGATE', 'CONVERT', 'SWALLOW', 'CRASH', 'TRANSACTION']);
const UNORDERED = new Set(['MAP|SORT', 'FILTER|MAP']);
const STEPS = new Set(['VALIDATE', 'MAP', 'NULL_GUARD', 'PAGINATE', 'FILTER', 'TRANSACTION', 'HANDLE', 'PROPAGATE', 'CONVERT']);
const LIST_STEPS = new Set(['PAGINATE', 'FILTER']);
const GATED_MISSING = new Set(['VALIDATE', 'MAP', 'TRANSACTION', 'HANDLE', 'PROPAGATE', 'CONVERT']);
const OPEN_SOURCES = new Set(['callee', 'param']);
const NO_SINKS = new Set(['call']);
const QUIET_SINKS = new Set(['return', 'log']);
const LEVELS = {
  'missing-step': 'gate',
  'extra-step': 'gate',
  'step-order': 'gate',
  'layer-skip': 'gate',
  'edge-handling': 'gate',
  'conditional-step': 'gate',
  'split-convention': 'review',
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
 * The language name of a file, or '' for a file no language reads.
 * @param {string} file
 * @returns {string}
 */
function languageName(file) {
  const lang = languageOf(file);
  return lang ? lang.name : '';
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
 * The facts of one flow the comparison reads: where it is compared, the operations it does under their compared
 * names, each once, in the order it first does them, which of them a name alone says and which the code shows for certain, the function that does each,
 * the operations a caller turns off, where it crosses the process edge and whether that is in the function it is
 * compared at, whether it is left out of the comparison, and whether it passes other ignored code. A flow is left out,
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
 * default. missing-step gates by default only for VALIDATE, MAP, TRANSACTION and error handling.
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
  return LEVELS[rule];
}

/**
 * A flow's steps as a report lists them: each function it passes through, with its place and what is done there.
 * @param {object} flow
 * @returns {string}
 */
function hopsText(flow) {
  return flow.via.map((hop) => `${hop.function} (${hop.file}:${hop.line}${hop.ops.length ? `: ${hop.ops.join(' > ')}` : ''})`).join(' > ');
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
 * A finding with the facts every rule reports: the rule, its level and how certain it is, the group, where the flow is
 * compared, the data it carries and the boundary it enters by, the flow with its steps, what differs, the usual way
 * with its share and examples, whether an ignore comment suppresses it, with that comment's reason, and the
 * explanation as sentences. key tells the finding from others across two versions of the code: the rule, the flow's
 * key and the operation, with no line numbers; flowKey is the flow's key alone.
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
  const level = configured === 'gate' && detail.certain && !item.flow.weak ? 'gate' : 'review';
  const { flow, anchor } = item;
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
      found.push(findingOf('missing-step', item, group, stats, { op, certain, missing: [op], share, examples, says }, options));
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
 * The edge-handling findings of the groups of flows that cross the process edge at one port: a flow that crashes or
 * swallows errors where the other flows on the same port do not. Left-out flows on the port that do so get the same
 * findings, suppressed.
 * @param {object[]} items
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
  }
  return { groups, findings };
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
 * (layer-skip). Flows on one port are compared for crashing and swallowing (edge-handling). A dimension with no usual
 * way is reported once per group (split-convention). Flows whose entry or port call is in ignored code, or that carry
 * an ignored record type, are left out: they never count in a group or its usual way, but each one that differs from
 * the usual way of its group gets the finding it would get, marked suppressed with the ignore comment's reason.
 * @param {object[]} traced
 * @param {object[]} functions the functions of buildFlows
 * @param {object} options thresholds, rule levels, assumed steps and crossLanguage
 * @param {Map<string, string|null>} [ignoredData] identity keys of ignored record types, with each one's reason
 * @returns {{candidates: number, resolved: number, groups: object[], judged: object[],
 *   compared: {key: string, ops: string}[], findings: object[]}} compared holds each grouped flow that counts, by its
 *   key with no line numbers, with its operations in order
 */
function compareFlows(traced, functions, options, ignoredData = new Map()) {
  const records = new Map(functions.map((record) => [record.key, record]));
  const candidates = traced.filter(isCandidate);
  const resolved = candidates.filter((flow) => flow.resolved);
  const all = resolved.filter(isGrouped).map((flow) => itemOf(flow, records, ignoredData));
  const items = all.filter((item) => !item.left);
  const left = all.filter((item) => item.left);
  const groups = [];
  const judged = [];
  const findings = [];
  const compared = [];
  for (const group of withLeft(groupBy(items, (item) => kindOf(item.flow), options), left, (item) => kindOf(item.flow), options)) {
    const stats = statsOf(group, options);
    const isOn = isJudged(group, options);
    groups.push(groupSummary(group, stats, isOn));
    compared.push(...group.items.map((item) => ({ key: flowKey(group, item), ops: item.ops.join('>') })));
    if (!isOn) continue;
    judged.push(group);
    findings.push(...missingSteps(group, stats, options), ...extraSteps(group, stats, options), ...stepOrders(group, stats, options), ...layerSkips(group, stats, options));
    const split = splitConvention(group, stats, options);
    if (split) findings.push(split);
  }
  const edges = edgeHandling(items, left, options);
  judged.push(...edges.groups);
  findings.push(...edges.findings);
  return { candidates: candidates.length, resolved: resolved.length, groups, judged, compared, findings: findings.filter(Boolean) };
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
