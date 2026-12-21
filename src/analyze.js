const WEIGHTS = { shape: 0.45, flow: 0.35, steps: 0.2 };
const SIZE_RATIO_FLOOR = 0.5;
const MIN_ITEM_NODES = 8;
const MIN_BLOCK_NODES = 40;
const COMMON_ITEM_LIMIT = 40;
const ITEM_LIKENESS_FLOOR = 0.6;
const MAX_STRETCHES = 4;
const MIN_GROUP_COST = 0.05;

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
 * Pairs of runs that share at least one sizable statement or JSX element, as indexes into sequences.
 * @param {object[]} sequences
 * @returns {[number, number][]}
 */
function runPairs(sequences) {
  const postings = new Map();
  sequences.forEach((sequence, index) => {
    for (const item of sequence.items) {
      if (item.nodes < MIN_ITEM_NODES) continue;
      if (!postings.has(item.id)) postings.set(item.id, []);
      postings.get(item.id).push(index);
    }
  });
  const seen = new Set();
  const pairs = [];
  for (const list of postings.values()) {
    if (list.length < 2 || list.length > COMMON_ITEM_LIMIT) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const key = `${list[i]},${list[j]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push([list[i], list[j]]);
      }
    }
  }
  return pairs;
}

/**
 * How alike two different statements or JSX elements are, from their sorted subtree ids. Zero unless they are
 * the same kind of node and close in size.
 * @param {object} x
 * @param {object} y
 * @returns {number}
 */
function itemLikeness(x, y) {
  if (x.kind !== y.kind || !x.bag || !y.bag || Math.min(x.nodes, y.nodes) / Math.max(x.nodes, y.nodes) < SIZE_RATIO_FLOOR) return 0;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < x.bag.length && j < y.bag.length) {
    if (x.bag[i] === y.bag[j]) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (x.bag[i] < y.bag[j]) i += 1;
    else j += 1;
  }
  const likeness = shared / (x.bag.length + y.bag.length - shared);
  return likeness >= ITEM_LIKENESS_FLOOR ? likeness : 0;
}

/**
 * The stretches where two runs line up, best first, allowing some items to differ or be missing on one side.
 * Items match fully when their normalized subtrees are identical, and in part when they are mostly alike. Every
 * item is charged the threshold, so a stretch only scores above zero while enough of it lines up. Stretches never
 * reuse an item, and within one run the two sides never overlap.
 * @param {object} a
 * @param {object} b
 * @param {boolean} same whether a and b are the same run
 * @param {number} threshold
 * @returns {{aFrom: number, aTo: number, bFrom: number, bTo: number, matched: object[]}[]}
 */
function lineUp(a, b, same, threshold) {
  const n = a.items.length;
  const m = b.items.length;
  const width = m + 1;
  const weight = (item) => Math.max(item.lines, 1);
  const credit = new Float64Array((n + 1) * width);
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      if (same && j <= i) continue;
      const x = a.items[i - 1];
      const y = b.items[j - 1];
      const likeness = x.id === y.id ? 1 : itemLikeness(x, y);
      credit[i * width + j] = likeness * Math.min(weight(x), weight(y));
    }
  }
  const usedA = new Uint8Array(n + 1);
  const usedB = new Uint8Array(m + 1);
  const stretches = [];
  for (let round = 0; round < MAX_STRETCHES; round += 1) {
    const score = new Float64Array((n + 1) * width);
    const move = new Uint8Array((n + 1) * width);
    let best = 0;
    let bestAt = 0;
    for (let i = 1; i <= n; i += 1) {
      if (usedA[i] || (same && usedB[i])) continue;
      for (let j = 1; j <= m; j += 1) {
        if (usedB[j] || (same && (j <= i || usedA[j]))) continue;
        const at = i * width + j;
        const x = a.items[i - 1];
        const y = b.items[j - 1];
        const diagonal = score[at - width - 1] + credit[at] - threshold * Math.max(weight(x), weight(y));
        const up = score[at - width] - threshold * weight(x);
        const left = score[at - 1] - threshold * weight(y);
        let value = 0;
        let step = 0;
        if (diagonal > value) { value = diagonal; step = 1; }
        if (up > value) { value = up; step = 2; }
        if (left > value) { value = left; step = 3; }
        score[at] = value;
        move[at] = step;
        if (value > best) { best = value; bestAt = at; }
      }
    }
    if (!best) break;
    let i = Math.floor(bestAt / width);
    let j = bestAt % width;
    const aTo = i - 1;
    const bTo = j - 1;
    const matched = [];
    while (i > 0 && j > 0 && score[i * width + j] > 0) {
      const step = move[i * width + j];
      if (step === 1) {
        const at = i * width + j;
        if (credit[at] > 0) matched.push({ x: a.items[i - 1], y: b.items[j - 1], lines: credit[at] });
        i -= 1;
        j -= 1;
      } else if (step === 2) i -= 1;
      else j -= 1;
    }
    for (let k = i + 1; k <= aTo + 1; k += 1) usedA[k] = 1;
    for (let k = j + 1; k <= bTo + 1; k += 1) usedB[k] = 1;
    if (matched.length) stretches.push({ aFrom: i, aTo, bFrom: j, bTo, matched });
  }
  return stretches;
}

/**
 * A copied stretch of a run, shaped like a function unit so reports and scoring can treat both alike.
 * @param {object} sequence
 * @param {number} from
 * @param {number} to
 * @returns {object}
 */
function blockUnit(sequence, from, to) {
  const items = sequence.items.slice(from, to + 1);
  const startLine = items[0].start;
  const endLine = items[items.length - 1].end;
  let hash = 0;
  for (const item of items) hash = (hash * 31 + item.id) % 2147483647;
  return {
    id: `${sequence.file}::${sequence.owner}::block:${hash}`,
    file: sequence.file,
    name: `${sequence.owner}, lines ${startLine}-${endLine}`,
    startLine,
    endLine,
    lines: items.reduce((sum, item) => sum + Math.max(item.lines, 1), 0),
    nodes: items.reduce((sum, item) => sum + item.nodes, 0),
    steps: items.flatMap((item) => item.steps),
    stepNames: items.flatMap((item) => item.names),
    block: true,
  };
}

/**
 * Copied stretches of statements or JSX, inside or across functions, with names and values ignored.
 * @param {object[]} sequences
 * @param {{threshold: number, minLines: number}} options
 * @returns {object[]}
 */
function blockMatches(sequences, options) {
  const found = [];
  for (const [x, y] of runPairs(sequences)) {
    const a = sequences[x];
    const b = sequences[y];
    const same = x === y;
    for (const hit of lineUp(a, b, same, options.threshold)) {
      const first = blockUnit(a, hit.aFrom, hit.aTo);
      const second = blockUnit(b, hit.bFrom, hit.bTo);
      if (same && first.endLine >= second.startLine && second.endLine >= first.startLine) continue;
      const matchedLines = hit.matched.reduce((sum, pair) => sum + pair.lines, 0);
      const matchedNodes = hit.matched.reduce((sum, pair) => sum + pair.x.nodes, 0);
      const score = matchedLines / Math.max(first.lines, second.lines);
      if (Math.min(first.lines, second.lines) < options.minLines || matchedNodes < MIN_BLOCK_NODES || score < options.threshold) continue;
      found.push({ a: first, b: second, score, shape: score, flow: null, steps: null, block: true });
    }
  }
  return found;
}

/**
 * @param {object} outer
 * @param {object} inner
 * @returns {boolean}
 */
function holds(outer, inner) {
  return outer.file === inner.file && outer.startLine <= inner.startLine && outer.endLine >= inner.endLine;
}

/**
 * Drops matches that sit inside a bigger match on both sides, comparing them with each other and with others. A
 * match that is more alike than the bigger one is kept, so a loose match around a close copy doesn't hide it.
 * @param {object[]} matches
 * @param {object[]} others
 * @param {boolean} [preferred] whether matches win a tie with others of the same size and likeness
 * @returns {object[]}
 */
function withoutInner(matches, others, preferred = false) {
  const all = [...others, ...matches];
  const byFiles = new Map();
  for (const match of all) {
    const key = [match.a.file, match.b.file].sort().join('\n');
    if (!byFiles.has(key)) byFiles.set(key, []);
    byFiles.get(key).push(match);
  }
  const size = (match) => match.a.endLine - match.a.startLine + match.b.endLine - match.b.startLine;
  return matches.filter((match) => !byFiles.get([match.a.file, match.b.file].sort().join('\n')).some((other) => other !== match && other.score >= match.score && size(other) >= size(match) &&
    !(preferred && size(other) === size(match) && other.score === match.score) &&
    ((holds(other.a, match.a) && holds(other.b, match.b)) || (holds(other.a, match.b) && holds(other.b, match.a)))));
}

/**
 * Finds every pair of similar functions and copied blocks, groups the functions, and scores the codebase.
 * In each group the longest member that is not already counted is the one to keep; every other member, except
 * ones inside the kept member, costs its code lines times its closest similarity. Bigger groups are counted first.
 * A code line already counted is only charged again for how much more alike its new copy is, so each code line
 * counts at most once, at the closest similarity it is a copy at, and the score can't pass the number of code lines
 * read. The score is the sum of those costs, so lower is drier. Groups that add almost nothing are not listed.
 * @param {{units: object[], sequences: object[], counted?: Map<string, Uint8Array>}} input counted marks the code
 *   lines of each file that are read
 * @param {{threshold: number, minLines: number}} options
 * @returns {{units: object[], matches: object[], groups: object[], score: number, blockScore: number}}
 */
function analyze(input, options) {
  const units = input.units.filter((unit) => unit.lines >= options.minLines);
  const found = [];
  for (const [i, j] of candidatePairs(units)) {
    const a = units[i];
    const b = units[j];
    if (Math.min(a.nodes, b.nodes) / Math.max(a.nodes, b.nodes) < SIZE_RATIO_FLOOR || nested(a, b)) continue;
    const sim = similarity(a, b);
    if (sim.score >= options.threshold) found.push({ a, b, ...sim });
  }
  const allBlocks = blockMatches(input.sequences, options);
  const functionMatches = withoutInner(withoutEchoes(found, units), allBlocks, true);
  const blocks = withoutInner(allBlocks, functionMatches);

  const parent = new Map(units.map((unit) => [unit.id, unit.id]));
  const find = (id) => {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  const best = new Map();
  for (const match of functionMatches) {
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
  const weights = new Map();
  const linesIn = (file) => {
    if (!weights.has(file)) weights.set(file, new Map());
    return weights.get(file);
  };
  const isCode = (unit, line) => {
    const counted = input.counted && input.counted.get(unit.file);
    return !counted || Boolean(counted[line]);
  };
  const covered = (unit) => {
    const lines = linesIn(unit.file);
    let code = 0;
    let held = 0;
    for (let line = unit.startLine; line <= unit.endLine; line += 1) {
      if (!isCode(unit, line)) continue;
      code += 1;
      held += lines.has(line) ? 1 : 0;
    }
    return code > 0 && held >= code / 2;
  };
  const charge = (unit, similarity) => {
    const lines = linesIn(unit.file);
    let gain = 0;
    for (let line = unit.startLine; line <= unit.endLine; line += 1) {
      const before = lines.get(line) || 0;
      if (!isCode(unit, line) || similarity <= before) continue;
      gain += similarity - before;
      lines.set(line, similarity);
    }
    return gain;
  };
  const inside = (inner, outer) => inner !== outer && inner.file === outer.file && outer.startLine <= inner.startLine && inner.endLine <= outer.endLine;
  const costOf = (others, kept, similarityOf) => others.reduce((sum, item) => (inside(item, kept) ? sum : sum + charge(item, similarityOf(item))), 0);
  let score = 0;
  const groups = [];
  const functionGroups = [...byRoot.values()].sort((x, y) => Math.max(...y.map((unit) => unit.lines)) - Math.max(...x.map((unit) => unit.lines)));
  for (const members of functionGroups) {
    const counted = new Set(members.filter(covered));
    members.sort((x, y) => counted.has(x) - counted.has(y) || y.lines - x.lines);
    const cost = costOf(members.slice(1), members[0], (unit) => best.get(unit.id));
    score += cost;
    if (cost >= MIN_GROUP_COST) groups.push({ members: members.map((unit) => ({ unit, similarity: best.get(unit.id), counted: counted.has(unit) })), cost });
  }
  const regions = [];
  const regionOf = (unit) => {
    const hit = regions.find((region) => region.unit.file === unit.file &&
      Math.min(region.unit.endLine, unit.endLine) - Math.max(region.unit.startLine, unit.startLine) + 1 >= Math.max(region.unit.endLine - region.unit.startLine + 1, unit.endLine - unit.startLine + 1) / 2);
    if (hit) return hit;
    const region = { unit, root: null, best: 0 };
    region.root = region;
    regions.push(region);
    return region;
  };
  const top = (region) => {
    while (region.root !== region) region = region.root;
    return region;
  };
  for (const match of blocks) {
    const a = regionOf(match.a);
    const b = regionOf(match.b);
    a.best = Math.max(a.best, match.score);
    b.best = Math.max(b.best, match.score);
    top(a).root = top(b);
  }
  const clusters = new Map();
  for (const region of regions) {
    const root = top(region);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(region);
  }
  let blockScore = 0;
  for (const members of clusters.values()) {
    for (const region of members) region.counted = covered(region.unit);
    members.sort((x, y) => x.counted - y.counted || y.unit.lines - x.unit.lines);
    const regionOfUnit = new Map(members.map((region) => [region.unit, region]));
    const cost = costOf(members.slice(1).map((region) => region.unit), members[0].unit, (unit) => regionOfUnit.get(unit).best);
    blockScore += cost;
    score += cost;
    if (cost >= MIN_GROUP_COST) groups.push({ members: members.map((region) => ({ unit: region.unit, similarity: region.best, counted: region.counted })), cost, block: true });
  }
  return { units, matches: [...functionMatches, ...blocks], groups, score, blockScore };
}

module.exports = { analyze };
