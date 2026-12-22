const { compareFlows, flowId, RULES } = require('./flow/compare');

const DEFAULTS = {
  minGroup: 6,
  minFunctions: 3,
  minFiles: 2,
  usualShare: 0.8,
  orderShare: 0.9,
  rareShare: 0.1,
  heuristicMinGroup: 10,
  rules: {},
  assume: {},
  crossLanguage: false,
};

/**
 * The consistency check of a codebase: its traced flows compared in groups of the same kind, the findings that gate
 * and those only for review, and the inconsistency percent. Eligible flows are the resolved flows of the groups large
 * and spread enough to be judged; a deviating flow is an eligible one with at least one gated finding, counted once.
 * The percent is rounded to two decimals the way duplication is, so a limit is checked against the number shown. The
 * resolved share is the share of flows that start where data enters and pass only linked calls. Findings an ignore
 * comment suppresses are listed apart, with its reason, and never count.
 * @param {{flows: {traced: object[], functions: object[], ignoredData?: Map<string, string|null>}, options?: object}}
 *   input flows is what buildFlows returns; options override the thresholds (minGroup, minFunctions, minFiles,
 *   usualShare, orderShare, rareShare, heuristicMinGroup), rule levels (rules), steps done out of view per source kind
 *   (assume) and crossLanguage; a key set to undefined keeps its default
 * @returns {{groups: object[], findings: object[], review: object[], suppressed: object[], eligible: number,
 *   deviating: number, inconsistency: number, resolvedShare: number, judgedGroups: number,
 *   compared: {key: string, ops: string}[]}} compared holds each grouped flow that counts, by its key with no line
 *   numbers, with its operations in order, so two versions of the code can be compared
 */
function analyzeConsistency({ flows, options = {} }) {
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  const settings = { ...DEFAULTS, ...given };
  const result = compareFlows(flows.traced, flows.functions, settings, flows.ignoredData);
  const counted = result.findings.filter((finding) => !finding.suppressed);
  const findings = counted.filter((finding) => finding.level === 'gate');
  const review = counted.filter((finding) => finding.level === 'review');
  const eligible = new Set(result.judged.flatMap((group) => group.items));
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
  };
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
  const id = (group) => `${group.language}\n${group.key}`;
  const before = new Map(baseGroups.map((group) => [id(group), group]));
  const after = new Map(branchGroups.map((group) => [id(group), group]));
  const shifts = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = usualWay(before.get(key));
    const now = usualWay(after.get(key));
    if (JSON.stringify(was) === JSON.stringify(now)) continue;
    const group = after.get(key) || before.get(key);
    shifts.push({ key: ['split-convention', group.language, group.key, 'shifted'].join(' | '), rule: 'split-convention', level: 'review', group: group.key, language: group.language, base: was, branch: now, findings: [] });
  }
  return shifts;
}

/**
 * The explanation of a usual-way shift: the group, its usual way on both sides, and the findings that come only from
 * the shift.
 * @param {object} shift
 * @returns {string[]}
 */
function shiftText(shift) {
  return [
    `${shift.group}${shift.language ? ` (${shift.language})` : ''}: the usual way was ${wayText(shift.base)} and is now ${wayText(shift.branch)}.`,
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
  const byGroup = new Map(shifts.map((shift) => [`${shift.language}\n${shift.group}`, shift]));
  const handled = new Set(base.compared.map((flow) => `${flow.key}\n${flow.ops}`));
  const mark = (finding) => {
    if (known.has(finding) || !finding.flow) return { ...finding, new: false };
    const shift = byGroup.get(`${finding.language}\n${finding.group}`);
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
