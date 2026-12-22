#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { repoInfo, resolveRefs, workingFiles, treeFiles, readBlobs, changedLines } = require('../src/git');
const { sourceFiles, flowOnlyFiles, extractFlow, prepare, extractUnits } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { buildFlows } = require('../src/flow/flows');
const { OPS } = require('../src/flow/taxonomy');
const { commonSteps } = require('../src/sequence');
const { analyzeConsistency, diffFindings, RULES } = require('../src/consistency');
const { groupWhere } = require('../src/flow/compare');
const { NAMES: RECOGNIZERS } = require('../src/flow/recognizers');

const MIN_GROWTH = 1;
const CONFIG_FILE = '.drycheckrc.json';
const CHECKS = ['duplication', 'consistency'];
const DEFAULTS = { base: 'develop', threshold: 0.8, minLines: 6, includeTests: false, maxDuplication: null, maxInconsistency: null, consistency: {} };
const CONFIG_TYPES = { base: 'string', threshold: 'number', minLines: 'number', includeTests: 'boolean', maxDuplication: 'number', maxInconsistency: 'number', consistency: 'object' };
const CONSISTENCY_TYPES = {
  minGroup: 'count',
  minFunctions: 'count',
  minFiles: 'count',
  heuristicMinGroup: 'count',
  usualShare: 'share',
  orderShare: 'share',
  rareShare: 'share',
  rules: 'levels',
  assume: 'operation lists',
  ports: 'list',
  boundaries: 'boundary lists',
  ops: 'operation lists',
  crossLanguage: 'boolean',
  recognizers: 'recognizers',
};
const LEVEL_NAMES = ['gate', 'review', 'off'];
const BOUNDARY_KINDS = ['store.read', 'store.write', 'entry'];

const USAGE = `Usage: dry-check [base-branch] [options]
       dry-check --all [options]
       dry-check --flows [--json] [--include-tests]

Runs two checks. Duplication scores how much near-duplicate code there is.
Consistency follows each piece of data from where it enters to where it leaves,
puts flows of the same kind in groups, and lists the flows that are handled
differently from the usual way of their group. Good code passes both.

With a base branch (default: develop), the duplication part compares the current
branch with base-branch and lists the functions the branch added or changed that
closely match other code in the repo, whole functions or copied blocks. Lower
scores are drier. The consistency part checks both sides and marks the findings
that are new in code the branch added or changed, lists the findings the branch
fixed, and lists the groups whose usual way the branch shifted.
Reads JavaScript, TypeScript, Python, C# and Rust (C#, Python and Rust need Node 18+).

With --all there is no comparison: it checks the whole codebase as it is now
and lists every group of near-duplicate functions, biggest savings first, and
every data flow that differs from the usual way of its group.

Options:
  --all               check the whole codebase instead of comparing with a branch
  --only <check>      run one check only: duplication or consistency
  --flows             list every data flow inside each function of the whole codebase:
                      where the data enters, what is done to it, where it leaves,
                      how many records it holds, and the file and line; then each flow
                      followed across functions and files, with the functions it passes
                      through and the share of calls that are linked; then the groups of
                      flows of the same kind and the usual way of each (for checking how
                      flows are read)
  --threshold <0-1>   how alike two functions must be to count (default 0.8)
  --min-lines <n>     ignore functions shorter than this many code lines (default 6)
  --min-group <n>     the fewest data flows a group must have to be judged (default 6)
  --usual <0-1>       the share of a group's flows that makes a step the usual way
                      (default 0.8)
  --include-tests     also check test files
  --no-include-tests  skip test files, even when the config file includes them
  --max-duplication <percent>
                      fail when more than this percent of the code is near-copies
  --max-inconsistency <percent>
                      fail when more than this percent of the compared data flows
                      differ from the usual way of their group
  --config <file>     read options from this file (default: ${CONFIG_FILE} at the repo root)
  --json              print the result as JSON
  -h, --help          show this help

Options on the command line override the config file. The config file can also
hold a "consistency" object with the group sizes and shares (minGroup,
minFunctions, minFiles, heuristicMinGroup, usualShare, orderShare, rareShare),
rule levels (rules), steps done out of view (assume), ports, store boundaries and
entries (boundaries), calls that do a step (ops), crossLanguage and recognizers.

Optional recognizers (${RECOGNIZERS.join(', ')})
know a few frameworks and libraries by name. They only add confidence or name
things, like the Redux store a component keeps data in or the handler a mediator
sends a request to; they never add a rule. Each one is on when the code shows
its signals, like its imports; "recognizers" in the config file names the ones
to turn on, and an empty list turns them all off.

A "dry-check-ignore" comment leaves out the function below it, and a
"dry-check-ignore-file" comment the whole file. Both cover both checks; add
"-duplication" or "-consistency" to cover one check only. For consistency, an
ignored function is still followed but never reported, and a comment can also
cover a record declaration or a route registration. Text after the comment is
the reason shown with each finding it suppresses.

Exit code is 1 when the duplication is above --max-duplication, when the
inconsistency is above --max-inconsistency, or when the branch scores worse
than the base; 0 otherwise. Consistency changes the exit code only when
--max-inconsistency (or maxInconsistency in the config file) is set; then a
branch also fails when it adds a finding that counts in code it added or
changed. A finding that comes only from a shift of a usual way never fails a
branch. With --only, only that check decides. It is 2 when the check cannot
run, like for a bad option, a bad config file or a missing branch.`;

/**
 * Reads the command line. Only the options it gives are set, so they can override the config file.
 * @param {string[]} argv
 * @returns {{all: boolean, flows: boolean, json: boolean, help: boolean, only: string|null, config: string|null,
 *   given: object}}
 */
function parseArgs(argv) {
  const options = { all: false, flows: false, json: false, help: false, only: null, config: null, given: {} };
  const { given } = options;
  const consistency = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (argv[i] === undefined || !argv[i].trim()) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    const number = () => {
      const text = value();
      return /^\s*-?(\d+\.?\d*|\.\d+)\s*$/.test(text) ? Number(text) : NaN;
    };
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--flows') options.flows = true;
    else if (arg === '--only') options.only = value();
    else if (arg === '--include-tests') given.includeTests = true;
    else if (arg === '--no-include-tests') given.includeTests = false;
    else if (arg === '--threshold') given.threshold = number();
    else if (arg === '--min-lines') given.minLines = number();
    else if (arg === '--max-duplication') given.maxDuplication = number();
    else if (arg === '--max-inconsistency') given.maxInconsistency = number();
    else if (arg === '--min-group') consistency.minGroup = number();
    else if (arg === '--usual') consistency.usualShare = number();
    else if (arg === '--config') options.config = value();
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    else given.base = arg;
  }
  if (options.only !== null && !CHECKS.includes(options.only)) throw new Error(`--only must be ${CHECKS.join(' or ')}`);
  if (Object.keys(consistency).length) given.consistency = consistency;
  return options;
}

