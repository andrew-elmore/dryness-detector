const INDEXED_SUBTREE = 6;
const COUNTED_SUBTREE = 3;
const MIN_BAG_NODES = 8;
const CONTROL_STEPS = new Set(['if', 'loop', 'switch', 'try']);
const IGNORE_FILE = /^(\/\/[/!]*|\/\*[*!]*|#+)\s*dry-check-ignore-file(?![-\w])/;
const IGNORE = /^(\/\/[/!]*|\/\*[*!]*|#+)\s*dry-check-ignore(?![-\w])/;
const TRANSACTION_CALL = /^(\$?transaction|atomic|begin|begin_?nested|(begin|start)_?transaction\w*)$/i;

/**
 * A language adapter: everything the fingerprints need to know about one language's syntax tree. Nodes have a
 * parent property.
 * @typedef {object} Language
 * @property {(file: string, text: string) => object} parse returns the root node
 * @property {(node: object) => object[]} all every child the check reads, for walking the tree
 * @property {(node: object) => object[]} tree every child, including ones the check walks past
 * @property {(root: object, text: string) => {start: number, end: number}[]} comments every comment in a file
 * @property {Set<string|number>} attachments kinds of node that sit before a declaration and belong to it, like decorators and attributes
 * @property {Set<string|number>} containers kinds of body that start where their first statement starts, like Python blocks
 * @property {(root: object, text: string) => Uint8Array} codeLineFlags 1 for each line (1-based) that holds code, counted like lines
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
 * @property {(fn: object, options?: FlowEventOptions) => Map<string, FlowEvent[]>} flowEvents per local variable, its
 *   definitions and uses
 * @property {(fn: object) => FlowFacts} flowFacts the guards, error handlers, scopes, returns, parameters and
 *   attachments of a function, for following data through it
 * @property {(call: object) => CallDescriptor} describeCall what a call or constructor call is: its name, receiver,
 *   path, literal arguments and whether it is awaited
 * @property {(node: object) => boolean} callable whether a node is a function with a body, including the wiring and
 *   forwarding functions the duplication check leaves out
 * @property {(text: string) => number} codeLines lines that hold code rather than blanks or comments, for any text
 * @property {(node: object, text: string) => number} lines how many lines of code a node spans
 */

/**
 * What a flowEvents read takes in. The duplication fingerprint passes neither, so it pays only for pos, kind and what.
 * @typedef {object} FlowEventOptions
 * @property {boolean} [includeIgnored] read code under an ignore comment too
 * @property {boolean} [details] add span, node, type, field and call to the events
 */

/**
 * One definition or use of a local variable. Positions are the offsets the language's own events use, so a use lies
 * in a definition's span when span[0] <= pos < span[1]. Only pos, kind and what feed the duplication fingerprint; the
 * other fields are there only when FlowEventOptions.details is set.
 * @typedef {object} FlowEvent
 * @property {number} pos
 * @property {'def'|'use'} kind
 * @property {string} what where a definition's value comes from, or how a use reads the variable
 * @property {[number, number]} [span] a definition's value expression; every use inside it is an input of the value
 * @property {object} [node] the declaring node of a definition, or the identifier of a use
 * @property {string} [type] a definition's annotated type, as written
 * @property {string} [field] the field a read-field or write-field use reads or writes
 * @property {CallDescriptor & {argIndex: number, keyword?: string}} [call] the call a use is an argument or receiver
 *   of; argIndex is -1 for the receiver
 */

/**
 * What a call is, read from the syntax alone.
 * @typedef {object} CallDescriptor
 * @property {string} name the name called, like "insertOrder", "json.loads" or "BeginTransactionAsync"
 * @property {string|null} receiver the text of the object the method is called on, like "_db.Orders" or "self.repo"
 * @property {string[]} path the dotted or scoped segments of the callee, receiver included, when it is plain names,
 *   like ["tx", "insert"], ["_db", "Orders", "Add"] or ["serde_json", "from_str"]; otherwise just the name
 * @property {{index: number, kind: 'string'|'bool'|'null'|'number', value: string, keyword?: string}[]} literals the
 *   literal arguments, strings without their quotes
 * @property {boolean} awaited whether the call is awaited directly
 * @property {boolean} macro whether the call is a macro invocation
 */

/**
 * The control and shape facts of one function that its events do not hold. Positions match its events.
 * @typedef {object} FlowFacts
 * @property {{pos: number, end: number, tests: string[], exits: string|null, conditionalOnParam: number|null,
 *   paramTruthy: boolean|null, node: object}[]} guards conditions, the names they read, how the guarded branch leaves
 *   ('throw', 'return', 'break', 'continue' or null), and, when the condition tests one parameter alone, negated, or
 *   compared with a true, false or null literal, the index of that parameter and whether the guarded branch runs when
 *   the parameter is truthy (true) or falsy (false); paramTruthy is null when the guard has no such direction, as in
 *   a Rust match or `if let` on the parameter
 * @property {{start: number, end: number, handles: boolean, catchKind: string, handlers: {type: string|null,
 *   kind: string}[], node: object}[]} tries guarded code and what its handlers do, each one 'empty', 'rethrow',
 *   'return' or 'other' with the error type it catches as written; catchKind is 'none' without a handler, the kind all
 *   handlers share, or 'mixed' when they differ
 * @property {{start: number, end: number, kind: 'transaction', call: CallDescriptor}[]} scopes code run inside a
 *   transaction
 * @property {{pos: number, node: object}[]} returns values the function itself returns
 * @property {{name: string, type: string|null, attrs: string[], default: string|null}[]} params the parameters a
 *   caller passes as arguments, so params[i] lines up with a call descriptor's argIndex i in a method call
 * @property {{name: string, type: string|null}|null} receiver the parameter that is the object a method is called on
 *   (Python self or cls, Rust self, a C# extension method's this parameter, a TypeScript this parameter), kept out of
 *   params
 * @property {string[]} attachments the decorators or attributes on the function
 * @property {(CallDescriptor & {argIndex: number, keyword?: string})|null} registration the call the function is
 *   passed to as an argument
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
 * Whether a node is or holds a function the check reads.
 * @param {Language} lang
 * @param {object} node
 * @returns {boolean}
 */
function holdsFunction(lang, node) {
  return lang.isFunction(node) || lang.all(node).some((child) => holdsFunction(lang, child));
}

/**
 * The first node, outermost, that starts at or after pos and is not a comment or blank, like the whitespace
 * between JSX elements. Bodies that start where their first statement starts, like Python blocks, are looked into
 * instead.
 * @param {Language} lang
 * @param {object} node
 * @param {number} pos
 * @param {(node: object) => boolean} skipped comments and blank nodes
 * @returns {object|null}
 */
function nodeAfter(lang, node, pos, skipped) {
  for (const child of lang.tree(node)) {
    if (lang.end(child) <= pos || skipped(child)) continue;
    if (lang.start(child) >= pos && !lang.containers.has(lang.kind(child))) return child;
    const hit = nodeAfter(lang, child, pos, skipped);
    if (hit) return hit;
  }
  return null;
}

/**
 * Whether only decorators, attributes and comments of a node come before a position.
 * @param {Language} lang
 * @param {object} node
 * @param {number} pos
 * @param {Set<number>} commentStarts
 * @returns {boolean}
 */
function onlyAttachmentsBefore(lang, node, pos, commentStarts) {
  const before = lang.tree(node).filter((child) => lang.end(child) <= pos && !commentStarts.has(lang.start(child)));
  return before.length > 0 && before.every((child) => lang.attachments.has(lang.kind(child)));
}

/**
 * The function the check reads whose first line is a given line, not counting the decorators and attributes above
 * it. When more than one starts on the line, the last one, whose body the end of the line opens.
 * @param {Language} lang
 * @param {object} node
 * @param {number} line
 * @param {number} lineStart offset where the line starts
 * @param {(pos: number) => number} lineOf
 * @param {Set<number>} commentStarts
 * @returns {object|null}
 */
function functionOnLine(lang, node, line, lineStart, lineOf, commentStarts) {
  let found = null;
  const visit = (current) => {
    for (const child of lang.all(current)) {
      if (lineOf(lang.start(child)) > line || lineOf(lang.end(child)) < line) continue;
      if (lang.isFunction(child) && (lineOf(lang.start(child)) === line || onlyAttachmentsBefore(lang, child, lineStart, commentStarts))) {
        if (!found || lang.start(child) > lang.start(found)) found = child;
      }
      visit(child);
    }
  };
  visit(node);
  return found;
}

/**
 * The declaration a comment sits inside of when only its decorators or attributes come before the comment, like a
 * comment between a method's decorators and its name. Otherwise the node itself, when it holds a function on its
 * own. Never the whole file.
 * @param {Language} lang
 * @param {object} node the first node after the comment
 * @param {number} pos where the comment starts
 * @param {Set<number>} commentStarts
 * @returns {object}
 */
function declarationOf(lang, node, pos, commentStarts) {
  if (holdsFunction(lang, node)) return node;
  let current = node;
  for (let parent = current.parent; parent && parent.parent && lang.start(parent) < pos; parent = parent.parent) {
    if (!onlyAttachmentsBefore(lang, parent, pos, commentStarts)) break;
    current = parent;
  }
  return current;
}

/**
 * The first of the decorators and attributes that stand in front of a declaration as separate nodes, like Rust
 * attributes, or the declaration itself when there are none.
 * @param {Language} lang
 * @param {object} node
 * @param {Set<number>} commentStarts
 * @returns {object}
 */
function firstAttachment(lang, node, commentStarts) {
  const siblings = node.parent ? lang.tree(node.parent).filter((child) => !commentStarts.has(lang.start(child))) : [];
  let first = node;
  for (let index = siblings.indexOf(node) - 1; index >= 0 && lang.attachments.has(lang.kind(siblings[index])); index -= 1) first = siblings[index];
  return first;
}

/**
 * Flags a node and everything inside it, so every walk skips them.
 * @param {Language} lang
 * @param {object} node
 */
function hide(lang, node) {
  node.dryCheckIgnored = true;
  for (const child of lang.tree(node)) hide(lang, child);
}

/**
 * What the ignore comments of a file cover. A comment on its own line covers the declaration right below it, with
 * only comments, decorators and attributes between, when that declaration holds a function. A comment at the end of
 * a line covers the function that starts on that line. A JSX comment in braces alone on its line counts as being on
 * its own line. Covered nodes are flagged so every walk can skip them.
 * @param {Language} lang
 * @param {object} root
 * @param {string} text
 * @param {(pos: number) => number} lineOf
 * @returns {{file: boolean, nodes: object[][], ranges: [number, number][]}} each entry of nodes is a covered
 *   declaration with the attributes in front of it
 */
function ignored(lang, root, text, lineOf) {
  const none = { file: false, nodes: [], ranges: [] };
  if (!text.includes('dry-check-ignore')) return none;
  const comments = lang.comments(root, text);
  if (comments.some((comment) => IGNORE_FILE.test(text.slice(comment.start, comment.end)))) return { ...none, file: true };
  const commentStarts = new Set(comments.map((comment) => comment.start));
  let code = '';
  let at = 0;
  for (const comment of [...comments].sort((x, y) => x.start - y.start)) {
    code += text.slice(at, comment.start) + text.slice(comment.start, comment.end).replace(/[^\n]/g, ' ');
    at = comment.end;
  }
  code += text.slice(at);
  const blank = (from, to) => !code.slice(from, to).trim();
  const skipped = (node) => commentStarts.has(lang.start(node)) || blank(lang.start(node), lang.end(node));
  const nodes = [];
  const ranges = [];
  for (const comment of comments.filter((item) => IGNORE.test(text.slice(item.start, item.end)))) {
    const lineStart = code.lastIndexOf('\n', comment.start - 1) + 1;
    const lineEnd = code.indexOf('\n', comment.end) === -1 ? code.length : code.indexOf('\n', comment.end);
    const wrapped = /^\s*\{\s*$/.test(code.slice(lineStart, comment.start)) && /^\s*\}\s*$/.test(code.slice(comment.end, lineEnd));
    let target = null;
    let from = null;
    if (!wrapped && !blank(lineStart, comment.start)) {
      target = functionOnLine(lang, root, lineOf(comment.start), lineStart, lineOf, commentStarts);
    } else {
      let pos = wrapped ? lineEnd : comment.end;
      let next = nodeAfter(lang, root, pos, skipped);
      while (next && blank(pos, lang.start(next)) && lang.attachments.has(lang.kind(next))) {
        from = from || next;
        pos = lang.end(next);
        next = nodeAfter(lang, root, pos, skipped);
      }
      if (next && blank(pos, lang.start(next))) {
        const declaration = declarationOf(lang, next, comment.start, commentStarts);
        if (holdsFunction(lang, declaration)) {
          target = declaration;
          if (declaration !== next) from = null;
        }
      }
    }
    if (!target || target.dryCheckIgnored) continue;
    from = firstAttachment(lang, from || target, commentStarts);
    const parts = [];
    for (let node = from; node && node !== target; node = nodeAfter(lang, root, lang.end(node), skipped)) parts.push(node);
    parts.push(target);
    parts.forEach((part) => hide(lang, part));
    nodes.push(parts);
    const first = lineOf(lang.start(from));
    const last = lineOf(Math.max(lang.start(target), lang.end(target) - 1));
    const sharedFirst = !blank(code.lastIndexOf('\n', lang.start(from) - 1) + 1, lang.start(from));
    const lastEnd = code.indexOf('\n', lang.end(target));
    const sharedLast = !blank(lang.end(target), lastEnd === -1 ? code.length : lastEnd);
    ranges.push([sharedFirst ? first + 1 : first, sharedLast ? last - 1 : last]);
  }
  return { file: false, nodes, ranges };
}

/**
 * The code lines in the parts of a file the check reads, counted the same way as a function's lines. What the
 * language walks past, like Rust test modules at any depth, and ignored code are left out.
 * @param {Language} lang
 * @param {object} root
 * @param {(pos: number) => number} lineOf
 * @param {[number, number][]} ranges ignored lines
 * @param {Uint8Array} flags 1 for each line that holds code
 * @returns {Uint8Array} 1 for each code line that is read, by line number
 */
function readLines(lang, root, lineOf, ranges, flags) {
  const kept = new Uint8Array(flags.length + 1);
  const mark = (node, value) => kept.fill(value, lineOf(lang.start(node)), lineOf(Math.max(lang.start(node), lang.end(node) - 1)) + 1);
  for (const child of lang.all(root)) mark(child, 1);
  const visit = (node) => {
    const read = new Set(lang.all(node));
    for (const child of lang.tree(node)) {
      if (read.has(child)) visit(child);
      else if (!child.dryCheckIgnored) mark(child, 0);
    }
  };
  visit(root);
  for (const [start, end] of ranges) kept.fill(0, start, end + 1);
  return kept.map((value, line) => (value && flags[line] ? 1 : 0));
}

/**
 * Copies of records without their syntax-tree node, so a file's tree can be freed once the file is read.
 * @param {object[]} list
 * @returns {object[]}
 */
function detached(list) {
  return list.map(({ node, ...rest }) => rest);
}

/**
 * The consistency input of one function with a body, including wiring, forwarding and ignored ones, so data can be
 * followed through them. Events and facts are kept without their syntax-tree nodes.
 * @param {Language} lang
 * @param {object} node
 * @param {string} file repo-relative path
 * @param {string} name qualified name
 * @param {number} count how many functions of this file so far have this name, this one included
 * @param {(pos: number) => number} lineOf
 * @returns {{key: string, name: string, file: string, startLine: number, endLine: number, ignored: boolean,
 *   attachments: string[], params: FlowFacts['params'], events: Map<string, FlowEvent[]>, facts: FlowFacts}}
 */
function flowFunction(lang, node, file, name, count, lineOf) {
  const facts = lang.flowFacts(node);
  const events = lang.flowEvents(node, { includeIgnored: true, details: true });
  return {
    key: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
    name,
    file,
    startLine: lineOf(lang.start(node)),
    endLine: lineOf(lang.end(node)),
    ignored: Boolean(node.dryCheckIgnored),
    attachments: facts.attachments,
    params: facts.params,
    events: new Map([...events].map(([variable, list]) => [variable, detached(list)])),
    facts: { ...facts, guards: detached(facts.guards), tries: detached(facts.tries), returns: detached(facts.returns) },
  };
}

/**
 * Parses one file and fingerprints every function in it, plus every row of items that can be lined up, and, when
 * the consistency check is asked for, reads its consistency input in the same pass. Code covered by an ignore comment
 * is left out of the fingerprints, rows and line counts, but stays in the consistency input. A file with a
 * dry-check-ignore-file comment is not read at all.
 * @param {Language} lang
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @param {Map<string, number>} intern shared subtree ids
 * @param {{consistency?: boolean}} [options] consistency: also read the consistency input
 * @returns {{units: object[], sequences: object[], lines: number, counted: Uint8Array, ignored: boolean,
 *   flow: {file: string, functions: object[]}|null}} counted holds 1 for each code line that is read, by line number;
 *   flow is null unless options.consistency is set
 */
function fingerprint(lang, file, text, intern, options = {}) {
  const consistency = Boolean(options.consistency);
  const root = lang.parse(file, text);
  const lineOf = lineIndex(text);
  const skip = ignored(lang, root, text, lineOf);
  if (skip.file) return { units: [], sequences: [], lines: 0, counted: new Uint8Array(0), ignored: true, flow: consistency ? { file, functions: [] } : null };
  const flags = lang.codeLineFlags(root, text);
  const read = (node) => !node.dryCheckIgnored;
  const view = { ...lang, all: (node) => lang.all(node).filter(read), children: (node) => lang.children(node).filter(read) };
  const holds = (outer, inner) => outer !== inner && lang.start(outer) <= lang.start(inner) && lang.end(inner) <= lang.end(outer);
  const linesOf = (node) => {
    const hidden = new Set();
    skip.nodes.forEach((parts, index) => {
      if (!parts.every((part) => holds(node, part))) return;
      for (let line = skip.ranges[index][0]; line <= skip.ranges[index][1]; line += 1) if (flags[line]) hidden.add(line);
    });
    return lang.lines(node, text) - hidden.size;
  };
  const shapes = shapesOf(view, root, intern);
  const units = [];
  const sequences = [];
  const seen = new Map();
  const flowSeen = new Map();
  const functions = [];
  const visit = (node, owner) => {
    if (consistency && lang.callable(node)) {
      const name = lang.qualifiedName(node);
      const count = (flowSeen.get(name) || 0) + 1;
      flowSeen.set(name, count);
      functions.push(flowFunction(lang, node, file, name, count, lineOf));
    }
    if (!read(node)) {
      for (const child of lang.all(node)) visit(child, owner);
      return;
    }
    const run = view.runOf(node);
    let items = [];
    for (const item of run && run.length > 1 ? [...run, null] : []) {
      if (item && read(item)) {
        if (shapes.has(item)) items.push(item);
        continue;
      }
      if (items.length > 1) {
        sequences.push({
          file,
          owner,
          items: items.map((part) => {
            const { steps, names } = stepsOf(view, part, true);
            const { id, size } = shapes.get(part);
            return { id, kind: lang.kind(part), nodes: size, bag: size >= MIN_BAG_NODES ? bagOf(view, part, shapes) : null, start: lineOf(lang.start(part)), end: lineOf(lang.end(part)), lines: linesOf(part), steps, names };
          }),
        });
      }
      items = [];
    }
    let inner = owner;
    if (lang.isFunction(node)) {
      const start = lang.start(node);
      const end = lang.end(node);
      const name = lang.qualifiedName(node);
      inner = name;
      const count = (seen.get(name) || 0) + 1;
      seen.set(name, count);
      const shape = structure(view, node, shapes, intern);
      const { steps, names } = stepsOf(view, node);
      units.push({
        id: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
        file,
        name,
        startLine: lineOf(start),
        endLine: lineOf(end),
        lines: linesOf(node),
        nodes: shape.nodes,
        subtrees: shape.subtrees,
        indexed: shape.indexed,
        flow: flowFeatures(lang.flowEvents(node)),
        steps,
        stepNames: names,
        runs: stepRuns(steps),
      });
    }
    for (const child of (consistency ? lang : view).all(node)) visit(child, inner);
  };
  visit(root, '(top level)');
  const counted = readLines(view, root, lineOf, skip.ranges, flags);
  return { units, sequences, lines: counted.reduce((sum, value) => sum + value, 0), counted, ignored: false, flow: consistency ? { file, functions } : null };
}

module.exports = { fingerprint, TRANSACTION_CALL };
