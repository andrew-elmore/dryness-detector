const INDEXED_SUBTREE = 6;
const COUNTED_SUBTREE = 3;
const MIN_BAG_NODES = 8;
const CONTROL_STEPS = new Set(['if', 'loop', 'switch', 'try']);

/**
 * A language adapter: everything the fingerprints need to know about one language's syntax tree.
 * @typedef {object} Language
 * @property {(file: string, text: string) => object} parse returns the root node
 * @property {(node: object) => object[]} all every child, for walking the tree
 * @property {(node: object) => object[]} children children with types, casts, comments and the like removed
 * @property {(node: object) => string} label what a node contributes to the shape fingerprint
 * @property {(node: object) => string|null} stepOf the operation a node performs, or null
 * @property {(node: object, step: string) => string} stepName the real name to show for a step
 * @property {(node: object) => object[]|null} runOf the items of a row that can be lined up, or null
 * @property {(node: object) => boolean} isFunction whether a node is a function with a body
 * @property {(node: object) => string} qualifiedName a function's name with its enclosing classes and functions
 * @property {(node: object) => string|number} kind a node's kind, for comparing row items
 * @property {(node: object) => number} start offset of a node's first character
 * @property {(node: object) => number} end offset just past a node's last character
 * @property {(fn: object) => Map<string, object[]>} flowEvents per local variable, its definitions and uses
 * @property {(text: string) => number} codeLines lines that hold code rather than blanks or comments, for any text
 * @property {(node: object, text: string) => number} lines how many lines of code a node spans
 */

/**
 * The data-flow fingerprint: for every local variable, where its value came from and the order it is used in.
 * @param {Map<string, {pos: number, kind: string, what: string}[]>} events
 * @returns {Map<string, number>}
 */
function flowFeatures(events) {
  const features = new Map();
  const bump = (key) => features.set(key, (features.get(key) || 0) + 1);
  for (const list of events.values()) {
    if (!list.some((event) => event.kind === 'def')) continue;
    list.sort((a, b) => a.pos - b.pos);
    let source = 'outer';
    let previous = null;
    for (const event of list) {
      if (event.kind === 'def') {
        source = event.what;
        previous = null;
        bump(`from:${source}`);
        continue;
      }
      bump(`${source}>${event.what}`);
      if (previous) bump(`${previous}>>${event.what}`);
      previous = event.what;
    }
  }
  return features;
}

/**
 * The steps a node performs: control flow where it starts, everything else once its inputs are worked out.
 * Steps are normalized for matching; names keep the real function and method names for the report.
 * @param {Language} lang
 * @param {object} root
 * @param {boolean} includeSelf whether the root's own step counts
 * @returns {{steps: string[], names: string[]}}
 */
function stepsOf(lang, root, includeSelf = false) {
  const steps = [];
  const names = [];
  const visit = (node) => {
    const step = lang.stepOf(node);
    const first = step && CONTROL_STEPS.has(step);
    if (first) {
      steps.push(step);
      names.push(lang.stepName(node, step));
    }
    for (const child of lang.all(node)) visit(child);
    if (step && !first) {
      steps.push(step);
      names.push(lang.stepName(node, step));
    }
  };
  if (includeSelf) visit(root);
  else for (const child of lang.all(root)) visit(child);
  return { steps, names };
}

/**
 * Two- and three-step runs of a step list, counted.
 * @param {string[]} steps
 * @returns {Map<string, number>}
 */
function stepRuns(steps) {
  const runs = new Map();
  for (let i = 0; i < steps.length; i += 1) {
    for (const size of [2, 3]) {
      if (i + size > steps.length) continue;
      const key = steps.slice(i, i + size).join('>');
      runs.set(key, (runs.get(key) || 0) + 1);
    }
  }
  return runs;
}

/**
 * Gives every node under root an interned id for its normalized subtree, and its size in nodes.
 * @param {Language} lang
 * @param {object} root
 * @param {Map<string, number>} intern
 * @param {Map<object, {id: number, size: number}>} shapes filled in place
 * @returns {Map<object, {id: number, size: number}>}
 */
