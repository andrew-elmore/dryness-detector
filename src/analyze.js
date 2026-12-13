const WEIGHTS = { shape: 0.45, flow: 0.35, steps: 0.2 };
const SIZE_RATIO_FLOOR = 0.5;

/**
 * @param {Map<any, number>} counts
 * @returns {number}
 */
function total(counts) {
  let sum = 0;
  for (const value of counts.values()) sum += value;
  return sum;
}

/**
 * Overlap of two counted sets, from 0 (nothing shared) to 1 (identical). Null when both are empty.
 * @param {Map<any, number>} a
 * @param {Map<any, number>} b
 * @returns {number|null}
 */
function overlap(a, b) {
  const sizeA = total(a);
  const sizeB = total(b);
  if (!sizeA && !sizeB) return null;
  let shared = 0;
  for (const [key, count] of a) shared += Math.min(count, b.get(key) || 0);
  return shared / (sizeA + sizeB - shared);
}

/**
 * How alike two functions are, from 0 to 1, blending syntax shape, data flow and step order.
 * @param {object} a
 * @param {object} b
 * @returns {{score: number, shape: number|null, flow: number|null, steps: number|null}}
 */
function similarity(a, b) {
  const parts = { shape: overlap(a.subtrees, b.subtrees), flow: overlap(a.flow, b.flow), steps: overlap(a.runs, b.runs) };
  let weighted = 0;
  let weight = 0;
  for (const key of Object.keys(WEIGHTS)) {
    if (parts[key] === null) continue;
    weighted += parts[key] * WEIGHTS[key];
    weight += WEIGHTS[key];
  }
  return { score: weight ? weighted / weight : 0, ...parts };
}

/**
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
function nested(a, b) {
  return a.file === b.file && ((a.startLine <= b.startLine && a.endLine >= b.endLine) || (b.startLine <= a.startLine && b.endLine >= a.endLine));
}

/**
 * Pairs of functions that share at least one sizable piece of structure.
 * @param {object[]} units
 * @returns {[number, number][]}
 */
function candidatePairs(units) {
  const postings = new Map();
  units.forEach((unit, index) => {
    for (const id of unit.indexed) {
      if (!postings.has(id)) postings.set(id, []);
      postings.get(id).push(index);
    }
  });
  const commonLimit = Math.max(50, Math.ceil(units.length * 0.02));
  const seen = new Set();
  const pairs = [];
  for (const list of postings.values()) {
    if (list.length < 2 || list.length > commonLimit) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const key = list[i] * units.length + list[j];
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push([list[i], list[j]]);
      }
    }
  }
  return pairs;
}

/**
 * Drops matches that only repeat a bigger match: a function and the callback that makes up most of it
 * would otherwise be counted once each, and so would the matching callbacks inside two matching functions.
 * @param {object[]} matches
 * @param {object[]} units
 * @returns {object[]}
 */
function withoutEchoes(matches, units) {
  const outer = new Map(units.map((unit) => [unit.id, [unit.id]]));
  for (const unit of units) {
    for (const other of units) {
      if (other !== unit && nested(unit, other) && other.endLine - other.startLine > unit.endLine - unit.startLine) outer.get(unit.id).push(other.id);
    }
  }
  const matched = new Set(matches.map((match) => `${match.a.id}\n${match.b.id}`));
  const isMatched = (x, y) => matched.has(`${x}\n${y}`) || matched.has(`${y}\n${x}`);
  return matches.filter((match) => !outer.get(match.a.id).some((x) =>
    outer.get(match.b.id).some((y) => (x !== match.a.id || y !== match.b.id) && isMatched(x, y))));
}

/**
 * Finds every pair of similar functions, groups them, and scores the codebase.
 * In each group the longest function is the one to keep; every other member costs its code lines times
 * its closest similarity. The score is the sum of those costs, so lower is drier.
 * @param {object[]} allUnits
 * @param {{threshold: number, minLines: number}} options
 * @returns {{units: object[], matches: object[], groups: {members: {unit: object, similarity: number}[], cost: number}[], score: number}}
 */
function analyze(allUnits, options) {
  const units = allUnits.filter((unit) => unit.lines >= options.minLines);
  const found = [];
  for (const [i, j] of candidatePairs(units)) {
    const a = units[i];
    const b = units[j];
    if (Math.min(a.nodes, b.nodes) / Math.max(a.nodes, b.nodes) < SIZE_RATIO_FLOOR || nested(a, b)) continue;
    const sim = similarity(a, b);
    if (sim.score >= options.threshold) found.push({ a, b, ...sim });
  }
  const matches = withoutEchoes(found, units);

  const parent = new Map(units.map((unit) => [unit.id, unit.id]));
  const find = (id) => {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  const best = new Map();
  for (const match of matches) {
    parent.set(find(match.a.id), find(match.b.id));
    best.set(match.a.id, Math.max(best.get(match.a.id) || 0, match.score));
    best.set(match.b.id, Math.max(best.get(match.b.id) || 0, match.score));
  }
  const byRoot = new Map();
  for (const unit of units) {
    if (!best.has(unit.id)) continue;
    const root = find(unit.id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(unit);
  }
  const groups = [...byRoot.values()].map((members) => {
    members.sort((x, y) => y.lines - x.lines);
    const cost = members.slice(1).reduce((sum, unit) => sum + unit.lines * best.get(unit.id), 0);
    return { members: members.map((unit) => ({ unit, similarity: best.get(unit.id) })), cost };
  });
  const score = groups.reduce((sum, group) => sum + group.cost, 0);
  return { units, matches, groups, score };
}

module.exports = { analyze };
