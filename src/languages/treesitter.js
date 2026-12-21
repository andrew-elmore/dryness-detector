const path = require('path');

const MIN_NODE = 18;
let runtime = null;

/**
 * One syntax-tree node copied out of tree-sitter into plain JavaScript, so it can be walked quickly and used as a map key.
 */
class Node {
  /**
   * @param {object} doc the parsed file: {text}
   * @param {Node|null} parent
   * @param {object} cursor a tree-sitter cursor sitting on this node
   */
  constructor(doc, parent, cursor) {
    this.doc = doc;
    this.parent = parent;
    this.type = cursor.nodeType;
    this.named = cursor.nodeIsNamed;
    this.field = cursor.currentFieldName;
    this.start = cursor.startIndex;
    this.end = cursor.endIndex;
    this.startRow = cursor.startPosition.row;
    this.endRow = cursor.endPosition.row;
    this.nodes = [];
  }

  /** @returns {string} */
  get text() {
    return this.doc.text.slice(this.start, this.end);
  }

  /** @returns {Node[]} named children only */
  get namedNodes() {
    return this.nodes.filter((child) => child.named);
  }

  /**
   * @param {string} field
   * @returns {Node|null}
   */
  get(field) {
    return this.nodes.find((child) => child.field === field) || null;
  }
}

/**
 * Loads the tree-sitter runtime and the grammars a set of languages need. Only needed for C# and Python.
 * @param {object[]} languages tree-sitter languages that have files to read
 * @returns {Promise<void>}
 */
async function load(languages) {
  const needed = languages.filter((lang) => lang.grammar && !lang.parser);
  if (!needed.length) return;
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) {
    throw new Error(`${needed.map((lang) => lang.name).join(' and ')} files need Node ${MIN_NODE} or newer to read; this is Node ${process.versions.node}`);
  }
  if (!runtime) {
    runtime = require('web-tree-sitter');
    await runtime.Parser.init();
  }
  for (const lang of needed) {
    const grammar = await runtime.Language.load(path.join(__dirname, '..', '..', 'grammars', lang.grammar));
    const parser = new runtime.Parser();
    parser.setLanguage(grammar);
    lang.parser = parser;
  }
}

/**
 * Marks the rows that hold code: a row counts when some token that is not part of a string or comment starts
 * on it. Rows inside a multi-line string, like an embedded SQL query or a docstring, don't count.
 * @param {Node} root
 * @param {Set<string>} strings string node types
 * @returns {Int32Array} running count of code rows, so a range can be counted with one subtraction
 */
function codeRows(root, strings) {
  const rows = new Uint8Array(root.endRow + 2);
  const visit = (node) => {
    if (strings.has(node.type) || node.type === 'comment' || node.type.startsWith('preproc')) {
      node.nodes.filter((child) => child.type === 'interpolation').forEach(visit);
      return;
    }
    if (!node.nodes.length) rows[node.startRow] = 1;
    node.nodes.forEach(visit);
  };
  visit(root);
  const running = new Int32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i += 1) running[i + 1] = running[i] + rows[i];
  return running;
}

/**
 * Parses a file with a loaded grammar and copies the tree out into plain nodes.
 * @param {object} lang
 * @param {string} text
 * @returns {Node}
 */
function parse(lang, text) {
  if (!lang.parser) throw new Error(`${lang.name} grammar is not loaded`);
  const tree = lang.parser.parse(text);
  const doc = { text };
  const cursor = tree.walk();
  const build = (parent) => {
    const node = new Node(doc, parent, cursor);
    if (cursor.gotoFirstChild()) {
      do node.nodes.push(build(node));
      while (cursor.gotoNextSibling());
      cursor.gotoParent();
    }
    return node;
  };
  const root = build(null);
  cursor.delete();
  tree.delete();
  doc.rows = codeRows(root, lang.strings);
  return root;
}

/**
 * Builds the label of a node from its type and the operator and keyword tokens it holds.
 * @param {Node} node
 * @returns {string}
 */
function tokens(node) {
  const words = node.nodes.filter((child) => !child.named).map((child) => child.type);
  return words.length ? `${node.type}|${words.join(' ')}` : node.type;
}

/**
 * The tree-sitter half of a language adapter: everything that works the same for every grammar.
 * @param {object} spec the language's own rules
 * @returns {import('../core').Language}
 */
