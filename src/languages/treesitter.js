const path = require('path');
const { TRANSACTION_CALL } = require('../core');

const MIN_NODE = 18;
const EQUALITY = new Map([['==', true], ['is', true], ['!=', false], ['is not', false]]);
const LITERAL_TRUTH = new Map([['true', true], ['True', true], ['false', false], ['False', false], ['null', false], ['None', false]]);
const VALUE_PATH = '[A-Za-z_]\\w*(\\??\\.[A-Za-z_]\\w*|\\??\\[[^\\]]*\\])*';
const PRESENCE = new RegExp(`^((!|not\\s)\\s*)*${VALUE_PATH}$`);
const VALUE = new RegExp(`^${VALUE_PATH}$`);
const NULL_LITERALS = new Set(['null', 'undefined', 'None', 'nil']);
const THIS_NODES = new Set(['this_expression', 'this']);
const NULL_SAFE_EQUAL = /^([A-Za-z_]\w*)\?\.[\w?.]*\s*===?\s*[^=\s]/;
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
    flowOnly: spec.flowOnly,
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
    flowEvents: (fn, options = {}) => spec.flowEvents(fn, unwrap, options),
    flowFacts: (fn) => spec.flowFacts(fn, unwrap),
    describeCall: (call) => spec.describeCall(call, unwrap),
    callFact: (node) => spec.callFact(node, unwrap),
    callable: spec.callable,
    typeOf: (node) => spec.typeOf(node, unwrap),
    declarations: (root) => spec.declarations(root, unwrap),
    bindings: (root, file) => spec.bindings(root, file, unwrap),
    moduleOf: spec.moduleOf || (() => null),
    imports: (root, file) => (spec.imports ? spec.imports(root, file) : null),
    resolveModule: spec.resolveModule || (() => null),
    scope: spec.scope,
    literalShape: (node) => spec.literalShape(node, unwrap),
    stringParts: (node) => spec.stringParts(node, unwrap),
    vocab: spec.vocab,
    codeLines: spec.codeLines,
    lines: (node) => node.doc.rows[node.endRow + 1] - node.doc.rows[node.startRow],
  };
}

/**
 * Collects the events of the data-flow fingerprint for one function, given a language's rules for definitions and uses.
 * @param {Node} fn
 * @param {(node: Node, record: Function, options: import('../core').FlowEventOptions) => Set<Node>|void} define
 *   records definitions and returns the identifiers it used up; record takes (name, pos, kind, what, details) where
 *   details, when given, returns the span, node and type and is only called when options.details is set
 * @param {(node: Node) => boolean} isRead whether an identifier not used up by define is a read of a variable
 * @param {(node: Node) => string} useKind how a read is used
 * @param {Set<string>} identifiers identifier node types
 * @param {(node: Node) => {field?: string, call?: object}} describeUse the field and call a read belongs to
 * @param {import('../core').FlowEventOptions} options
 * @returns {Map<string, import('../core').FlowEvent[]>}
 */
function collectFlow(fn, define, isRead, useKind, identifiers, describeUse, options) {
  const events = new Map();
  const taken = new Set();
  const record = (name, pos, kind, what, details) => {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push(options.details && details ? { pos, kind, what, ...details() } : { pos, kind, what });
  };
  const visit = (node) => {
    if (node.dryCheckIgnored && node.dryCheckIgnored.duplication && !options.includeIgnored) return;
    for (const used of define(node, record, options) || []) taken.add(used);
    if (identifiers.has(node.type) && !taken.has(node) && isRead(node)) record(node.text, node.start, 'use', useKind(node), options.details && (() => ({ node, ...describeUse(node) })));
    for (const child of node.nodes) visit(child);
  };
  for (const child of fn.nodes) visit(child);
  return events;
}

/**
 * The details of a definition: the span of its value, the declaring node, the annotated type, and whether the value
 * is this, the object the function runs on.
 * @param {Node} node the declaring node
 * @param {Node|null} value the value expression, if any
 * @param {Node|null} type the type annotation, if any
 * @returns {{node: Node, span?: [number, number], type?: string, self?: boolean}}
 */