function shapesOf(lang, root, intern, shapes = new Map()) {
  const visit = (node) => {
    let size = 1;
    const ids = [];
    for (const child of lang.children(node)) {
      const result = visit(child);
      size += result.size;
      ids.push(result.id);
    }
    const key = `${lang.label(node)}(${ids.join(',')})`;
    let id = intern.get(key);
    if (id === undefined) {
      id = intern.size;
      intern.set(key, id);
    }
    const result = { id, size };
    shapes.set(node, result);
    return result;
  };
  visit(root);
  return shapes;
}

/**
 * The structural fingerprint: every subtree of the normalized syntax tree, as interned ids.
 * @param {Language} lang
 * @param {object} fn
 * @param {Map<object, {id: number, size: number}>} shapes
 * @param {Map<string, number>} intern
 * @returns {{subtrees: Map<number, number>, indexed: Set<number>, nodes: number}}
 */
function structure(lang, fn, shapes, intern) {
  if (!shapes.has(fn)) shapesOf(lang, fn, intern, shapes);
  const subtrees = new Map();
  const indexed = new Set();
  const visit = (node) => {
    const { id, size } = shapes.get(node);
    if (size >= COUNTED_SUBTREE) subtrees.set(id, (subtrees.get(id) || 0) + 1);
    if (size >= INDEXED_SUBTREE) indexed.add(id);
    for (const child of lang.children(node)) visit(child);
  };
  visit(fn);
  return { subtrees, indexed, nodes: shapes.get(fn).size };
}

/**
 * The ids of every sizable subtree under a node, sorted, so two near-identical statements can be compared.
 * @param {Language} lang
 * @param {object} root
 * @param {Map<object, {id: number, size: number}>} shapes
 * @returns {Int32Array}
 */
function bagOf(lang, root, shapes) {
  const ids = [];
  const visit = (node) => {
    const shape = shapes.get(node);
    if (shape && shape.size >= COUNTED_SUBTREE) ids.push(shape.id);
    for (const child of lang.children(node)) visit(child);
  };
  visit(root);
  return Int32Array.from(ids).sort();
}

/**
 * Turns character offsets into 1-based line numbers.
 * @param {string} text
 * @returns {(pos: number) => number}
 */
function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (pos) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= pos) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * Parses one file and fingerprints every function in it, plus every row of items that can be lined up.
 * @param {Language} lang
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @param {Map<string, number>} intern shared subtree ids
 * @returns {{units: object[], sequences: object[]}}
 */
function fingerprint(lang, file, text, intern) {
  const root = lang.parse(file, text);
  const shapes = shapesOf(lang, root, intern);
  const lineOf = lineIndex(text);
  const units = [];
  const sequences = [];
  const seen = new Map();
  const visit = (node, owner) => {
    const run = lang.runOf(node);
    if (run && run.length > 1) {
      const items = run.filter((item) => shapes.has(item)).map((item) => {
        const start = lang.start(item);
        const end = lang.end(item);
        const { steps, names } = stepsOf(lang, item, true);
        const { id, size } = shapes.get(item);
        return { id, kind: lang.kind(item), nodes: size, bag: size >= MIN_BAG_NODES ? bagOf(lang, item, shapes) : null, start: lineOf(start), end: lineOf(end), lines: lang.lines(item, text), steps, names };
      });
      if (items.length > 1) sequences.push({ file, owner, items });
    }
    let inner = owner;
    if (lang.isFunction(node)) {
      const start = lang.start(node);
      const end = lang.end(node);
      const name = lang.qualifiedName(node);
      inner = name;
      const count = (seen.get(name) || 0) + 1;
      seen.set(name, count);
      const shape = structure(lang, node, shapes, intern);
      const { steps, names } = stepsOf(lang, node);
      units.push({
        id: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
        file,
        name,
        startLine: lineOf(start),
        endLine: lineOf(end),
        lines: lang.lines(node, text),
        nodes: shape.nodes,
        subtrees: shape.subtrees,
        indexed: shape.indexed,
        flow: flowFeatures(lang.flowEvents(node)),
        steps,
        stepNames: names,
        runs: stepRuns(steps),
      });
    }
    for (const child of lang.all(node)) visit(child, inner);
  };
  visit(root, '(top level)');
  return { units, sequences };
}

module.exports = { fingerprint };