function adapter(spec) {
  const unwrap = (node) => {
    let current = node;
    while (current && Object.prototype.hasOwnProperty.call(spec.wrappers, current.type)) {
      const inner = current.get(spec.wrappers[current.type]) || current.namedNodes[0];
      if (!inner) break;
      current = inner;
    }
    return current;
  };
  const children = (node) => {
    if (spec.strings.has(node.type)) return node.namedNodes.filter((child) => spec.interpolations.has(child.type)).map((child) => child.namedNodes).flat().map(unwrap);
    return node.namedNodes.filter((child) => !spec.isNoise(child)).map(unwrap).filter((child) => child && !spec.isNoise(child));
  };
  const label = (node) => {
    if (spec.identifiers.has(node.type)) return spec.known.has(node.text) ? `I:${node.text}` : 'I';
    if (spec.strings.has(node.type)) return 'S';
    if (spec.numbers.has(node.type)) return 'N';
    return tokens(node);
  };
  return {
    name: spec.name,
    pattern: spec.pattern,
    skipped: spec.skipped,
    tests: spec.tests,
    grammar: spec.grammar,
    strings: spec.strings,
    parser: null,
    parse(file, text) {
      return parse(this, text);
    },
    all: (node) => node.nodes,
    tree: (node) => node.nodes,
    comments: (root) => {
      const found = [];
      const visit = (node) => {
        if (/comment$/.test(node.type)) found.push({ start: node.start, end: node.end });
        else node.nodes.forEach(visit);
      };
      visit(root);
      return found;
    },
    attachments: spec.attachments || new Set(),
    containers: spec.containers || new Set(),
    codeLineFlags: (root) => {
      const { rows } = root.doc;
      const flags = new Uint8Array(rows.length);
      for (let line = 1; line < rows.length; line += 1) flags[line] = rows[line] - rows[line - 1];
      return flags;
    },
    children,
    label,
    stepOf: (node) => (node.named ? spec.stepOf(node, unwrap) : null),
    stepName: (node, step) => spec.stepName(node, step, unwrap),
    runOf: (node) => {
      const run = spec.runOf(node);
      return run ? run.filter((item) => item.named && !spec.isNoise(item) && !spec.skippedInRow(item)) : null;
    },
    isFunction: spec.isFunction,
    qualifiedName: spec.qualifiedName,
    kind: (node) => node.type,
    start: (node) => node.start,
    end: (node) => node.end,
    flowEvents: (fn) => spec.flowEvents(fn, unwrap),
    codeLines: spec.codeLines,
    lines: (node) => node.doc.rows[node.endRow + 1] - node.doc.rows[node.startRow],
  };
}

/**
 * Collects the events of the data-flow fingerprint for one function, given a language's rules for definitions and uses.
 * @param {Node} fn
 * @param {(node: Node, record: Function) => Set<Node>|void} define records definitions and returns the identifiers it used up
 * @param {(node: Node) => boolean} isRead whether an identifier not used up by define is a read of a variable
 * @param {(node: Node) => string} useKind how a read is used
 * @param {Set<string>} identifiers identifier node types
 * @returns {Map<string, {pos: number, kind: string, what: string}[]>}
 */
function collectFlow(fn, define, isRead, useKind, identifiers) {
  const events = new Map();
  const taken = new Set();
  const record = (name, pos, kind, what) => {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push({ pos, kind, what });
  };
  const visit = (node) => {
    if (node.dryCheckIgnored) return;
    for (const used of define(node, record) || []) taken.add(used);
    if (identifiers.has(node.type) && !taken.has(node) && isRead(node)) record(node.text, node.start, 'use', useKind(node));
    for (const child of node.nodes) visit(child);
  };
  for (const child of fn.nodes) visit(child);
  return events;
}

/**
 * Counts lines that hold code, given the prefixes that start a comment line.
 * @param {string} text
 * @param {string[]} prefixes
 * @returns {number}
 */
function countCode(text, prefixes) {
  return text.split('\n').filter((line) => {
    const trimmed = line.trim();
    return trimmed && !prefixes.some((prefix) => trimmed.startsWith(prefix));
  }).length;
}

/**
 * The closest ancestor, skipping wrappers like parentheses and casts, and the child it was reached through.
 * @param {Node} node
 * @param {object} wrappers
 * @returns {{parent: Node|null, child: Node}}
 */
function holder(node, wrappers) {
  let child = node;
  let parent = node.parent;
  while (parent && Object.prototype.hasOwnProperty.call(wrappers, parent.type)) {
    child = parent;
    parent = parent.parent;
  }
  return { parent, child };
}

module.exports = { load, adapter, collectFlow, countCode, holder };