/**
 * Whether a value is a plain JSON object.
 * @param {*} value
 * @returns {boolean}
 */
function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether a value is a list of strings.
 * @param {*} value
 * @returns {boolean}
 */
function isList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Whether a rule level key names a rule the consistency check has: a rule, or a rule and the operations it is about,
 * like missing-step:PAGINATE, step-order:FILTER>PAGINATE or extra-step:SQL.
 * @param {string} key
 * @returns {boolean}
 */
function isRuleKey(key) {
  const [rule, about, ...rest] = key.split(':');
  if (!RULES.includes(rule) || rest.length) return false;
  return about === undefined || about.split('>').every((op) => OPS.includes(op) || op === 'SQL');
}

/**
 * Why one key of the consistency object of the config file is not valid, or null when it is: numbers must be
 * numbers, rules must map known rule keys to gate, review or off, assume and ops must map operations to lists of
 * strings, ports must be a list of strings, boundaries must map store.read, store.write and entry to lists of strings,
 * crossLanguage must be true or false, and recognizers must be a list of recognizer names.
 * @param {string} type from CONSISTENCY_TYPES
 * @param {*} value
 * @returns {string|null}
 */
function consistencyError(type, value) {
  if (type === 'count' || type === 'share') return typeof value === 'number' ? null : 'must be a number';
  if (type === 'boolean') return typeof value === 'boolean' ? null : 'must be a boolean';
  if (type === 'list') return isList(value) ? null : 'must be a list of strings';
  if (type === 'recognizers') {
    if (!isList(value)) return 'must be a list of strings';
    const unknown = value.find((name) => !RECOGNIZERS.includes(name));
    return unknown === undefined ? null : `has an unknown recognizer "${unknown}"; known: ${RECOGNIZERS.join(', ')}`;
  }
  if (!isObject(value)) return 'must be an object';
  const entries = Object.entries(value);
  if (type === 'levels') {
    const key = entries.find(([name]) => !isRuleKey(name));
    if (key) return `has an unknown rule "${key[0]}"`;
    return entries.every(([, level]) => LEVEL_NAMES.includes(level)) ? null : `levels must be ${LEVEL_NAMES.join(', ')}`;
  }
  const names = type === 'boundary lists' ? BOUNDARY_KINDS : OPS;
  const key = entries.find(([name]) => !names.includes(name));
  if (key) return `has an unknown ${type === 'boundary lists' ? 'boundary' : 'operation'} "${key[0]}"`;
  return entries.every(([, list]) => isList(list)) ? null : 'values must be lists of strings';
}

/**
 * Checks the consistency object of the config file key by key, as strictly as the top-level keys: an unknown key or
 * a value of the wrong type is an error.
 * @param {string} where the config file
 * @param {object} value
 */
function checkConsistencyConfig(where, value) {
  for (const [key, item] of Object.entries(value)) {
    if (!Object.prototype.hasOwnProperty.call(CONSISTENCY_TYPES, key)) throw new Error(`${where}: unknown option "consistency.${key}"`);
    const error = consistencyError(CONSISTENCY_TYPES[key], item);
    if (error) throw new Error(`${where}: "consistency.${key}" ${error}`);
  }
}

/**
 * Reads the config file: the one given with --config, or the one at the repo root when there is one.
 * @param {string} root
 * @param {string|null} file
 * @returns {object}
 */
