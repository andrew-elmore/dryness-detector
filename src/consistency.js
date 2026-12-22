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
 *   deviating: number, inconsistency: number, resolvedShare: number, judgedGroups: number}}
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
  };
}

module.exports = { analyzeConsistency, RULES };
