#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { repoInfo, resolveRefs, workingFiles, treeFiles, readBlobs, changedLines } = require('../src/git');
const { sourceFiles, prepare, extractUnits } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { analyzeLifecycles } = require('../src/lifecycle');
const { buildFlows } = require('../src/flow/flows');
const { commonSteps } = require('../src/sequence');
const { analyzeConsistency } = require('../src/consistency');
const javascript = require('../src/languages/javascript');

const MIN_GROWTH = 1;
const CONFIG_FILE = '.drycheckrc.json';
const DEFAULTS = { base: 'develop', threshold: 0.8, minLines: 6, includeTests: false, maxDuplication: null };
const CONFIG_TYPES = { base: 'string', threshold: 'number', minLines: 'number', includeTests: 'boolean', maxDuplication: 'number' };

const USAGE = `Usage: dry-check [base-branch] [options]
       dry-check --all [options]
       dry-check --lifecycle [--json] [--include-tests]
       dry-check --flows [--json] [--include-tests]

Scores how much near-duplicate code the current branch has compared with
base-branch (default: develop), and lists the functions the branch added or
changed that closely match other code in the repo, whole functions or copied blocks. Lower scores are drier.
Reads JavaScript, TypeScript, Python, C# and Rust (C#, Python and Rust need Node 18+).

With --all there is no comparison: it scores the whole codebase as it is now
and lists every group of near-duplicate functions, biggest savings first.

Options:
  --all               check the whole codebase instead of comparing with a branch
  --lifecycle         check how JavaScript and TypeScript load, keep and show server
                      data, and list the places that do it differently from the rest
  --flows             list every data flow inside each function of the whole codebase:
                      where the data enters, what is done to it, where it leaves,
                      how many records it holds, and the file and line; then each flow
                      followed across functions and files, with the functions it passes
                      through and the share of calls that are linked; then the groups of
                      flows of the same kind and the usual way of each (for checking how
                      flows are read)
  --threshold <0-1>   how alike two functions must be to count (default 0.8)
  --min-lines <n>     ignore functions shorter than this many code lines (default 6)
  --include-tests     also check test files
  --no-include-tests  skip test files, even when the config file includes them
  --max-duplication <percent>
                      fail when more than this percent of the code is near-copies
  --config <file>     read options from this file (default: ${CONFIG_FILE} at the repo root)
  --json              print the result as JSON
  -h, --help          show this help

Options on the command line override the config file.

A "dry-check-ignore" comment leaves out the function below it, and a file with a
"dry-check-ignore-file" comment is not read.

Exit code is 1 when the branch scores worse than the base, or when the
duplication is above --max-duplication; 0 otherwise. It is 2 when the check
cannot run, like for a bad option, a bad config file or a missing branch.`;

/**
 * Reads the command line. Only the options it gives are set, so they can override the config file.
 * @param {string[]} argv
 * @returns {{all: boolean, lifecycle: boolean, flows: boolean, json: boolean, help: boolean, config: string|null, given: object}}
 */
