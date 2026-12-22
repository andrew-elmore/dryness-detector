const { compareFlows, flowId, groupWhere, RULES } = require('./flow/compare');
const { simpleName } = require('./flow/identity');

const DEFAULTS = {
  minGroup: 6,
  minFunctions: 3,
  minFiles: 2,
  usualShare: 0.8,
  orderShare: 0.9,
  rareShare: 0.1,
  heuristicMinGroup: 10,
  rules: {},
  crossLanguage: false,
};

/**
 * The consistency check of a codebase: its traced flows compared in groups of the same kind, the findings that gate
 * and those only for review, and the inconsistency percent. Eligible flows are the resolved flows of the groups large
 * and spread enough to be judged, and those drifted copies are compared on; a deviating flow is an eligible one with
 * at least one gated finding, counted once. The percent is rounded to two decimals the way duplication is, so a limit
 * is checked against the number shown. The resolved share is the share of flows that start where data enters and pass
 * only linked calls. Findings an ignore comment suppresses are listed apart, with its reason, and never count. Given
 * the duplication groups as the report numbers them, the tags tie both reports together, as crossLinks tells.
 * @param {{flows: ReturnType<import('./flow/flows').buildFlows>, matches?: object[], duplicationGroups?: object[],
 *   options?: object}} input flows is what buildFlows returns; matches are the matches of analyze(), for drifted
 *   copies; duplicationGroups are the groups of analyze() in the order the report lists them; options override the
 *   thresholds (minGroup, minFunctions, minFiles, usualShare, orderShare, rareShare, heuristicMinGroup), rule levels
 *   (rules), steps done out of view per source kind (assume, which when given replaces the steps the recognizers find
 *   the startup code does) and crossLanguage; a key set to undefined keeps its default
 * @returns {{groups: object[], findings: object[], review: object[], suppressed: object[], eligible: number,
 *   deviating: number, inconsistency: number, resolvedShare: number, judgedGroups: number,
 *   compared: {key: string, ops: string}[], tags: object[]}} compared holds each grouped flow that counts, by its key
 *   with no line numbers, with its operations in order, so two versions of the code can be compared
 */
function analyzeConsistency({ flows, matches = [], duplicationGroups = [], options = {} }) {
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  const settings = { ...DEFAULTS, ...given };
  const result = compareFlows(flows, settings, matches);
  const counted = result.findings.filter((finding) => !finding.suppressed);
  const findings = counted.filter((finding) => finding.level === 'gate');
  const review = counted.filter((finding) => finding.level === 'review');
  const eligible = new Set([...result.judged.flatMap((group) => group.items), ...result.paired]);
  const gated = new Set(findings.map((finding) => flowId(finding.flow)));
  const deviating = [...eligible].filter((item) => gated.has(flowId(item.flow))).length;
  return {
    groups: result.groups,
    findings,
    review,
    suppressed: result.findings.filter((finding) => finding.suppressed),
    eligible: eligible.size,
    deviating,
    inconsistency: eligible.size ? Math.round((deviating / eligible.size) * 10000) / 100 : 0,
    resolvedShare: result.candidates ? Math.round((result.resolved / result.candidates) * 10000) / 10000 : 1,
    judgedGroups: result.judged.length,
    compared: result.compared,
    tags: crossLinks(duplicationGroups, counted, result.handling),
  };
}

/**
 * Where a function is, as one text, from a duplication unit or from a place a finding names, so the two checks can be
 * joined: its file, first line and qualified name.
 * @param {{file: string, startLine?: number, line?: number, name?: string, function?: string}} place
 * @returns {string}
 */
function placeText(place) {
  return `${place.file}\n${place.startLine === undefined ? place.line : place.startLine}\n${place.name === undefined ? place.function : place.name}`;
}

/**
 * The tags that tie a duplication group of functions to the consistency check, each with the group's number in the
 * report: a drifted copy, when a drifted-copy finding is about two of its members, which also gets the group's number
 * and a line that names it; any other finding with two or more examples of the usual handling done in its members, or
 * by them, gets the group's number and a line that says the usual handling is copied; consistent but copied, when at
 * least half of the functions, two or more, that do a usual operation of a judged group are near-copies in it; and
 * matches the usual handling, when every member is a function the flows of one judged group with a usual way are
 * compared at, and none of them has a finding there. A name is a member's when it is the member's qualified name, or,
 * written with no qualifier, its last plain name.
 * @param {object[]} groups the duplication groups in the order the report lists them
 * @param {object[]} findings the consistency findings that count, gated and review
 * @param {object[]} handling the usual handling of each judged group
 * @returns {{duplicationGroup: number, tag: string, consistencyGroup: string, language: string, text: string}[]}
 */