function defDetails(node, value, type) {
  const details = { node };
  if (value) details.span = [value.start, value.end];
  if (type) details.type = type.text;
  if (value && THIS_NODES.has(value.type)) details.self = true;
  return details;
}

/**
 * A string literal's text without its prefix letters and quotes.
 * @param {string} text
 * @returns {string}
 */
function unquote(text) {
  return text.replace(/^[A-Za-z@$]*(#*)("""|'''|"|')/, '').replace(/("""|'''|"|')#*$/, '');
}

/**
 * The segments of a callee written as plain names joined by '.', '?.', '!.' or '::', like ["tx", "insert"] or
 * ["serde_json", "from_str"], or just the called name when the callee is anything else. Receiver segments are kept
 * in every language. Generic arguments are dropped.
 * @param {string} text the callee text
 * @param {string} name the called name
 * @returns {string[]}
 */
function pathOf(text, name) {
  let plain = text.replace(/\s+/g, '').replace(/[?!]+\./g, '.');
  while (/(::)?<[^<>]*>/.test(plain)) plain = plain.replace(/(::)?<[^<>]*>/g, '');
  const parts = plain.split(/::|\./);
  return parts.every((part) => /^[A-Za-z_$][\w$]*$/.test(part)) ? parts : [name];
}

/**
 * The text when it is plain names joined by '.' or '::', like "views.list" or "handlers::orders::list_orders", or
 * null for anything else.
 * @param {string} text
 * @returns {string|null}
 */
function plainPath(text) {
  const plain = text.replace(/\s+/g, '');
  return /^[A-Za-z_$][\w$]*((\.|::)[A-Za-z_$][\w$]*)*$/.test(plain) ? plain : null;
}

/**
 * String parts with neighbouring text joined and empty text dropped, keeping one empty text part when nothing else
 * is left.
 * @param {import('../core').StringPart[]} parts
 * @returns {import('../core').StringPart[]}
 */
function mergeParts(parts) {
  const merged = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if ('text' in part && last && 'text' in last) last.text += part.text;
    else if (!('text' in part) || part.text) merged.push({ ...part });
  }
  return merged.length ? merged : [{ text: '' }];
}

/**
 * The parts of a string joined from two sides with +, or null when neither side is a string.
 * @param {import('../core').StringPart[]|null} left
 * @param {import('../core').StringPart[]|null} right
 * @param {[import('../core').StringPart, import('../core').StringPart]} holes what stands for each side that is not
 *   a string
 * @returns {import('../core').StringPart[]|null}
 */
function joinParts(left, right, holes) {
  if (!left && !right) return null;
  return mergeParts([...(left || [holes[0]]), ...(right || [holes[1]])]);
}

/**
 * The part a value that is not text stands for inside a string: a variable name, or the expression as written.
 * @param {Node|null} node
 * @returns {import('../core').StringPart}
 */
function holeOf(node) {
  if (node && node.type === 'identifier') return { name: node.text };
  return { expr: node ? node.text : '' };
}

/**
 * What one argument of a call is: where its value is written, how it is made, the plain name or path it is, its
 * evident type, the fields of a literal object it builds and the parts of a string. A literal, like null, None, true
 * or False, is no name, so it never reads as a variable or a handler.
 * @param {object|null} node the argument's value, or null when it cannot be read as one expression
 * @param {number} index
 * @param {string|undefined} keyword
 * @param {object} reader the language's rules
 * @param {(node: object) => number} reader.start
 * @param {(node: object) => number} reader.end
 * @param {(node: object) => string} reader.text
 * @param {(node: object) => string} reader.valueKind
 * @param {(node: object) => string|null} reader.typeOf
 * @param {(node: object) => import('../core').LiteralShape|null} reader.literalShape
 * @param {(node: object) => import('../core').StringPart[]|null} reader.stringParts
 * @param {(node: object) => {spec: string, member: string|null}|null} [reader.loadedModule] the module a value loads
 *   in place, for a language that has such values
 * @returns {import('../core').ArgumentFact}
 */
function argumentFact(node, index, keyword, reader) {
  const fact = { index, kind: node ? reader.valueKind(node) : 'value' };
  if (keyword) fact.keyword = keyword;
  if (!node) return fact;
  fact.span = [reader.start(node), reader.end(node)];
  const ref = fact.kind === 'literal' ? null : plainPath(reader.text(node));
  const type = reader.typeOf(node);
  const shape = reader.literalShape(node);
  const parts = reader.stringParts(node);
  const loaded = reader.loadedModule ? reader.loadedModule(node) : null;
  if (ref) fact.ref = ref;
  if (type) fact.type = type;
  if (shape) fact.shape = shape;
  if (parts) fact.parts = parts;
  if (loaded) fact.module = loaded;
  return fact;
}

/**
 * The fact for one call: what it is, what its arguments are, and where its result goes.
 * @param {object} call the call node
 * @param {{node: object|null, index: number, keyword?: string}[]} args
 * @param {object} top the call with the await, try and parentheses around it, whose value is the call's result
 * @param {object} reader the language's rules: those of argumentFact, plus describeCall, useKind, describeUse, start
 *   and end
 * @returns {import('../core').CallFact}
 */
function callFact(call, args, top, reader) {
  const fact = {
    call: reader.describeCall(call),
    top: [reader.start(top), reader.end(top)],
    args: args.map((arg) => argumentFact(arg.node, arg.index, arg.keyword, reader)),
    use: reader.useKind(top),
  };
  const { field, call: into } = reader.describeUse(top);
  if (field) fact.field = field;
  if (into) fact.into = { pos: into.pos, end: into.end, argIndex: into.argIndex };
  return fact;
}

/**
 * The call node with the nodes around it that only wait for, unwrap or bracket its result.
 * @param {Node} call
 * @param {object} wrappers the language's wrapper node types
 * @param {Set<string>} passes node types the result passes through, like await_expression
 * @returns {Node}
 */
function resultNode(call, wrappers, passes) {
  let top = call;
  for (;;) {
    const { parent, child } = holder(top, wrappers);
    if (!parent || !passes.has(parent.type)) return child;
    top = parent;
  }
}

/**
 * The type arguments written in a type argument list node, as text.
 * @param {Node|null} list
 * @returns {string[]}
 */
function typeArgumentTexts(list) {
  return list ? list.namedNodes.filter((child) => !/comment$/.test(child.type)).map((child) => child.text) : [];
}

/**
 * The literal arguments of a call.
 * @param {{node: Node, index: number, keyword?: string}[]} args
 * @param {{string: Set<string>, bool: Set<string>, null: Set<string>, number: Set<string>}} kinds literal node types
 * @returns {import('../core').CallDescriptor['literals']}
 */
function literalArgs(args, kinds) {
  const found = [];
  for (const { node, index, keyword } of args) {
    const kind = node && Object.keys(kinds).find((name) => kinds[name].has(node.type));
    if (!kind) continue;
    const literal = { index, kind, value: kind === 'string' ? unquote(node.text) : node.text };
    if (keyword) literal.keyword = keyword;
    found.push(literal);
  }
  return found;
}

/**
 * A call descriptor for a value found in an argument position, with that position.
 * @param {(call: Node) => object} describeCall
 * @param {{call: Node, index: number, keyword?: string}|null} found
 * @returns {object|null}
 */
function argumentCall(describeCall, found) {
  if (!found) return null;
  const call = { ...describeCall(found.call), argIndex: found.index };
  if (found.keyword) call.keyword = found.keyword;
  return call;
}

/**
 * How a branch leaves: the exit of its last statement, looking into blocks and expression statements.
 * @param {Node|null} branch
 * @param {(node: Node) => string|null} exitOf the exit a single node is, like 'throw' or 'return'
 * @returns {string|null}
 */
function branchExit(branch, exitOf) {
  let last = branch;
  while (last && !exitOf(last)) {
    if (!['block', 'expression_statement'].includes(last.type)) return null;
    const inner = last.namedNodes.filter((child) => !/comment$/.test(child.type));
    last = inner[inner.length - 1];
  }
  return last ? exitOf(last) : null;
}

/**
 * Which branch of a returned choice, like `user is null ? NotFound() : Ok(user)`, is the way out: the one branch that
 * reads none of the names its test reads, while the other carries the tested value on.
 * @param {Node} test
 * @param {Node} consequence the branch taken when the test holds
 * @param {Node} alternative
 * @param {Set<string>} identifiers the language's identifier node types
 * @returns {boolean|null} true when the way out is the branch taken when the test holds, false when it is the other,
 *   null when both branches or neither read the tested names
 */
function choiceExit(test, consequence, alternative, identifiers) {
  const read = (node) => {
    const found = new Set();
    const visit = (current) => {
      if (identifiers.has(current.type)) found.add(current.text);
      current.nodes.forEach(visit);
    };
    visit(node);
    return found;
  };
  const tested = read(test);
  const [first, second] = [consequence, alternative].map((branch) => [...read(branch)].some((name) => tested.has(name)));
  return first === second ? null : !first;
}

/**
 * What an error handler does: 'empty' when it has no statements, 'rethrow' or 'return' when it ends by leaving that
 * way, and 'other' otherwise.
 * @param {Node} handler
 * @param {(node: Node) => string|null} exitOf
 * @returns {string}
 */
function catchKind(handler, exitOf) {
  const empty = (node) => ['pass_statement', 'unit_expression'].includes(node.type) || /comment$/.test(node.type);
  if (empty(handler) || (handler.type === 'block' && handler.namedNodes.every(empty))) return 'empty';
  const exit = branchExit(handler, exitOf);
  if (exit === 'throw') return 'rethrow';
  return exit === 'return' ? 'return' : 'other';
}

/**
 * The fact for one guarded piece of code and all of its handlers, in the order they are written.
 * @param {Node} node the try statement, or what stands for one
 * @param {Node} body the guarded code
 * @param {{type: string|null, kind: string}[]} handlers
 * @returns {{start: number, end: number, handles: boolean, catchKind: string, handlers: object[], node: Node}}
 */
function tryFact(node, body, handlers) {
  const kinds = new Set(handlers.map((handler) => handler.kind));
  let kind = 'mixed';
  if (!kinds.size) kind = 'none';
  else if (kinds.size === 1) [kind] = kinds;
  return { start: body.start, end: body.end, handles: handlers.length > 0, catchKind: kind, handlers, node };
}

/**
 * The parameter-like name a condition tests and whether the condition holds when that name is truthy: a name alone,
 * a negated test, or a name compared with a true, false or null literal by ==, !=, is or is not.
 * @param {Node|null} test
 * @param {(node: Node) => Node} unwrap
 * @returns {{name: string, truthy: boolean}|null}
 */
function paramTest(test, unwrap) {
  const node = test && unwrap(test);
  if (!node) return null;
  if (node.type === 'identifier') return { name: node.text, truthy: true };
  const operator = node.nodes.filter((child) => !child.named).map((child) => child.type).join(' ');
  const operands = node.namedNodes.filter((child) => !/comment$/.test(child.type));
  if (['not_operator', 'prefix_unary_expression', 'unary_expression'].includes(node.type) && ['not', '!'].includes(operator) && operands.length === 1) {
    const inner = paramTest(operands[0], unwrap);
    return inner && { name: inner.name, truthy: !inner.truthy };
  }
  if (!['comparison_operator', 'binary_expression'].includes(node.type) || !EQUALITY.has(operator) || operands.length !== 2) return null;
  const sides = operands.map(unwrap);
  const name = sides.find((side) => side.type === 'identifier');
  const literal = sides.find((side) => side.type !== 'identifier');
  if (!name || !literal || !LITERAL_TRUTH.has(literal.text)) return null;
  return { name: name.text, truthy: LITERAL_TRUTH.get(literal.text) === EQUALITY.get(operator) };
}

/**
 * The parts of a condition written between its top-level logical operators, like `!name` and `!email` in
 * `!name || !email`; the whole condition when it has none. Operators inside brackets and strings do not count.
 * @param {string} text
 * @param {string[]} joins the language's logical operators, like || and &&, or or and and
 * @returns {string[]}
 */
function splitJoins(text, joins) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if ('"\'`'.includes(ch)) quote = ch;
    else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (depth === 0) {
      const join = joins.find((word) => text.startsWith(word, i) && !(/\w/.test(word) && (/\w/.test(text[i - 1] || '') || /\w/.test(text[i + word.length] || ''))));
      if (join) {
        parts.push(text.slice(from, i));
        from = i + join.length;
        i = from - 1;
      }
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/**
 * Whether a text is one bracketed group, like (a || b), and not two, like (a) || (b).
 * @param {string} text
 * @returns {boolean}
 */
function enclosed(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < text.length - 1; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') depth -= 1;
    if (depth === 0) return false;
  }
  return true;
}

/**
 * The single tests a condition is made of, joined by the language's logical operators, with brackets and the
 * negation of a bracketed group taken off, like `!name` and `!email` for `!(!name || !email)`.
 * @param {string} written
 * @param {string[]} joins
 * @returns {string[]}
 */
function singleTests(written, joins) {
  const text = written.trim();
  const parts = splitJoins(text, joins);
  if (parts.length > 1) return parts.flatMap((part) => singleTests(part, joins));
  const negated = /^(!(?!=)|not\b)\s*/.exec(text);
  const rest = negated ? text.slice(negated[0].length) : text;
  return enclosed(rest) ? singleTests(rest.slice(1, -1), joins) : [text];
}

/**
 * The parts of a condition that are each one value read whole, like body.email in a match on it, or body.name and
 * body.email in a let-else on the tuple (body.name, body.email): the whole condition, or each element of a bracketed
 * tuple, when it is a name followed only by field reads and index reads. Each part runs from where it is written,
 * leading blanks included, so the first read in it is the value's root.
 * @param {string} written the condition as written
 * @param {number} start where the condition starts
 * @returns {[number, number][]}
 */
function valueRanges(written, start) {
  const outer = written.trim();
  const text = enclosed(outer) ? outer.slice(1, -1) : outer;
  let at = start + written.indexOf(outer) + (text === outer ? 0 : 1);
  const ranges = [];
  for (const part of splitJoins(text, [','])) {
    if (VALUE.test(part.trim())) ranges.push([at, at + part.length]);
    at += part.length + 1;
  }
  return ranges;
}

/**
 * What a condition tests, from each single test it is made of: 'null' when every one is a presence check, that is one
 * name, field read or index read alone or negated, like !email, !user.email, !rows[0] or not payload.email, or the
 * language's null test, like x is None, x == null or string.IsNullOrEmpty(x); 'type' when every one is a presence
 * check or the language's type test, like isinstance(x, T) or x is Order, and one is a type test; 'value' otherwise.
 * So `!name || !email` and `name == null || email == null` are both null tests.
 * @param {string} written the condition as written
 * @param {{type: RegExp, null: RegExp, joins: string[]}} patterns
 * @returns {'null'|'type'|'value'}
 */
function testKind(written, patterns) {
  const kinds = new Set(singleTests(written, patterns.joins).map((text) => {
    if (patterns.type.test(text)) return 'type';
    return PRESENCE.test(text) || patterns.null.test(text) ? 'null' : 'value';
  }));
  if (kinds.has('value')) return 'value';
  return kinds.has('type') ? 'type' : 'null';
}

/**
 * The names and field paths a condition checks for presence or null in one of its single tests, like user in
 * `user and user.verify_password(p)` or in `user is None or not user.active`, or instance.incident in
 * `if instance.incident:`, so the condition guards them against a missing value even when its other tests check more.
 * @param {string} written the condition as written
 * @param {{null: RegExp, joins: string[]}} patterns
 * @returns {string[]}
 */
function nullNames(written, patterns) {
  const names = singleTests(written, patterns.joins).map((text) => {
    const plain = text.trim().replace(/^((!(?!=)|not\b)\s*)+/, '');
    if (/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(plain)) return plain;
    const safe = NULL_SAFE_EQUAL.exec(plain);
    if (safe && plain === text.trim() && !patterns.null.test(plain)) return safe[1];
    if (!patterns.null.test(plain)) return null;
    const left = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*(?:\bis\b|[!=]==?)/.exec(plain);
    const right = /[!=]==?\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.exec(plain);
    if (left && !NULL_LITERALS.has(left[1])) return left[1];
    return right && !NULL_LITERALS.has(right[1]) ? right[1] : null;
  });
  return [...new Set(names.filter(Boolean))];
}

/**
 * The facts of one function, walked with a language's rules. Returns are only those of the function itself, not of
 * functions inside it; guards, handlers, scopes and sites inside nested functions count, like their events do.
 * @param {Node} fn
 * @param {object} rules
 * @param {Set<string>} rules.identifiers
 * @param {(node: Node) => boolean} rules.isRead
 * @param {(node: Node) => boolean} rules.callable
 * @param {(fn: Node) => {params: object[], receiver: object|null}} rules.params the parameters callers pass, and the
 *   receiver kept apart from them
 * @param {(fn: Node) => string[]} rules.attachments
 * @param {(fn: Node) => object|null} rules.registration
 * @param {(node: Node) => {test: Node, exits: string|null, runsWhen: boolean|null, kind?: string, binds?: boolean}|null}
 *   rules.guardOf the condition, how the guarded branch leaves, whether that branch runs when the test holds (true, as
 *   in an if), when it fails (false, as in an assert or `?? throw`), or neither (null, as in a match on a value), what
 *   the condition tests when the guard's form alone says it, like 'null' for `?? throw`, and whether the code goes on
 *   with the tested value itself, as after a match, a let-else, an if let or `?? throw`
 * @param {(node: Node) => {name: string, truthy: boolean}|null} rules.subject the name a condition tests alone
 * @param {{type: RegExp, null: RegExp, joins: string[]}} rules.tests the language's type and null tests and logical
 *   operators, for testKind
 * @param {(node: Node) => import('../core').FlowSite|null} rules.siteOf the site a node is, if any
 * @param {(node: Node) => object|null} rules.tryOf
 * @param {(node: Node) => object|null} rules.scopeOf
 * @param {(node: Node) => Node|null} rules.returnOf the returned value or statement
 * @param {(node: Node) => string} rules.valueKind what kind of value an expression makes, like object for a literal
 *   object, so a returned value carries it; a returned this, the object the function runs on, is self
 * @param {(node: Node) => import('../core').CallFact|null} rules.callOf the fact of a call node
 * @returns {import('../core').FlowFacts}
 */
function collectFacts(fn, rules) {
  const { params, receiver } = rules.params(fn);
  const facts = { guards: [], tries: [], scopes: [], returns: [], calls: [], sites: [], params, receiver, attachments: rules.attachments(fn), registration: rules.registration(fn) };
  const names = (node) => {
    const found = new Set();
    const visit = (current) => {
      if (rules.identifiers.has(current.type) && rules.isRead(current)) found.add(current.text);
      current.nodes.forEach(visit);
    };
    visit(node);
    return [...found];
  };
  const visit = (node, own) => {
    const guard = rules.guardOf(node);
    if (guard) {
      const subject = rules.subject(guard.test);
      const index = subject ? params.findIndex((param) => param.name === subject.name) : -1;
      const truthy = index === -1 || guard.runsWhen === null ? null : subject.truthy === guard.runsWhen;
      const kind = guard.kind || testKind(guard.test.text, rules.tests);
      facts.guards.push({ pos: node.start, end: node.end, test: [guard.test.start, guard.test.end], kind, nulls: nullNames(guard.test.text, rules.tests), tests: names(guard.test), values: valueRanges(guard.test.text, guard.test.start), binds: Boolean(guard.binds), exits: guard.exits, conditionalOnParam: index === -1 ? null : index, paramTruthy: truthy, node });
    }
    const handled = rules.tryOf(node);
    if (handled) facts.tries.push(handled);
    const scope = rules.scopeOf(node);
    if (scope) facts.scopes.push(scope);
    const site = rules.siteOf(node);
    if (site) facts.sites.push(site);
    const returned = own ? rules.returnOf(node) : null;
    if (returned) facts.returns.push({ pos: returned.start, end: returned.end, what: THIS_NODES.has(returned.type) ? 'self' : rules.valueKind(returned), node: returned });
    const call = rules.callOf(node);
    if (call) facts.calls.push(call);
    const body = call && !scope && TRANSACTION_CALL.test(call.call.name) ? callbackOf(node, call, rules) : null;
    if (body) facts.scopes.push({ start: body.start, end: body.end, kind: 'transaction', call: call.call });
    for (const child of node.nodes) visit(child, own && !rules.callable(child));
  };
  for (const child of fn.nodes) visit(child, true);
  return facts;
}

/**
 * The function a call is handed to run, like the closure of `conn.transaction(|c| ...)`: one written in place, or one
 * declared around the call by the plain name it is handed, as a function or as a variable bound to one.
 * @param {Node} node the call node
 * @param {import('../core').CallFact} call
 * @param {{callable: (node: Node) => boolean, identifiers: Set<string>}} rules
 * @returns {{start: number, end: number}|null}
 */
function callbackOf(node, call, rules) {
  const written = call.args.find((arg) => arg.kind === 'function' && arg.span);
  if (written) return { start: written.span[0], end: written.span[1] };
  for (const arg of call.args.filter((item) => item.ref && /^\w+$/.test(item.ref))) {
    const found = declaredFunction(node, arg.ref, rules);
    if (found) return { start: found.start, end: found.end };
  }
  return null;
}

/**
 * The nearest function declared by a name in a block around a node: a function whose name is that name, or a function
 * a variable of that name is bound to, like `let run = |c| ...` or `run = lambda c: ...`.
 * @param {Node} at
 * @param {string} name
 * @param {{callable: (node: Node) => boolean, identifiers: Set<string>}} rules
 * @returns {Node|null}
 */
function declaredFunction(at, name, rules) {
  const bound = (node, depth) => {
    if (depth > 3 || rules.callable(node)) return null;
    const named = node.namedNodes.some((child) => rules.identifiers.has(child.type) && child.text === name);
    const value = named ? node.namedNodes.map((child) => (rules.callable(child) ? child : child.namedNodes.length === 1 && rules.callable(child.namedNodes[0]) ? child.namedNodes[0] : null)).find(Boolean) : null;
    return value || node.namedNodes.map((child) => bound(child, depth + 1)).find(Boolean) || null;
  };
  for (let holder = at.parent; holder; holder = holder.parent) {
    for (const child of holder.namedNodes) {
      const own = child.get('name');
      if (rules.callable(child) && own && own.text === name) return child;
      const value = child !== at && !rules.callable(child) ? bound(child, 1) : null;
      if (value) return value;
    }
  }
  return null;
}

/**
 * The end of the block a declaration statement sits in, so a scope opened by it runs to there.
 * @param {Node} node
 * @returns {number}
 */
function blockEnd(node) {
  let current = node.parent;
  while (current && current.type !== 'block') current = current.parent;
  return current ? current.end : node.end;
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

module.exports = {
  load, adapter, collectFlow, collectFacts, defDetails, pathOf, literalArgs, argumentCall, branchExit, choiceExit, catchKind, tryFact, paramTest, testKind, nullNames, valueRanges, blockEnd, countCode, holder,
  mergeParts, joinParts, holeOf, callFact, resultNode, typeArgumentTexts, unquote,
};