function parseArgs(argv) {
  const options = { all: false, lifecycle: false, flows: false, json: false, help: false, config: null, given: {} };
  const { given } = options;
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
    else if (arg === '--lifecycle') options.lifecycle = true;
    else if (arg === '--flows') options.flows = true;
    else if (arg === '--include-tests') given.includeTests = true;
    else if (arg === '--no-include-tests') given.includeTests = false;
    else if (arg === '--threshold') given.threshold = number();
    else if (arg === '--min-lines') given.minLines = number();
    else if (arg === '--max-duplication') given.maxDuplication = number();
    else if (arg === '--config') options.config = value();
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
    else given.base = arg;
  }
  return options;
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
    config = JSON.parse(fs.readFileSync(where, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Could not read ${where}: ${error.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${where} must hold a JSON object`);
  for (const [key, value] of Object.entries(config)) {
    if (!Object.prototype.hasOwnProperty.call(CONFIG_TYPES, key)) throw new Error(`${where}: unknown option "${key}"`);
    if (typeof value !== CONFIG_TYPES[key]) throw new Error(`${where}: "${key}" must be a ${CONFIG_TYPES[key]}`);
  }
  return config;
}

/**
 * The options to run with: the defaults, then the config file, then the command line.
 * @param {object} args from parseArgs
 * @param {string} root
 * @returns {{base: string, all: boolean, lifecycle: boolean, flows: boolean, threshold: number, minLines: number, includeTests: boolean, maxDuplication: number|null, json: boolean}}
 */
function resolveOptions(args, root) {
  const options = { ...DEFAULTS, ...readConfig(root, args.config), ...args.given, all: args.all, lifecycle: args.lifecycle, flows: args.flows, json: args.json };
  if (!(options.threshold > 0 && options.threshold <= 1)) throw new Error('threshold must be between 0 and 1');
  if (!(options.minLines >= 1)) throw new Error('minLines must be 1 or more');
  if (options.maxDuplication !== null && !(options.maxDuplication >= 0 && options.maxDuplication <= 100)) throw new Error('maxDuplication must be a percent from 0 to 100');
  return options;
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
 * @param {object} report
 * @returns {string}
 */
function formatReport(report) {
  const out = [];
  const { refs, baseScore, branchScore, items, counts } = report;
  const delta = branchScore - baseScore;
  const verdict = delta > 0.05 ? 'worse' : delta < -0.05 ? 'better' : 'no change';
  out.push(`DRY check: ${refs.branch} vs ${refs.baseRef} (compared from ${refs.mergeBase.slice(0, 8)}, where this branch left ${refs.baseRef})`);
  out.push(`Read ${counts.files} files, ${counts.functions} functions of ${report.options.minLines}+ code lines, ${counts.touched} of them added or changed on this branch.`);
  out.push('');
  out.push(`Score  ${refs.baseRef}: ${fixed(baseScore)}   this branch: ${fixed(branchScore)}   change: ${delta >= 0 ? '+' : ''}${fixed(delta)} (${verdict})`);
  out.push(`Duplication  ${refs.baseRef}: ${report.duplication.base.toFixed(2)}% of ${report.codeLines.base} code lines   this branch: ${report.duplication.branch.toFixed(2)}% of ${report.codeLines.branch}${limitText(report.options.maxDuplication, report.withinLimit)}`);
  out.push('The score is roughly how many lines of code are near-copies of other code. Lower is drier.');
  out.push('');
  if (!items.length) {
    out.push('Nothing this branch added or changed closely matches other code.');
    return out.join('\n');
  }
  out.push(`${items.length} ${items.length === 1 ? 'place' : 'places'} on this branch closely ${items.length === 1 ? 'matches' : 'match'} other code:`);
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
    }
  });
  return out.join('\n');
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
  out.push(`Read ${counts.files} files, ${counts.functions} functions of ${options.minLines}+ code lines.`);
  out.push('');
  out.push(`Score: ${fixed(result.score)}`);
  out.push(`Duplication: ${report.duplication.toFixed(2)}% of ${report.codeLines} code lines${limitText(options.maxDuplication, report.passed)}`);
  out.push('The score is roughly how many lines of code are near-copies of other code. Lower is drier.');
  out.push('');
  if (!report.groups.length) {
    out.push('Nothing closely matches anything else.');
    return out.join('\n');
  }
  out.push(`${report.groups.length} group${report.groups.length === 1 ? '' : 's'} of near-duplicate functions, biggest savings first:`);
  report.groups.forEach((group, index) => {
    out.push('');
    out.push(`${index + 1}. ${group.block ? 'copied block' : `${group.members.length} copies`}, about ${fixed(group.cost)} lines could be shared`);
    group.members.forEach((member, position) => {
      const { unit } = member;
      const note = position === 0 ? 'kept' : `${percent(member.similarity)} alike${member.counted ? ', already counted as part of a copied function' : ''}`;
      out.push(`   ${unit.file}:${unit.startLine}  ${unit.name}  (${unit.lines} lines, ${note})`);
    });
    if (group.shared.length) out.push(`   shared steps: ${describeSteps(group.shared)}`);
  });
  return out.join('\n');
}

/**
 * @param {object} report
 * @returns {object}
 */
function wholeToJson(report) {
  return {
    mode: 'all',
    branch: report.info.branch,
    score: report.result.score,
    codeLines: report.codeLines,
    duplication: report.duplication,
    maxDuplication: report.options.maxDuplication,
    passed: report.passed,
    counts: report.counts,
    groups: report.groups.map((group) => ({
      cost: group.cost,
      kind: group.block ? 'block' : 'functions',
      members: group.members.map((member, position) => ({ ...place(member.unit), kept: position === 0, similarity: member.similarity, alreadyCounted: Boolean(member.counted) })),
      sharedSteps: group.shared,
    })),
  };
}

/**
 * Fingerprints a set of files into one input for the analyzer.
 * @param {{file: string, text: string}[]} sources
 * @param {Map<string, number>} intern
 * @returns {{units: object[], sequences: object[], lines: number, counted: Map<string, Uint8Array>, files: number}}
 */
function fingerprint(sources, intern) {
  const parts = sources.map(({ file, text }) => extractUnits(file, text, intern));
  return {
    units: parts.flatMap((part) => part.units),
    sequences: parts.flatMap((part) => part.sequences),
    lines: parts.reduce((sum, part) => sum + part.lines, 0),
    counted: new Map(sources.map(({ file }, index) => [file, parts[index].counted])),
    files: parts.filter((part) => !part.ignored).length,
  };
}

/**
 * Fingerprints the given source files of the working tree.
 * @param {string} root
 * @param {string[]} files
 * @param {Map<string, number>} intern
 * @returns {{units: object[], sequences: object[], lines: number, counted: Map<string, Uint8Array>, files: number}}
 */
function workingUnits(root, files, intern) {
  return fingerprint(files.map((file) => ({ file, text: fs.readFileSync(path.join(root, file), 'utf8') })), intern);
}

/**
 * Scores the whole codebase and lists every group of near-duplicates.
 * @param {object} options
 * @param {{root: string, branch: string}} info
 * @returns {Promise<number>} exit code
 */
async function runWhole(options, info) {
  const files = sourceFiles(workingFiles(info.root), options.includeTests);
  await prepare(files);
  const input = workingUnits(info.root, files, new Map());
  const result = analyze(input, options);
  const groups = result.groups
    .map((group) => ({ ...group, shared: sharedSteps(group.members.map((member) => member.unit)) }))
    .sort((x, y) => y.cost - x.cost);
  const percent = duplication(result.score, input.lines);
  const passed = withinLimit(percent, options.maxDuplication);
  const report = { info, options, result, groups, codeLines: input.lines, duplication: percent, passed, counts: { files: input.files, functions: result.units.length } };
  process.stdout.write(`${options.json ? JSON.stringify(wholeToJson(report), null, 2) : formatWholeReport(report)}\n`);
  return passed ? 0 : 1;
}

/**
 * @param {object} report
 * @returns {object}
 */
function toJson(report) {
  return {
    branch: report.refs.branch,
    base: report.refs.baseRef,
    mergeBase: report.refs.mergeBase,
    scores: { base: report.baseScore, branch: report.branchScore, change: report.branchScore - report.baseScore },
    codeLines: report.codeLines,
    duplication: report.duplication,
    maxDuplication: report.options.maxDuplication,
    passed: report.passed,
    counts: report.counts,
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
      })),
    })),
  };
}

/**
 * @param {object} unit
 * @returns {string}
 */
function unitPlace(unit) {
  return `${unit.name} (${unit.file}:${unit.line})`;
}

/**
 * How a component reaches a request, like CollectionPage → loadCollections → collectionsApi.listCollections.
 * @param {object} entry
 * @returns {string}
 */
function chainText(entry) {
  return [unitPlace(entry.component), ...entry.chain.map((unit) => unit.name)].join(' → ');
}

/**
 * @param {object} entry
 * @returns {string}
 */
function styleText(entry) {
  if (entry.style === 'store') return `through the store (${entry.slice})`;
  if (entry.style === 'hook') return `through hook ${entry.chain.find((unit) => unit.role === 'hook').name}`;
  return 'called directly';
}

/**
 * @param {object} report
 * @returns {string}
 */
function formatLifecycleReport(report) {
  const { result } = report;
  const out = [`Data lifecycle check: ${path.basename(report.info.root)}`];
  out.push(`Read ${result.counts.files} files: ${result.counts.requests} server requests, ${result.counts.endpoints} of them reached from ${result.counts.components} components, ${result.counts.slices} store slices.`, '');
  out.push('How each kind of data is handled (by the way most screens reach it):');
  for (const [label, counts] of Object.entries(result.tallies)) {
    const parts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([style, count]) => `${style} ${count}`);
    if (parts.length) out.push(`  ${label}: ${parts.join(', ')}`);
  }
  out.push('', result.mixed.length ? `The same data handled more than one way (${result.mixed.length}):` : 'No data is handled more than one way.');
  result.mixed.forEach((group, index) => {
    out.push('', `${index + 1}. ${group.endpoint}`);
    for (const style of group.styles) {
      const entries = group.entries.filter((entry) => entry.style === style);
      out.push(`   ${styleText(entries[0])}, from ${entries.length} component${entries.length === 1 ? '' : 's'}:`);
      for (const entry of entries.slice(0, 3)) out.push(`      ${chainText(entry)}`);
      if (entries.length > 3) out.push(`      and ${entries.length - 3} more`);
    }
  });
  out.push('', result.minority.length ? `Data handled differently from similar data (${result.minority.length}):` : 'No data is handled differently from similar data.');
  result.minority.forEach((finding, index) => {
    const others = finding.total - finding.share;
    const what = `${finding.read ? 'loads' : 'changes'} of ${finding.kind === 'list' ? 'lists' : 'single records'}`;
    const first = finding.groups[0].entries.find((entry) => entry.style === finding.main);
    const subject = finding.groups.length === 1 ? finding.groups[0].endpoint : `${finding.groups.length} requests under ${finding.groups[0].endpoint.replace(/\/[^/]*$/, '')}/`;
    out.push('', `${index + 1}. ${subject} ${finding.groups.length === 1 ? 'is' : 'are'} ${styleText(first)}; ${others} of ${finding.total} other ${what} are handled another way`);
    for (const group of finding.groups) {
      const entries = group.entries.filter((entry) => entry.style === finding.main);
      if (finding.groups.length > 1) out.push(`   ${group.endpoint}`);
      for (const entry of entries.slice(0, 3)) out.push(`${finding.groups.length > 1 ? '      ' : '   '}${chainText(entry)}`);
      if (entries.length > 3) out.push(`${finding.groups.length > 1 ? '      ' : '   '}and ${entries.length - 3} more`);
    }
  });
  const { usual } = result;
  out.push('', result.offShape.length ? `Store slices that track loading or errors differently (${result.offShape.length}):` : 'Every store slice tracks loading and errors the same way.');
  if (result.offShape.length) out.push(`Most slices use ${[usual.loading, usual.error].filter(Boolean).map((word) => `"${word}"`).join(' and ')}.`);
  for (const shape of result.offShape) out.push(`  ${shape.slice} (${shape.file}:${shape.line}) has no ${shape.missing.map((word) => `"${word}"`).join(' or ')}; it tracks: ${[...new Set(shape.status)].join(', ') || 'nothing'}`);
  return out.join('\n');
}

/**
 * @param {object} report
 * @returns {object}
 */
function lifecycleToJson(report) {
  const { result } = report;
  const entryJson = (entry) => ({ style: entry.style, slice: entry.slice, component: { name: entry.component.name, file: entry.component.file, line: entry.component.line }, via: entry.chain.map((unit) => ({ name: unit.name, role: unit.role, file: unit.file, line: unit.line })) });
  const groupJson = (group) => ({ endpoint: group.endpoint, read: group.read, kind: group.kind, main: group.main, styles: group.styles, entries: group.entries.map(entryJson) });
  return {
    counts: result.counts,
    tallies: result.tallies,
    mixed: result.mixed.map(groupJson),
    minority: result.minority.map((finding) => ({ read: finding.read, kind: finding.kind, main: finding.main, share: finding.share, total: finding.total, endpoints: finding.groups.map(groupJson) })),
    usual: result.usual,
    slices: result.shapes.map((shape) => ({ slice: shape.slice, file: shape.file, line: shape.line, status: shape.status, shownBy: (result.shown.get(shape.slice) || []).map((unit) => unit.name) })),
    offShape: result.offShape.map((shape) => ({ slice: shape.slice, file: shape.file, line: shape.line, status: shape.status, missing: shape.missing })),
    endpoints: result.endpoints.map(groupJson),
  };
}

/**
 * @param {object} options
 * @param {{root: string, branch: string}} info
 * @returns {number} exit code
 */
function runLifecycle(options, info) {
  const files = sourceFiles(workingFiles(info.root), options.includeTests).filter((file) => javascript.pattern.test(file));
  const sources = files.map((file) => ({ file, text: fs.readFileSync(path.join(info.root, file), 'utf8') }));
  const report = { info, result: analyzeLifecycles(sources) };
  process.stdout.write(`${options.json ? JSON.stringify(lifecycleToJson(report), null, 2) : formatLifecycleReport(report)}\n`);
  return 0;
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
 * that carry data are linked; then the groups the traced flows are compared in, with their usual ways.
 * @param {ReturnType<typeof buildFlows>} result
 * @param {object[]} groups the groups of analyzeConsistency
 * @returns {string}
 */
function formatFlows(result, groups) {
  const shown = result.functions.filter((fn) => fn.flows.length);
  const count = shown.reduce((sum, fn) => sum + fn.flows.length, 0);
  const { resolution } = result;
  const out = [`Data flows: ${count} in ${shown.length} functions. A local flow ends at a call to code of this codebase (call) and another starts at its result (callee); traced flows follow them across functions.`];
  out.push('Each flow: file:line  source (records) -> operations -> sink (line). ? marks a guess from a name.');
  for (const fn of shown) {
    out.push('', `${fn.file}:${fn.line}  ${fn.name}${fn.entry ? `  ${fn.entry.verb || 'ANY'} ${fn.entry.path}` : ''}${fn.summary.role ? `  [${fn.summary.role}]` : ''}`);
    for (const flow of fn.flows) out.push(`   ${flow.file}:${flow.source.line}  ${flowEnd(flow.source)}${flow.cardinality ? ` (${flow.cardinality})` : ''} -> ${opsText(flow.ops)} -> ${flowEnd(flow.sink)} (line ${flow.sink.line})`);
  }
  out.push('', `Traced flows: ${resolution.flows}, ${resolution.resolvedFlows} resolved. Calls that carry data: ${resolution.calls}, ${Math.round(resolution.share * 100)}% linked (${resolution.strong} strong, ${resolution.weak} weak, ${resolution.unresolved} unresolved).`);
  out.push('Each traced flow: source file:line -> operations -> sink file:line, then the functions it passes through. [unresolved] marks one that passes a call whose function cannot be told; [weak] one linked by name only.');
  for (const flow of result.traced) {
    const marks = `${flow.resolved ? '' : '[unresolved] '}${flow.weak ? '[weak] ' : ''}`;
    out.push(`   ${marks}${flowEnd(flow.source)} ${flow.source.file}:${flow.source.line}${flow.cardinality ? ` (${flow.cardinality})` : ''} -> ${opsText(flow.ops)} -> ${flowEnd(flow.sink)} ${flow.sink.file}:${flow.sink.line}`);
    out.push(`      via ${flow.via.map((hop) => `${hop.function} (${hop.file}:${hop.line})`).join(' > ')}`);
  }
  return [...out, '', ...groupLines(groups)].join('\n');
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
    out.push('', `${group.key}${group.language ? ` (${group.language})` : ''}: ${group.size} flows, ${group.functions} functions, ${group.files} files${group.judged ? '' : ', not judged'}`);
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
 * Lists every local data flow of the whole codebase, every flow traced across functions, and the groups they are
 * compared in with their usual ways, for checking how flows are read.
 * @param {object} options
 * @param {{root: string, branch: string}} info
 * @returns {Promise<number>} exit code
 */
async function runFlows(options, info) {
  const files = sourceFiles(workingFiles(info.root), options.includeTests);
  await prepare(files);
  const intern = new Map();
  const result = buildFlows(files.map((file) => extractUnits(file, fs.readFileSync(path.join(info.root, file), 'utf8'), intern, { consistency: true }).flow));
  const { groups } = analyzeConsistency({ flows: result });
  process.stdout.write(`${options.json ? JSON.stringify({ functions: result.functions, traced: result.traced, resolution: result.resolution, groups }, null, 2) : formatFlows(result, groups)}\n`);
  return 0;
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
  if (options.lifecycle) return runLifecycle(options, info);
  if (options.flows) return runFlows(options, info);
  if (options.all) return runWhole(options, info);
  const refs = resolveRefs(process.cwd(), options.base);
  const intern = new Map();
  const allBase = treeFiles(refs.root, refs.mergeBase);
  const keptBase = new Set(sourceFiles(allBase.map((entry) => entry.file), options.includeTests));
  const baseEntries = allBase.filter((entry) => keptBase.has(entry.file));
  const branchFiles = sourceFiles(workingFiles(refs.root), options.includeTests);
  await prepare([...baseEntries.map((entry) => entry.file), ...branchFiles]);
  const blobs = readBlobs(refs.root, baseEntries.map((entry) => entry.sha));
  const baseInput = fingerprint(baseEntries.map((entry) => ({ file: entry.file, text: blobs.get(entry.sha) })), intern);

  const branchInput = workingUnits(refs.root, branchFiles, intern);

  const baseResult = analyze(baseInput, options);
  const branchResult = analyze(branchInput, options);
  const { ranges, untracked } = changedLines(refs.root, refs.mergeBase);
  const touched = touchedBy(ranges, untracked);

  const percent = { base: duplication(baseResult.score, baseInput.lines), branch: duplication(branchResult.score, branchInput.lines) };
  const report = {
    refs,
    options,
    baseScore: baseResult.score,
    branchScore: branchResult.score,
    codeLines: { base: baseInput.lines, branch: branchInput.lines },
    duplication: percent,
    withinLimit: withinLimit(percent.branch, options.maxDuplication),
    items: findings(baseResult, branchResult, touched),
    counts: {
      files: branchInput.files,
      functions: branchResult.units.length,
      touched: branchResult.units.filter(touched).length,
    },
  };
  report.passed = report.withinLimit && report.branchScore <= report.baseScore + 0.05;
  process.stdout.write(`${options.json ? JSON.stringify(toJson(report), null, 2) : formatReport(report)}\n`);
  return report.passed ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`dry-check: ${error.message}\n`);
  process.exitCode = 2;
});