function crossLinks(groups, findings, handling) {
  const tags = [];
  groups.forEach((group, index) => {
    if (group.block) return;
    const number = index + 1;
    const places = group.members.map((member) => placeText(member.unit));
    const qualified = new Set(group.members.map((member) => member.unit.name));
    const plain = new Set(group.members.map((member) => simpleName(member.unit.name)));
    const isMember = (name) => qualified.has(name) || (simpleName(name) === name && plain.has(name));
    const tag = (kind, usual, text) => tags.push({ duplicationGroup: number, tag: kind, consistencyGroup: usual.key || usual.group, language: usual.language, text });
    for (const finding of findings.filter((item) => item.rule === 'drifted-copy' && item.related.duplication.functions.every((place) => places.includes(placeText(place))))) {
      finding.related.duplicationGroup = number;
      finding.text.push(`The two functions are duplication group ${number}: share the code once and keep the step in it.`);
      tag('drifted copy', finding, `drifted copy: ${finding.function} ${[...finding.missing.map((op) => `leaves out ${op}`), ...finding.extra.map((op) => `does ${op}`)].join(', ')} where the other copy does not (${finding.file}:${finding.line}, ${finding.group}).`);
    }
    for (const finding of findings.filter((item) => item.flow && item.rule !== 'drifted-copy' && item.usual && !(item.related && item.related.duplicationGroup))) {
      const copied = finding.usual.examples.filter((example) => [example.by, example.function].some((name) => name && isMember(name)));
      if (copied.length < 2) continue;
      finding.related = { ...(finding.related || {}), duplicationGroup: number };
      finding.text.push(`The usual handling is copied in ${group.members.length} places (duplication group ${number}): extract it and call it here.`);
    }
    for (const usual of handling) {
      for (const [op, doers] of Object.entries(usual.doers)) {
        const copied = doers.filter(isMember);
        if (copied.length >= 2 && copied.length * 2 >= doers.length) tag('consistent but copied', usual, `consistent but copied: ${op}, part of the usual way of ${usual.key}, is done by near-copies ${copied.join(', ')}; extract the shared handling.`);
      }
      if (usual.usual.length && places.every((place) => usual.functions.includes(place) && !usual.flagged.includes(place))) tag('matches the usual handling', usual, `matches the usual handling of ${usual.key}${groupWhere(usual) ? ` (${groupWhere(usual)})` : ''}: ${usual.usual.join(' > ')}.`);
    }
  });
  return tags;
}

/**
 * The usual way of a group as two versions of the code are compared on it: its usual operations, their order and the
 * dimensions with no usual way; null for a group that is missing or not judged.
 * @param {object|undefined} group a group of analyzeConsistency
 * @returns {{ops: string[], order: string[][], splits: string[]}|null}
 */
function usualWay(group) {
  return group && group.judged ? { ops: group.usual.ops, order: group.usual.order, splits: group.splits.map((split) => split.dimension) } : null;
}

/**
 * A usual way in words.
 * @param {ReturnType<typeof usualWay>} way
 * @returns {string}
 */
function wayText(way) {
  if (!way) return 'none (the group is not judged)';
  const ops = way.ops.join(' > ') || 'nothing';
  return way.splits.length ? `${ops}, with no usual way for ${way.splits.join(', ')}` : ops;
}

/**
 * The groups whose usual way differs between the base and the branch, including groups judged on one side only, each
 * as a review entry of split-convention with the usual way on both sides.
 * @param {object[]} baseGroups
 * @param {object[]} branchGroups
 * @returns {object[]}
 */
function shiftsOf(baseGroups, branchGroups) {
  const before = new Map(baseGroups.map((group) => [groupOf(group), group]));
  const after = new Map(branchGroups.map((group) => [groupOf(group), group]));
  const shifts = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = usualWay(before.get(key));
    const now = usualWay(after.get(key));
    if (JSON.stringify(was) === JSON.stringify(now)) continue;
    const group = after.get(key) || before.get(key);
    shifts.push({ key: ['split-convention', groupWhere(group), group.key, 'shifted'].join(' | '), rule: 'split-convention', level: 'review', group: group.key, language: group.language, side: group.side || null, base: was, branch: now, findings: [] });
  }
  return shifts;
}