function readConfig(root, file) {
  const where = file ? path.resolve(file) : path.join(root, CONFIG_FILE);
  if (!file && !fs.existsSync(where)) return {};
  let config;
  try {
    config = JSON.parse(fs.readFileSync(where, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new Error(`Could not read ${where}: ${error.message}`);
  }
  if (!isObject(config)) throw new Error(`${where} must hold a JSON object`);
  for (const [key, value] of Object.entries(config)) {
    if (!Object.prototype.hasOwnProperty.call(CONFIG_TYPES, key)) throw new Error(`${where}: unknown option "${key}"`);
    if (CONFIG_TYPES[key] === 'object' ? !isObject(value) : typeof value !== CONFIG_TYPES[key]) throw new Error(`${where}: "${key}" must be a${CONFIG_TYPES[key] === 'object' ? 'n' : ''} ${CONFIG_TYPES[key]}`);
  }
  if (config.consistency) checkConsistencyConfig(where, config.consistency);
  return config;
}

/**
 * Checks the ranges of the consistency settings: group sizes are whole numbers of 1 or more, usualShare and
 * orderShare are above 0 and at most 1, and rareShare is at least 0 and below 1.
 * @param {object} settings
 */
function checkConsistencyRanges(settings) {
  for (const key of Object.keys(CONSISTENCY_TYPES).filter((name) => CONSISTENCY_TYPES[name] === 'count')) {
    if (key in settings && !(Number.isInteger(settings[key]) && settings[key] >= 1)) throw new Error(`${key} must be a whole number, 1 or more`);
  }
  for (const key of ['usualShare', 'orderShare']) {
    if (key in settings && !(settings[key] > 0 && settings[key] <= 1)) throw new Error(`${key} must be between 0 and 1`);
  }
  if ('rareShare' in settings && !(settings.rareShare >= 0 && settings.rareShare < 1)) throw new Error('rareShare must be from 0 to below 1');
}

/**
 * The options to run with: the defaults, then the config file, then the command line. The consistency settings are
 * merged the same way, key by key.
 * @param {object} args from parseArgs
 * @param {string} root
 * @returns {{base: string, all: boolean, flows: boolean, only: string|null, threshold: number, minLines: number,
 *   includeTests: boolean, maxDuplication: number|null, maxInconsistency: number|null, consistency: object,
 *   json: boolean}}
 */
function resolveOptions(args, root) {
  const config = readConfig(root, args.config);
  const consistency = { ...(config.consistency || {}), ...(args.given.consistency || {}) };
  const options = { ...DEFAULTS, ...config, ...args.given, consistency, all: args.all, flows: args.flows, only: args.only, json: args.json };
  if (!(options.threshold > 0 && options.threshold <= 1)) throw new Error('threshold must be between 0 and 1');
  if (!(options.minLines >= 1)) throw new Error('minLines must be 1 or more');
  if (options.maxDuplication !== null && !(options.maxDuplication >= 0 && options.maxDuplication <= 100)) throw new Error('maxDuplication must be a percent from 0 to 100');
  if (options.maxInconsistency !== null && !(options.maxInconsistency >= 0 && options.maxInconsistency <= 100)) throw new Error('maxInconsistency must be a percent from 0 to 100');
  checkConsistencyRanges(consistency);
  return options;
}

/**
 * Whether a run includes a check: every check runs unless --only names another.
 * @param {{only: string|null}} options
 * @param {string} check duplication or consistency
 * @returns {boolean}
 */
function runs(options, check) {
  return options.only === null || options.only === check;
}

/**
 * How much of the code is near-copies, as a percent of the code lines read, to two decimals so the limit is
 * checked against the number shown.
 * @param {number} score
 * @param {number} lines
 * @returns {number}
 */
function duplication(score, lines) {
  return lines ? Math.round((score / lines) * 10000) / 100 : 0;
}

/**
 * @param {number} value
 * @param {number|null} limit
 * @returns {boolean}
 */
function withinLimit(value, limit) {
  return limit === null || value <= limit;
}

/**
 * @param {number|null} limit
 * @param {boolean} passed
 * @returns {string}
 */
function limitText(limit, passed) {
  return limit === null ? '' : `   limit: ${limit}% (${passed ? 'passed' : 'failed'})`;
}

/**
 * The steps every function performs in the same order, named as the first function names them.
 * @param {object[]} units
 * @returns {string[]}
 */
function sharedSteps(units) {
  const [first, ...rest] = units;
  let kept = first.steps.map((step, index) => index);
  for (const unit of rest) {
    kept = commonSteps(kept.map((index) => first.steps[index]), unit.steps).map((position) => kept[position]);
  }
  return kept.map((index) => first.stepNames[index]);
}

/**
 * @param {string[]} steps
 * @returns {string}
 */
function describeSteps(steps) {
  const shown = steps.slice(0, 12).join(' → ');
  return steps.length > 12 ? `${shown} → … (${steps.length} steps)` : shown;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
function pairKey(a, b) {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

/**
 * @param {Map<string, [number, number][]>} ranges
 * @param {Set<string>} untracked
 * @returns {(unit: object) => boolean}
 */
function touchedBy(ranges, untracked) {
  return (unit) => {
    if (untracked.has(unit.file)) return true;
    const changed = ranges.get(unit.file);
    return Boolean(changed && changed.some(([start, end]) => start <= unit.endLine && end >= unit.startLine));
  };
}

/**
 * Matches that involve code the branch added or changed and that are new, or that the branch made bigger or closer.
 * Grouped by the branch function, heaviest first.
 * @param {object} baseResult
 * @param {object} branchResult
 * @param {(unit: object) => boolean} touched
 * @returns {object[]}
 */
function findings(baseResult, branchResult, touched) {
  const weightOf = (match) => Math.min(match.a.lines, match.b.lines) * match.score;
  const before = new Map(baseResult.matches.map((match) => [pairKey(match.a.id, match.b.id), weightOf(match)]));
  const byUnit = new Map();
  for (const match of branchResult.matches) {
    const aTouched = touched(match.a);
    const bTouched = touched(match.b);
    if (!aTouched && !bTouched) continue;
    const previous = before.get(pairKey(match.a.id, match.b.id));
    const weight = weightOf(match);
    if (previous !== undefined && weight < previous + MIN_GROWTH) continue;
    const [mine, other] = aTouched ? [match.a, match.b] : [match.b, match.a];
    if (!byUnit.has(mine.id)) byUnit.set(mine.id, { unit: mine, matches: [] });
    byUnit.get(mine.id).matches.push({
      other,
      otherChanged: aTouched && bTouched,
      score: match.score,
      shape: match.shape,
      flow: match.flow,
      steps: match.steps,
      block: Boolean(match.block),
      weight,
      grewBy: previous === undefined ? null : weight - previous,
      shared: sharedSteps([mine, other]),
    });
  }
  const list = [...byUnit.values()];
  for (const item of list) {
    item.matches.sort((x, y) => y.weight - x.weight);
    item.weight = item.matches[0].weight;
  }
  return list.sort((x, y) => y.weight - x.weight);
}

/**
 * @param {number} value
 * @returns {string}
 */
function fixed(value) {
  return value.toFixed(1);
}

/**
 * @param {number|null} value
 * @returns {string}
 */
function percent(value) {
  return value === null ? 'n/a' : `${Math.round(value * 100)}%`;
}

/**
 * The consistency check of a set of files: their flows, built with the ports, store boundaries, entries and
 * operations the configuration names, compared with its thresholds, rule levels and assumed steps, with the
 * duplication matches for drifted copies and the duplication groups the report lists for tags, and whether the
 * inconsistency is within the limit. With no limit it always passes.
 * @param {object[]} parts the consistency input of every file
 * @param {object} options
 * @param {{matches: object[], groups?: object[]}} duplication the matches of analyze() and the groups the report lists
 * @returns {ReturnType<typeof analyzeConsistency> & {maxInconsistency: number|null, passed: boolean}}
 */
function checkConsistency(parts, options, duplication) {
  const result = analyzeConsistency({ flows: buildFlows(parts, options.consistency), matches: duplication.matches, duplicationGroups: duplication.groups || [], options: options.consistency });
  return { ...result, maxInconsistency: options.maxInconsistency, passed: withinLimit(result.inconsistency, options.maxInconsistency) };
}

/**
 * The inconsistency as the headline shows it: the percent, how many data flows were compared, the share of flows
 * that are resolved, whether any group was large enough to judge, and the limit.
 * @param {ReturnType<typeof checkConsistency>} check
 * @returns {string}
 */
function inconsistencyText(check) {
  const judged = check.judgedGroups ? '' : '; no group of flows is large enough to judge';
  return `${check.inconsistency.toFixed(2)}% of ${check.eligible} compared data flows (${percent(check.resolvedShare)} of flows resolved${judged})${limitText(check.maxInconsistency, check.passed)}`;
}

/**
 * The first line of a consistency finding: its rule, what differs, and the function and place, or the group for a
 * finding about a whole group. In a branch comparison it says when the finding is new on the branch, or comes only from
 * a usual-way shift.
 * @param {object} finding
 * @returns {string}
 */
function findingTitle(finding) {
  if (!finding.file) return `${finding.rule}: ${finding.group}`;
  const what = [...finding.missing, ...finding.extra, ...(finding.order.length ? [finding.order.join(' before ')] : [])].join(', ');
  const mark = finding.new ? '  (new on this branch)' : finding.shifted ? '  (from a usual-way shift)' : '';
  return `${finding.rule}${what ? ` ${what}` : ''}: ${finding.function} (${finding.file}:${finding.line})${mark}`;
}

/**
 * Consistency findings as the report lists them: numbered, each with its explanation.
 * @param {object[]} list
 * @returns {string[]}
 */
function findingLines(list) {
  return list.flatMap((finding, index) => ['', `${index + 1}. ${findingTitle(finding)}`, ...finding.text.map((line) => `   ${line}`)]);
}

/**
 * The consistency part of the report: the findings that count, then those listed for review only, then the notes it
 * shares with the duplication report.
 * @param {ReturnType<typeof checkConsistency>} check
 * @returns {string[]}
 */
function consistencyLines(check) {
  const count = check.findings.length;
  const out = [count ? `${check.deviating} of ${check.eligible} compared data flows differ from the usual way of their group (${count} finding${count === 1 ? '' : 's'}):` : 'No compared data flow differs from the usual way of its group.'];
  out.push(...findingLines(check.findings));
  if (check.review.length) out.push('', `${check.review.length} more for review, not counted in the percent:`, ...findingLines(check.review));
  out.push(...tagLines(check.tags));
  return out;
}

/**
 * The branch part of the consistency report: how many findings that count are new in code the branch added or
 * changed, the findings of the base the branch fixed, and the groups whose usual way the branch shifted.
 * @param {ReturnType<typeof branchConsistency>} check
 * @returns {string[]}
 */
function branchConsistencyLines(check) {
  const { added, fixed, shifts } = check;
  const out = ['', added ? `${added} finding${added === 1 ? '' : 's'} that count${added === 1 ? 's' : ''} ${added === 1 ? 'is' : 'are'} new in code this branch added or changed.` : 'No finding that counts is new in code this branch added or changed.'];
  if (fixed.length) out.push('', `${fixed.length} finding${fixed.length === 1 ? '' : 's'} of the base ${fixed.length === 1 ? 'is' : 'are'} gone on this branch:`, ...fixed.map((finding, index) => `${index + 1}. ${findingTitle(finding)}`));
  if (shifts.length) out.push('', `${shifts.length} group${shifts.length === 1 ? '' : 's'} changed ${shifts.length === 1 ? 'its' : 'their'} usual way on this branch (review only):`, ...shifts.flatMap((shift, index) => ['', `${index + 1}. usual way shifted: ${shift.group}`, ...shift.text.map((line) => `   ${line}`)]));
  return out;
}

/**
 * The notes under the headline that say how to read each number shown.
 * @param {object} report
 * @returns {string[]}
 */
function headlineNotes(report) {
  return [
    ...(report.result ? ['The score is roughly how many lines of code are near-copies of other code. Lower is drier.'] : []),
    ...(report.consistency ? ['The inconsistency is the share of compared data flows that differ from the usual way of their group. Lower is more consistent.'] : []),
  ];
}

/**
 * @param {object} report
 * @returns {string}
 */
function formatReport(report) {
  const out = [];
  const { refs, counts, result } = report;
  out.push(`DRY check: ${refs.branch} vs ${refs.baseRef} (compared from ${refs.mergeBase.slice(0, 8)}, where this branch left ${refs.baseRef})`);
  out.push(result ? `Read ${counts.files} files, ${counts.functions} functions of ${report.options.minLines}+ code lines, ${counts.touched} of them added or changed on this branch.` : `Read ${counts.files} files.`);
  out.push('');
  if (result) {
    const delta = report.branchScore - report.baseScore;
    const verdict = delta > 0.05 ? 'worse' : delta < -0.05 ? 'better' : 'no change';
    out.push(`Score  ${refs.baseRef}: ${fixed(report.baseScore)}   this branch: ${fixed(report.branchScore)}   change: ${delta >= 0 ? '+' : ''}${fixed(delta)} (${verdict})`);
    out.push(`Duplication    ${refs.baseRef}: ${report.duplication.base.toFixed(2)}% of ${report.codeLines.base} code lines   this branch: ${report.duplication.branch.toFixed(2)}% of ${report.codeLines.branch}${limitText(report.options.maxDuplication, report.withinLimit)}`);
  }
  const check = report.consistency;
  if (check) out.push(`Inconsistency  ${refs.baseRef}: ${check.base.inconsistency.toFixed(2)}% of ${check.base.eligible} compared data flows   this branch: ${inconsistencyText(check)}`);
  out.push(...headlineNotes(report));
  if (result) out.push('', ...matchLines(report));
  if (check) out.push('', ...consistencyLines(check), ...branchConsistencyLines(check));
  return out.join('\n');
}

/**
 * The duplication part of a branch report: the places the branch added or changed that closely match other code, with
 * a note on each pair the consistency check found to be a drifted copy.
 * @param {object} report
 * @returns {string[]}
 */
function matchLines(report) {
  const { items } = report;
  if (!items.length) return ['Nothing this branch added or changed closely matches other code.'];
  const out = [`${items.length} ${items.length === 1 ? 'place' : 'places'} on this branch closely ${items.length === 1 ? 'matches' : 'match'} other code:`];
  items.forEach((item, index) => {
    const { unit } = item;
    out.push('');
    out.push(`${index + 1}. ${unit.file}:${unit.startLine}  ${unit.name}  (${unit.lines} lines)`);
    for (const match of item.matches) {
      const { other } = match;
      out.push(`   ${percent(match.score)} alike  ${other.file}:${other.startLine}  ${other.name}  (${other.lines} lines${match.otherChanged ? ', also changed on this branch' : ''})`);
      if (match.grewBy !== null) out.push(`      already alike on ${report.refs.baseRef}; this branch added about ${fixed(match.grewBy)} lines of duplicated code to the pair`);
      if (match.block) out.push(`      copied block: ${percent(match.score)} of its lines line up with the other once names and values are ignored`);
      else out.push(`      structure ${percent(match.shape)}, data flow ${percent(match.flow)}, step order ${percent(match.steps)}`);
      if (match.shared.length) out.push(`      shared steps: ${describeSteps(match.shared)}`);
      for (const finding of driftsOfPair(report.consistency, unit, other)) out.push(`      consistency: drifted copy, ${finding.function} ${[...finding.missing.map((op) => `leaves out ${op}`), ...finding.extra.map((op) => `does ${op}`)].join(', ')} where the other copy does not (${finding.group})`);
    }
  });
  return out;
}

/**
 * The drifted-copy findings of a branch's consistency check about two functions the duplication part matched.
 * @param {object|undefined} check the consistency part of the report, when it ran
 * @param {object} unit
 * @param {object} other
 * @returns {object[]}
 */
function driftsOfPair(check, unit, other) {
  if (!check) return [];
  const at = (place, item) => place.file === item.file && place.line === item.startLine && place.function === item.name;
  return [...check.findings, ...check.review].filter((finding) => finding.rule === 'drifted-copy' && [unit, other].every((item) => finding.related.duplication.functions.some((place) => at(place, item))));
}

/**
 * @param {object} unit
 * @returns {object}
 */
function place(unit) {
  return { file: unit.file, line: unit.startLine, endLine: unit.endLine, name: unit.name, lines: unit.lines };
}

/**
 * @param {object} report
 * @returns {string}
 */
function formatWholeReport(report) {
  const { info, result, counts, options } = report;
  const out = [];
  out.push(`DRY check: whole codebase at ${info.branch}`);
  out.push(result ? `Read ${counts.files} files, ${counts.functions} functions of ${options.minLines}+ code lines.` : `Read ${counts.files} files.`);
  out.push('');
  if (result) {
    out.push(`Score: ${fixed(result.score)}`);
    out.push(`Duplication:   ${report.duplication.toFixed(2)}% of ${report.codeLines} code lines${limitText(options.maxDuplication, report.withinLimit)}`);
  }
  if (report.consistency) out.push(`Inconsistency: ${inconsistencyText(report.consistency)}`);
  out.push(...headlineNotes(report));
  if (result) out.push('', ...groupListLines(report.groups, report.consistency ? report.consistency.tags : []));
  if (report.consistency) out.push('', ...consistencyLines(report.consistency));
  return out.join('\n');
}

/**
 * The duplication part of a whole-codebase report: every group of near-duplicate functions, biggest savings first,
 * each with the tags that tie it to the consistency check.
 * @param {object[]} groups
 * @param {object[]} tags
 * @returns {string[]}
 */
function groupListLines(groups, tags) {
  if (!groups.length) return ['Nothing closely matches anything else.'];
  const out = [`${groups.length} group${groups.length === 1 ? '' : 's'} of near-duplicate functions, biggest savings first:`];
  groups.forEach((group, index) => {
    out.push('');
    out.push(`${index + 1}. ${group.block ? 'copied block' : `${group.members.length} copies`}, about ${fixed(group.cost)} lines could be shared`);
    group.members.forEach((member, position) => {
      const { unit } = member;
      const note = position === 0 ? 'kept' : `${percent(member.similarity)} alike${member.counted ? ', already counted as part of a copied function' : ''}`;
      out.push(`   ${unit.file}:${unit.startLine}  ${unit.name}  (${unit.lines} lines, ${note})`);
    });
    if (group.shared.length) out.push(`   shared steps: ${describeSteps(group.shared)}`);
    for (const tag of tags.filter((item) => item.duplicationGroup === index + 1)) out.push(`   consistency: ${tag.text}`);
  });
  return out;
}

/**
 * The tags of the consistency part of the report: each duplication group the consistency check ties to, with what it
 * says; nothing when there is none.
 * @param {object[]} tags
 * @returns {string[]}
 */
function tagLines(tags) {
  if (!tags.length) return [];
  return ['', `${tags.length} note${tags.length === 1 ? '' : 's'} shared with the duplication report:`, ...tags.map((tag) => `   duplication group ${tag.duplicationGroup}: ${tag.text}`)];
}

/**
 * The consistency check as JSON: the inconsistency percent with what it counts, the limit and whether it passed, the
 * groups with their usual ways, the findings that count, those for review only and those ignore comments suppress,
 * and the tags that tie duplication groups to the consistency check. A
 * branch comparison adds the base's numbers, how many findings that count are new, the base findings the branch fixed
 * and the usual-way shifts.
 * @param {ReturnType<typeof checkConsistency>|ReturnType<typeof branchConsistency>} check
 * @returns {object}
 */
function consistencyToJson(check) {
  const { base } = check;
  return {
    inconsistency: check.inconsistency,
    eligible: check.eligible,
    deviating: check.deviating,
    resolvedShare: check.resolvedShare,
    judgedGroups: check.judgedGroups,
    maxInconsistency: check.maxInconsistency,
    passed: check.passed,
    groups: check.groups,
    findings: check.findings,
    review: check.review,
    suppressed: check.suppressed,
    tags: check.tags,
    ...(base ? {
      base: { inconsistency: base.inconsistency, eligible: base.eligible, deviating: base.deviating, resolvedShare: base.resolvedShare, judgedGroups: base.judgedGroups },
      added: check.added,
      fixed: check.fixed,
      shifts: check.shifts,
    } : {}),
  };
}

/**
 * @param {object} report
 * @returns {object}
 */
function wholeToJson(report) {
  const { result } = report;
  return {
    mode: 'all',
    branch: report.info.branch,
    ...(result ? { score: result.score, codeLines: report.codeLines, duplication: report.duplication, maxDuplication: report.options.maxDuplication } : {}),
    passed: report.passed,
    counts: report.counts,
    ...(result ? {
      groups: report.groups.map((group) => ({
        cost: group.cost,
        kind: group.block ? 'block' : 'functions',
        members: group.members.map((member, position) => ({ ...place(member.unit), kept: position === 0, similarity: member.similarity, alreadyCounted: Boolean(member.counted) })),
        sharedSteps: group.shared,
      })),
    } : {}),
    ...(report.consistency ? { consistency: consistencyToJson(report.consistency) } : {}),
  };
}

/**
 * Fingerprints a set of files into one input for the analyzer, and, when the consistency check runs, reads the
 * consistency input of each file from the same parse.
 * @param {{file: string, text: string}[]} sources
 * @param {Map<string, number>} intern
 * @param {boolean} [consistency] also read the consistency input
 * @returns {{units: object[], sequences: object[], lines: number, counted: Map<string, Uint8Array>, files: number,
 *   flows: object[]|null}}
 */
function fingerprint(sources, intern, consistency = false) {
  const parts = sources.map(({ file, text }) => extractUnits(file, text, intern, { consistency }));
  return {
    units: parts.flatMap((part) => part.units),
    sequences: parts.flatMap((part) => part.sequences),
    lines: parts.reduce((sum, part) => sum + part.lines, 0),
    counted: new Map(sources.map(({ file }, index) => [file, parts[index].counted])),
    files: parts.filter((part) => !part.ignored).length,
    flows: consistency ? parts.map((part) => part.flow) : null,
  };
}

/**
 * Fingerprints the given source files of the working tree.
 * @param {string} root
 * @param {string[]} files
 * @param {Map<string, number>} intern
 * @param {boolean} [consistency] also read the consistency input
 * @returns {ReturnType<typeof fingerprint>}
 */
function workingUnits(root, files, intern, consistency = false) {
  return fingerprint(files.map((file) => ({ file, text: fs.readFileSync(path.join(root, file), 'utf8') })), intern, consistency);
}

/**
 * The consistency input of the files of the working tree the consistency check alone reads, as flowOnlyFiles lists
 * them, like the script blocks of Vue and Svelte components.
 * @param {string} root
 * @param {string[]} files
 * @returns {object[]}
 */
function workingFlows(root, files) {
  return files.map((file) => extractFlow(file, fs.readFileSync(path.join(root, file), 'utf8')));
}

/**
 * Checks the whole codebase: scores it and lists every group of near-duplicates, and compares its data flows and
 * lists those that differ from the usual way of their group; either alone with --only. The consistency check reads the
 * near-duplicate matches and groups either way, so it gives the same result with or without --only.
 * @param {object} options
 * @param {{root: string, branch: string}} info
 * @returns {Promise<number>} exit code
 */
async function runWhole(options, info) {
  const listed = workingFiles(info.root);
  const files = sourceFiles(listed, options.includeTests);
  const extra = runs(options, 'consistency') ? flowOnlyFiles(listed, options.includeTests) : [];
  await prepare([...files, ...extra]);
  const input = workingUnits(info.root, files, new Map(), runs(options, 'consistency'));
  if (input.flows) input.flows.push(...workingFlows(info.root, extra));
  const report = { info, options, counts: { files: input.files } };
  const result = analyze(input, options);
  const groups = result.groups
    .map((group) => ({ ...group, shared: sharedSteps(group.members.map((member) => member.unit)) }))
    .sort((x, y) => y.cost - x.cost);
  if (runs(options, 'duplication')) {
    const percent = duplication(result.score, input.lines);
    Object.assign(report, { result, groups, codeLines: input.lines, duplication: percent, withinLimit: withinLimit(percent, options.maxDuplication) });
    report.counts.functions = result.units.length;
  }
  if (runs(options, 'consistency')) report.consistency = checkConsistency(input.flows, options, { matches: result.matches, groups });
  report.passed = (!report.result || report.withinLimit) && (!report.consistency || report.consistency.passed);
  process.stdout.write(`${options.json ? JSON.stringify(wholeToJson(report), null, 2) : formatWholeReport(report)}\n`);
  return report.passed ? 0 : 1;
}

/**
 * @param {object} report
 * @returns {object}
 */
function toJson(report) {
  const { result } = report;
  return {
    branch: report.refs.branch,
    base: report.refs.baseRef,
    mergeBase: report.refs.mergeBase,
    ...(result ? {
      scores: { base: report.baseScore, branch: report.branchScore, change: report.branchScore - report.baseScore },
      codeLines: report.codeLines,
      duplication: report.duplication,
      maxDuplication: report.options.maxDuplication,
    } : {}),
    passed: report.passed,
    counts: report.counts,
    ...(result ? {
      findings: report.items.map((item) => ({
        function: place(item.unit),
        weight: item.weight,
        matches: item.matches.map((match) => ({
          function: place(match.other),
          alsoChangedOnBranch: match.otherChanged,
          kind: match.block ? 'block' : 'function',
          similarity: match.score,
          structure: match.shape,
          dataFlow: match.flow,
          stepOrder: match.steps,
          weight: match.weight,
          alreadyAlikeOnBase: match.grewBy !== null,
          grewBy: match.grewBy,
          sharedSteps: match.shared,
          ...(report.consistency ? { driftedCopies: driftsOfPair(report.consistency, item.unit, match.other).map((finding) => ({ rule: finding.rule, function: finding.function, file: finding.file, line: finding.line, group: finding.group, missing: finding.missing, extra: finding.extra })) } : {}),
        })),
      })),
    } : {}),
    ...(report.consistency ? { consistency: consistencyToJson(report.consistency) } : {}),
  };
}

/**
 * A flow's source or sink in words: its kind, the function it calls or comes from, the holder it is kept in, and ? when
 * only a name says it is a port.
 * @param {{kind: string, callee?: string, argIndex?: number, holder?: string, certain: boolean}} end
 * @returns {string}
 */
function flowEnd(end) {
  const callee = end.callee ? ` ${end.callee}${end.argIndex === undefined ? '' : `#${end.argIndex}`}` : '';
  return `${end.kind}${end.certain ? '' : '?'}${callee}${end.holder ? ` (${end.holder})` : ''}`;
}

/**
 * The operations of a flow as the --flows listing shows them: ? after one only a name says, and [if param i] after
 * one done only under a test of parameter i.
 * @param {{op: string, confidence: string, conditionalOnParam?: number}[]} ops
 * @returns {string}
 */
function opsText(ops) {
  return ops.map((item) => `${item.op}${item.confidence === 'certain' ? '' : '?'}${item.conditionalOnParam === undefined ? '' : ` [if param ${item.conditionalOnParam}]`}`).join(' > ') || '(nothing)';
}

/**
 * The --flows listing: per function, each local flow with its place, source and cardinality, operations and sink;
 * then each flow traced across functions and files, with the functions it passes through, and how many of the calls
 * that carry data are linked; then the requests joined to the routes this codebase serves, as crossStackLines tells;
 * then the groups the traced flows are compared in, with their usual ways; then the
 * findings ignore comments suppress, each with its reason. A function an ignore comment leaves out of the consistency
 * check is marked ignored, with the reason.
 * @param {ReturnType<typeof buildFlows>} result
 * @param {ReturnType<typeof analyzeConsistency>} check
 * @returns {string}
 */
function formatFlows(result, check) {
  const shown = result.functions.filter((fn) => fn.flows.length);
  const count = shown.reduce((sum, fn) => sum + fn.flows.length, 0);
  const { resolution } = result;
  const out = [`Data flows: ${count} in ${shown.length} functions. A local flow ends at a call to code of this codebase (call) and another starts at its result (callee); traced flows follow them across functions.`];
  out.push('Each flow: file:line  source (records) -> operations -> sink (line). ? marks a guess from a name.');
  for (const fn of shown) {
    const ignored = fn.ignored ? `  [ignored${fn.ignoreReason ? `: ${fn.ignoreReason}` : ''}]` : '';
    out.push('', `${fn.file}:${fn.line}  ${fn.name}${fn.entry ? `  ${fn.entry.verb || 'ANY'} ${fn.entry.path}` : ''}${fn.summary.role ? `  [${fn.summary.role}]` : ''}${ignored}`);
    for (const flow of fn.flows) out.push(`   ${flow.file}:${flow.source.line}  ${flowEnd(flow.source)}${flow.cardinality ? ` (${flow.cardinality})` : ''} -> ${opsText(flow.ops)} -> ${flowEnd(flow.sink)} (line ${flow.sink.line})`);
  }
  out.push('', `Traced flows: ${resolution.flows}, ${resolution.resolvedFlows} resolved. Calls that carry data: ${resolution.calls}, ${Math.round(resolution.share * 100)}% linked (${resolution.strong} strong, ${resolution.weak} weak, ${resolution.unresolved} unresolved).`);
  out.push('Each traced flow: source file:line -> operations -> sink file:line, then the functions it passes through. [unresolved] marks one that passes a call whose function cannot be told; [weak] one linked by name only.');
  for (const flow of result.traced) {
    const marks = `${flow.resolved ? '' : '[unresolved] '}${flow.weak ? '[weak] ' : ''}`;
    out.push(`   ${marks}${flowEnd(flow.source)} ${flow.source.file}:${flow.source.line}${flow.cardinality ? ` (${flow.cardinality})` : ''} -> ${opsText(flow.ops)} -> ${flowEnd(flow.sink)} ${flow.sink.file}:${flow.sink.line}`);
    out.push(`      via ${flow.via.map((hop) => `${hop.function} (${hop.file}:${hop.line})`).join(' > ')}`);
  }
  return [...out, ...crossStackLines(result.crossStack), '', ...groupLines(check.groups), ...suppressedLines(check.suppressed)].join('\n');
}

/**
 * The cross-stack part of the --flows listing: each request joined to the entry function of this codebase that serves
 * its URL, with the route, which way the data goes, where it enters and leaves and the functions it passes through on
 * both sides; nothing when no request is joined.
 * @param {import('../src/flow/join').CrossFlow[]} list
 * @returns {string[]}
 */
function crossStackLines(list) {
  if (!list.length) return [];
  const out = ['', `Cross-stack flows: ${list.length}. A request whose URL is a route this codebase serves is joined to the entry function of that route, so the flow runs from the front end through the API to where the data leaves (out), or from where the API gets it back to the front end (in).`];
  for (const flow of list) {
    const marks = `${flow.resolved ? '' : '[unresolved] '}${flow.weak ? '[weak] ' : ''}`;
    out.push(`   ${marks}${flow.verb || 'ANY'} ${flow.endpoint} (${flow.direction}): ${flowEnd(flow.source)} ${flow.source.file}:${flow.source.line} -> ${opsText(flow.ops)} -> ${flowEnd(flow.sink)} ${flow.sink.file}:${flow.sink.line}`);
    out.push(`      via ${flow.via.map((hop) => `${hop.function} (${hop.file}:${hop.line})`).join(' > ')}`);
  }
  return out;
}

/**
 * The suppressed part of the --flows listing: each finding an ignore comment suppresses, with the comment's reason and
 * the explanation; nothing when there is none.
 * @param {object[]} list
 * @returns {string[]}
 */
function suppressedLines(list) {
  if (!list.length) return [];
  const head = `Suppressed: ${list.length} finding${list.length === 1 ? '' : 's'} on code that ignore comments leave out, not counted:`;
  return ['', head, ...list.flatMap((finding, index) => ['', `${index + 1}. ${findingTitle(finding)}`, `   reason: ${finding.suppressed.reason || '(none given)'}`, ...finding.text.map((line) => `   ${line}`)])];
}

/**
 * The groups part of the --flows listing: each group of resolved flows of one kind, whether it is large and spread
 * enough to be judged, how many flows do each operation, and its usual way: the usual operations in order, the
 * function most flows use for each, where flows usually cross the process edge, the shortest flow that does it the
 * usual way, and the dimensions with no usual way.
 * @param {object[]} groups
 * @returns {string[]}
 */
function groupLines(groups) {
  const judged = groups.filter((group) => group.judged).length;
  const out = [`Groups: ${groups.length}, ${judged} judged. A group is judged when it has enough flows from enough functions and files; its usual way is what most of its flows do.`];
  for (const group of groups) {
    const { usual } = group;
    out.push('', `${group.key}${groupWhere(group) ? ` (${groupWhere(group)})` : ''}: ${group.size} flows, ${group.functions} functions, ${group.files} files${group.judged ? '' : ', not judged'}`);
    out.push(`   operations: ${Object.entries(group.counts).map(([op, count]) => `${op} ${count}`).join(', ') || '(none)'}`);
    out.push(`   usual way: ${usual.sequence.join(' > ') || usual.ops.join(', ') || '(nothing)'}`);
    const by = Object.entries(usual.by).filter(([, name]) => name).map(([op, name]) => `${op} by ${name}`);
    if (by.length) out.push(`   done by: ${by.join(', ')}`);
    if (usual.route) out.push(`   port call in another function: ${usual.route.through} of ${usual.route.flows}${usual.route.by ? `, usually ${usual.route.by}` : ''}`);
    if (usual.exemplar) out.push(`   example: ${usual.exemplar.function} (${usual.exemplar.file}:${usual.exemplar.line})`);
    if (group.splits.length) out.push(`   no usual way: ${group.splits.map((split) => `${split.dimension} (${split.with} do, ${split.without} do not)`).join(', ')}`);
  }
  return out;
}

/**
 * Lists every local data flow of the whole codebase, every flow traced across functions, the requests joined to the
 * routes the codebase serves, the groups they are compared
 * in with their usual ways, and the findings ignore comments suppress, for checking how flows are read. The consistency settings of the config file
 * apply, as in the check itself.
 * @param {object} options
 * @param {{root: string, branch: string}} info
 * @returns {Promise<number>} exit code
 */
async function runFlows(options, info) {
  const listed = workingFiles(info.root);
  const files = sourceFiles(listed, options.includeTests);
  const extra = flowOnlyFiles(listed, options.includeTests);
  await prepare([...files, ...extra]);
  const intern = new Map();
  const result = buildFlows([...files.map((file) => extractUnits(file, fs.readFileSync(path.join(info.root, file), 'utf8'), intern, { consistency: true }).flow), ...workingFlows(info.root, extra)], options.consistency);
  const check = analyzeConsistency({ flows: result, options: options.consistency });
  process.stdout.write(`${options.json ? JSON.stringify({ functions: result.functions, traced: result.traced, crossStack: result.crossStack, resolution: result.resolution, groups: check.groups, suppressed: check.suppressed }, null, 2) : formatFlows(result, check)}\n`);
  return 0;
}

/**
 * The consistency check of a branch against its base, both read from the same parse as the duplication check: each
 * side compared on its own, the branch findings marked new or coming from a usual-way shift, the base findings the
 * branch fixed, and the shifts. With no limit it always passes; with one it fails when the branch is above it or adds a
 * new gated finding in code it added or changed.
 * @param {object[]} baseParts the consistency input of every file of the base
 * @param {object[]} branchParts the consistency input of every file of the branch
 * @param {(unit: object) => boolean} touched whether the branch added or changed a function
 * @param {object} options
 * @param {{base: object[], branch: object[]}} matches the matches of analyze() on each side, for drifted copies
 * @returns {ReturnType<typeof checkConsistency> & ReturnType<typeof diffFindings> & {base: object, added: number}}
 */
function branchConsistency(baseParts, branchParts, touched, options, matches) {
  const base = checkConsistency(baseParts, options, { matches: matches.base });
  const branch = checkConsistency(branchParts, options, { matches: matches.branch });
  const spans = new Map(branchParts.flatMap((part) => part.functions).map((fn) => [fn.key, fn]));
  const diff = diffFindings(base, branch, (hop) => spans.has(hop.key) && touched(spans.get(hop.key)));
  const added = diff.findings.filter((finding) => finding.new).length;
  return { ...branch, ...diff, base, added, passed: options.maxInconsistency === null || (branch.passed && !added) };
}

/**
 * Compares the current branch with the base: the duplication of both sides and the places the branch added or
 * changed that closely match other code, and the consistency of both sides with the findings that are new in code the
 * branch added or changed, those it fixed and the usual ways it shifted; either alone with --only.
 * @param {object} options
 * @returns {Promise<number>} exit code
 */
async function runBranch(options) {
  const refs = resolveRefs(process.cwd(), options.base);
  const withDuplication = runs(options, 'duplication');
  const withConsistency = runs(options, 'consistency');
  const intern = new Map();
  const allBase = treeFiles(refs.root, refs.mergeBase);
  const keptBase = new Set(sourceFiles(allBase.map((entry) => entry.file), options.includeTests));
  const baseEntries = allBase.filter((entry) => keptBase.has(entry.file));
  const keptExtra = new Set(withConsistency ? flowOnlyFiles(allBase.map((entry) => entry.file), options.includeTests) : []);
  const baseExtra = allBase.filter((entry) => keptExtra.has(entry.file));
  const listed = workingFiles(refs.root);
  const branchFiles = sourceFiles(listed, options.includeTests);
  const branchExtra = withConsistency ? flowOnlyFiles(listed, options.includeTests) : [];
  await prepare([...baseEntries.map((entry) => entry.file), ...branchFiles, ...baseExtra.map((entry) => entry.file), ...branchExtra]);
  const blobs = readBlobs(refs.root, [...baseEntries, ...baseExtra].map((entry) => entry.sha));
  const baseInput = fingerprint(baseEntries.map((entry) => ({ file: entry.file, text: blobs.get(entry.sha) })), intern, withConsistency);
  if (baseInput.flows) baseInput.flows.push(...baseExtra.map((entry) => extractFlow(entry.file, blobs.get(entry.sha))));

  const branchInput = workingUnits(refs.root, branchFiles, intern, withConsistency);
  if (branchInput.flows) branchInput.flows.push(...workingFlows(refs.root, branchExtra));
  const report = { refs, options, counts: { files: branchInput.files } };
  const { ranges, untracked } = changedLines(refs.root, refs.mergeBase);
  const touched = touchedBy(ranges, untracked);
  const baseResult = analyze(baseInput, options);
  const branchResult = analyze(branchInput, options);

  if (withDuplication) {
    const percent = { base: duplication(baseResult.score, baseInput.lines), branch: duplication(branchResult.score, branchInput.lines) };
    Object.assign(report, {
      result: branchResult,
      baseScore: baseResult.score,
      branchScore: branchResult.score,
      codeLines: { base: baseInput.lines, branch: branchInput.lines },
      duplication: percent,
      withinLimit: withinLimit(percent.branch, options.maxDuplication),
      items: findings(baseResult, branchResult, touched),
    });
    Object.assign(report.counts, { functions: branchResult.units.length, touched: branchResult.units.filter(touched).length });
  }
  if (withConsistency) report.consistency = branchConsistency(baseInput.flows, branchInput.flows, touched, options, { base: baseResult.matches, branch: branchResult.matches });
  const duplicationPassed = !withDuplication || (report.withinLimit && report.branchScore <= report.baseScore + 0.05);
  report.passed = duplicationPassed && (!report.consistency || report.consistency.passed);
  process.stdout.write(`${options.json ? JSON.stringify(toJson(report), null, 2) : formatReport(report)}\n`);
  return report.passed ? 0 : 1;
}

/**
 * @returns {Promise<number>} exit code
 */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const info = repoInfo(process.cwd());
  const options = resolveOptions(args, info.root);
  if (options.flows) return runFlows(options, info);
  if (options.all) return runWhole(options, info);
  return runBranch(options);
}

main().then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`dry-check: ${error.message}\n`);
  process.exitCode = 2;
});