/**
 * What tells one group from another, for a group, a shift or a finding: its language, side and key.
 * @param {{language: string, side?: string|null, key?: string, group?: string}} item
 * @returns {string}
 */
function groupOf(item) {
  return `${item.language}\n${item.side || ''}\n${item.group || item.key}`;
}

/**
 * The explanation of a usual-way shift: the group, its usual way on both sides, and the findings that come only from
 * the shift.
 * @param {object} shift
 * @returns {string[]}
 */
function shiftText(shift) {
  return [
    `${shift.group}${groupWhere(shift) ? ` (${groupWhere(shift)})` : ''}: the usual way was ${wayText(shift.base)} and is now ${wayText(shift.branch)}.`,
    ...shift.findings.map((item) => `${item.rule} at ${item.function} (${item.file}:${item.line}) comes only from this shift; that flow is handled as before.`),
  ];
}

/**
 * How many findings of a list have each key.
 * @param {{key: string}[]} list
 * @returns {Map<string, number>}
 */
function tally(list) {
  const counts = new Map();
  for (const finding of list) counts.set(finding.key, (counts.get(finding.key) || 0) + 1);
  return counts;
}

/**
 * The findings of a list that are matched to one of the given number of findings with the same key each, taken in
 * the order of the list.
 * @param {{key: string}[]} list
 * @param {Map<string, number>} counts how many findings with each key there are to match; used up as they match
 * @returns {Set<object>}
 */
function matched(list, counts) {
  const found = new Set();
  for (const finding of list) {
    const left = counts.get(finding.key) || 0;
    if (!left) continue;
    counts.set(finding.key, left - 1);
    found.add(finding);
  }
  return found;
}

/**
 * The consistency check of a branch against its base. Keys are compared as counts, so when several findings share a
 * key, the branch has as many new ones as it has more than the base, and the base as many fixed ones as it has more
 * than the branch. A finding of the base is matched first to a branch finding with the same key whose flow passes
 * through no function the branch added or changed. A branch finding left unmatched is new when some function its flow
 * passes through is one the branch added or changed. One left unmatched whose flow the base already had, with the same
 * operations, in a group whose usual way shifted, comes only from the shift: it is listed with that shift and is never
 * new. Fixed findings are the counted findings of the base left unmatched by the counted and suppressed findings of
 * the branch. Suppressed findings are never new.
 * @param {ReturnType<typeof analyzeConsistency>} base
 * @param {ReturnType<typeof analyzeConsistency>} branch
 * @param {(hop: {key: string}) => boolean} touched whether the branch added or changed a function a flow passes through
 * @returns {{findings: object[], review: object[], fixed: object[], shifts: object[]}} findings and review are those of
 *   the branch, each marked new, and shifted when it comes only from a shift
 */
function diffFindings(base, branch, touched) {
  const counted = (check) => [...check.findings, ...check.review];
  const all = counted(branch);
  const reaches = new Set(all.filter((finding) => finding.flow && finding.flow.via.some(touched)));
  const known = matched([...all.filter((finding) => !reaches.has(finding)), ...all.filter((finding) => reaches.has(finding))], tally(counted(base)));
  const kept = matched(counted(base), tally([...all, ...branch.suppressed]));
  const shifts = shiftsOf(base.groups, branch.groups);
  const byGroup = new Map(shifts.map((shift) => [groupOf(shift), shift]));
  const handled = new Set(base.compared.map((flow) => `${flow.key}\n${flow.ops}`));
  const mark = (finding) => {
    if (known.has(finding) || !finding.flow) return { ...finding, new: false };
    const shift = byGroup.get(groupOf(finding));
    if (shift && handled.has(`${finding.flowKey}\n${finding.flow.ops.join('>')}`)) {
      shift.findings.push({ rule: finding.rule, key: finding.key, function: finding.function, file: finding.file, line: finding.line });
      return { ...finding, new: false, shifted: true };
    }
    return { ...finding, new: reaches.has(finding) };
  };
  const findings = branch.findings.map(mark);
  const review = branch.review.map(mark);
  return {
    findings,
    review,
    fixed: counted(base).filter((finding) => !kept.has(finding)),
    shifts: shifts.map((shift) => ({ ...shift, text: shiftText(shift) })),
  };
}

module.exports = { analyzeConsistency, diffFindings, RULES };
