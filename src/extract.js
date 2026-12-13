const path = require('path');
const ts = require('typescript');
const { KNOWN, GLOBAL_OBJECTS } = require('./known');

const SCRIPT_KINDS = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

const SOURCE_FILE = /\.(m|c)?[jt]sx?$/;
const SKIPPED_FILE = /(^|\/)(node_modules|dist|build|coverage|\.next|out|vendor)\/|\.d\.[cm]?ts$|\.min\.js$/;
const TEST_FILE = /(^|\/)(__tests__|__mocks__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const INDEXED_SUBTREE = 6;
const COUNTED_SUBTREE = 3;
const MIN_BAG_NODES = 8;
const CONTROL_STEPS = new Set(['if', 'loop', 'switch', 'try']);

/**
 * Whether a repo path is JavaScript or TypeScript source the check should read.
 * @param {string} file
 * @param {boolean} includeTests
 * @returns {boolean}
 */
function isSourceFile(file, includeTests) {
  return SOURCE_FILE.test(file) && !SKIPPED_FILE.test(file) && (includeTests || !TEST_FILE.test(file));
}

/**
 * @param {ts.Node} node
 * @returns {ts.Node}
 */
function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(current)))
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isNoise(node) {
  return (
    ts.isTypeNode(node) ||
    ts.isTypeParameterDeclaration(node) ||
    ts.isDecorator(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isModifier(node) && node.kind !== ts.SyntaxKind.AsyncKeyword)
  );
}

/**
 * Child nodes with types, casts and parentheses removed, so JS and TS versions of the same logic match.
 * @param {ts.Node} node
 * @returns {ts.Node[]}
 */
function children(node) {
  const out = [];
  ts.forEachChild(node, (child) => {
    const inner = unwrap(child);
    if (inner && !isNoise(inner)) out.push(inner);
  });
  return out;
}

/**
 * The label a node contributes to the structural fingerprint. Names and literal values are dropped,
 * except JSX tag and prop names, which say what markup is.
 * @param {ts.Node} node
 * @returns {string}
 */
function label(node) {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
    const parent = node.parent;
    if (parent && (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) && parent.tagName === node) return `T:${node.text}`;
    if (parent && ts.isJsxAttribute(parent) && parent.name === node) return `A:${node.text}`;
    return KNOWN.has(node.text) ? `I:${node.text}` : 'I';
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return 'S';
  if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) return 'N';
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) return `${node.kind}:${node.operator}`;
  return String(node.kind);
}

/**
 * A short name for what a call does: a known method or global, or a generic call.
 * @param {ts.Expression} callee
 * @returns {string}
 */
function calleeName(callee) {
  const expr = unwrap(callee);
  if (ts.isIdentifier(expr)) return KNOWN.has(expr.text) ? expr.text : 'call';
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text;
    const object = unwrap(expr.expression);
    if (ts.isIdentifier(object) && GLOBAL_OBJECTS.has(object.text)) return `${object.text}.${method}`;
    return KNOWN.has(method) ? method : 'method';
  }
  return 'call';
}

/**
 * The name actually called, for showing in the report.
 * @param {ts.Expression} callee
 * @returns {string}
 */
function calledName(callee) {
  const expr = unwrap(callee);
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return calleeName(expr).includes('.') ? calleeName(expr) : expr.name.text;
  return 'call';
}

/**
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isAssignment(node) {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

/**
 * What kind of value an expression produces, for the data-flow fingerprint.
 * @param {ts.Node} expression
 * @returns {string}
 */
function valueKind(expression) {
  const expr = unwrap(expression);
  if (!expr) return 'none';
  if (ts.isAwaitExpression(expr)) return `await:${valueKind(expr.expression)}`;
  if (ts.isCallExpression(expr)) return `call:${calleeName(expr.expression)}`;
  if (ts.isNewExpression(expr)) return `new:${calleeName(expr.expression)}`;
  if (ts.isObjectLiteralExpression(expr)) return 'object';
  if (ts.isArrayLiteralExpression(expr)) return 'array';
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) return 'field';
  if (ts.isBinaryExpression(expr)) return `op:${ts.tokenToString(expr.operatorToken.kind)}`;
  if (ts.isConditionalExpression(expr)) return 'choice';
  if (ts.isIdentifier(expr)) return 'copy';
  if (ts.isTemplateExpression(expr)) return 'template';
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return 'function';
  if (ts.isLiteralExpression(expr) || expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword || expr.kind === ts.SyntaxKind.NullKeyword) return 'literal';
  return 'value';
}

/**
 * How an expression that reads a variable is used, for the data-flow fingerprint.
 * @param {ts.Node} node
 * @returns {string}
 */
function useKind(node) {
  let child = node;
  let parent = node.parent;
  while (parent && unwrap(parent) !== parent) {
    child = parent;
    parent = parent.parent;
  }
  if (!parent) return 'use';
  if (ts.isPropertyAccessExpression(parent) && parent.expression === child) {
    const holder = parent.parent;
    if (holder && ts.isCallExpression(holder) && holder.expression === parent) return `receiver:${calleeName(parent)}`;
    if (holder && isAssignment(holder) && holder.left === parent) return 'write-field';
    return 'read-field';
  }
  if (ts.isElementAccessExpression(parent)) return parent.expression === child ? 'index-into' : 'index-by';
  if (ts.isCallExpression(parent)) return parent.expression === child ? 'invoke' : `arg:${calleeName(parent.expression)}`;
  if (ts.isNewExpression(parent)) return `arg:new:${calleeName(parent.expression)}`;
  if (ts.isBinaryExpression(parent)) return `op:${ts.tokenToString(parent.operatorToken.kind)}`;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return `unary:${ts.tokenToString(parent.operator)}`;
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === child)) return 'return';
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return 'condition';
  if (ts.isConditionalExpression(parent)) return parent.condition === child ? 'condition' : 'choice';
  if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) return 'into-object';
  if (ts.isArrayLiteralExpression(parent)) return 'into-array';
  if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) return 'spread';
  if (ts.isTemplateSpan(parent)) return 'template';
  if (ts.isAwaitExpression(parent)) return 'await';
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return 'iterate';
  if (ts.isVariableDeclaration(parent)) return 'alias';
  if (ts.isJsxExpression(parent) || ts.isJsxSpreadAttribute(parent)) return 'jsx';
  if (ts.isThrowStatement(parent)) return 'throw';
  if (ts.isSwitchStatement(parent)) return 'switch';
  return 'use';
}

/**
 * @param {ts.BindingName} name
 * @param {string[]} out
 * @returns {string[]}
 */
function bindingNames(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else name.elements.forEach((element) => {
    if (!ts.isOmittedExpression(element)) bindingNames(element.name, out);
  });
  return out;
}

/**
 * Whether an identifier is a name being declared or a property key rather than a read of a variable.
 * @param {ts.Identifier} node
 * @returns {boolean}
 */
function isNotARead(node) {
  const parent = node.parent;
  if (!parent) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node) return true;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isBindingElement(parent)) && (parent.name === node || parent.propertyName === node)) return true;
  if (ts.isJsxAttribute(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return true;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true;
  return false;
}

/**
 * The data-flow fingerprint: for every local variable, where its value came from and the order it is used in.
 * @param {ts.Node} fn
 * @returns {Map<string, number>}
 */
function flowFeatures(fn) {
  const events = new Map();
  const record = (name, pos, kind, what) => {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push({ pos, kind, what });
  };
  const declare = (bindingName, pos, what) => bindingNames(bindingName).forEach((name) => record(name, pos, 'def', what));

  const visit = (node) => {
    if (ts.isParameter(node)) declare(node.name, node.pos, 'param');
    else if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const loop = list && list.parent;
      let what = 'declare';
      if (ts.isCatchClause(node.parent)) what = 'error';
      else if (loop && ts.isForOfStatement(loop)) what = 'element';
      else if (loop && ts.isForInStatement(loop)) what = 'key';
      else if (node.initializer) what = ts.isIdentifier(node.name) ? valueKind(node.initializer) : `unpack:${valueKind(node.initializer)}`;
      declare(node.name, node.pos, what);
    } else if (isAssignment(node) && ts.isIdentifier(unwrap(node.left))) {
      const op = node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? valueKind(node.right) : `update:${ts.tokenToString(node.operatorToken.kind)}`;
      record(unwrap(node.left).text, node.right.pos, 'def', op);
    } else if (ts.isIdentifier(node) && !isNotARead(node)) {
      const parent = node.parent;
      const plainWrite = isAssignment(parent) && unwrap(parent.left) === node;
      if (!plainWrite) record(node.text, node.pos, 'use', useKind(node));
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn, visit);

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
 * The step a node performs, for the operation-sequence fingerprint, or null if it is not a step.
 * @param {ts.Node} node
 * @returns {string|null}
 */
function stepOf(node) {
  if (ts.isCallExpression(node)) return calleeName(node.expression);
  if (ts.isNewExpression(node)) return `new ${calleeName(node.expression)}`;
  if (ts.isAwaitExpression(node)) return 'await';
  if (ts.isReturnStatement(node)) return 'return';
  if (ts.isIfStatement(node)) return 'if';
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) return 'loop';
  if (ts.isSwitchStatement(node)) return 'switch';
  if (ts.isTryStatement(node)) return 'try';
  if (ts.isThrowStatement(node)) return 'throw';
  if (isAssignment(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'assign' : 'accumulate';
  if (ts.isObjectLiteralExpression(node)) return 'build object';
  if (ts.isArrayLiteralExpression(node)) return 'build array';
  if (ts.isConditionalExpression(node)) return 'ternary';
  if (ts.isJsxElement(node)) return `<${node.openingElement.tagName.getText()}>`;
  if (ts.isJsxSelfClosingElement(node)) return `<${node.tagName.getText()}>`;
  if (ts.isJsxFragment(node)) return '<>';
  return null;
}

/**
 * The steps a node performs: control flow where it starts, everything else once its inputs are worked out.
 * Steps are normalized for matching; names keep the real function and method names for the report.
 * @param {ts.Node} root
 * @param {boolean} includeSelf whether the root's own step counts
 * @returns {{steps: string[], names: string[]}}
 */
function stepsOf(root, includeSelf = false) {
  const steps = [];
  const names = [];
  const add = (node, step) => {
    steps.push(step);
    names.push(ts.isCallExpression(node) ? calledName(node.expression) : step);
  };
  const visit = (node) => {
    const step = stepOf(node);
    const first = step && CONTROL_STEPS.has(step);
    if (first) add(node, step);
    ts.forEachChild(node, visit);
    if (step && !first) add(node, step);
  };
  if (includeSelf) visit(root);
  else ts.forEachChild(root, visit);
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
 * @param {ts.Node} root
 * @param {Map<string, number>} intern
 * @param {Map<ts.Node, {id: number, size: number}>} shapes filled in place
 * @returns {Map<ts.Node, {id: number, size: number}>}
 */
function shapesOf(root, intern, shapes = new Map()) {
  const visit = (node) => {
    let size = 1;
    const ids = [];
    for (const child of children(node)) {
      const result = visit(child);
      size += result.size;
      ids.push(result.id);
    }
    const key = `${label(node)}(${ids.join(',')})`;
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
 * @param {ts.Node} fn
 * @param {Map<ts.Node, {id: number, size: number}>} shapes
 * @param {Map<string, number>} intern
 * @returns {{subtrees: Map<number, number>, indexed: Set<number>, nodes: number}}
 */
function structure(fn, shapes, intern) {
  if (!shapes.has(fn)) shapesOf(fn, intern, shapes);
  const subtrees = new Map();
  const indexed = new Set();
  const visit = (node) => {
    const { id, size } = shapes.get(node);
    if (size >= COUNTED_SUBTREE) subtrees.set(id, (subtrees.get(id) || 0) + 1);
    if (size >= INDEXED_SUBTREE) indexed.add(id);
    for (const child of children(node)) visit(child);
  };
  visit(fn);
  return { subtrees, indexed, nodes: shapes.get(fn).size };
}

/**
 * The ids of every sizable subtree under a node, sorted, so two near-identical statements can be compared.
 * @param {ts.Node} root
 * @param {Map<ts.Node, {id: number, size: number}>} shapes
 * @returns {Int32Array}
 */
function bagOf(root, shapes) {
  const ids = [];
  const visit = (node) => {
    const shape = shapes.get(node);
    if (shape && shape.size >= COUNTED_SUBTREE) ids.push(shape.id);
    for (const child of children(node)) visit(child);
  };
  visit(root);
  return Int32Array.from(ids).sort();
}

/**
 * The statements of a block or file, the clauses of a switch, the members of a class or object literal, or the
 * props and children of a JSX element: things in a row that can be lined up against another such row.
 * @param {ts.Node} node
 * @returns {ts.Node[]|null}
 */
function runOf(node) {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
    return node.statements.filter((statement) => !ts.isImportDeclaration(statement) && !ts.isImportEqualsDeclaration(statement) && !ts.isExportDeclaration(statement) && !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement) && !ts.isEmptyStatement(statement));
  }
  if (ts.isCaseBlock(node)) return [...node.clauses];
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) return [...node.members];
  if (ts.isObjectLiteralExpression(node)) return [...node.properties];
  if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
    const props = ts.isJsxElement(node) ? [...node.openingElement.attributes.properties] : [];
    return [...props, ...node.children.filter((child) => !(ts.isJsxText(child) && !child.text.trim()) && !(ts.isJsxExpression(child) && !child.expression))];
  }
  return null;
}

/**
 * @param {ts.CallExpression} call
 * @returns {string}
 */
function calleeText(call) {
  const text = unwrap(call.expression).getText();
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

/**
 * The name a function is known by in its file.
 * @param {ts.Node} fn
 * @returns {string}
 */
function ownName(fn) {
  if (fn.name && (ts.isIdentifier(fn.name) || ts.isPrivateIdentifier(fn.name) || ts.isStringLiteral(fn.name))) return fn.name.text;
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  let holder = fn.parent;
  while (holder && unwrap(holder) !== holder) holder = holder.parent;
  if (holder && ts.isCallExpression(holder)) {
    let outer = holder.parent;
    while (outer && (ts.isCallExpression(outer) || unwrap(outer) !== outer)) outer = outer.parent;
    if (outer && ts.isVariableDeclaration(outer) && ts.isIdentifier(outer.name)) return outer.name.text;
    return `(callback to ${calleeText(holder)})`;
  }
  if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text;
  if (holder && (ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder))) return holder.name.getText();
  if (holder && ts.isBinaryExpression(holder)) return holder.left.getText().slice(0, 40);
  if (holder && ts.isExportAssignment(holder)) return 'default export';
  return '(anonymous)';
}

/**
 * The function's name with its enclosing classes and functions, like "Cart.total > addLine".
 * @param {ts.Node} fn
 * @returns {string}
 */
function qualifiedName(fn) {
  let name = ownName(fn);
  for (let node = fn.parent; node; node = node.parent) {
    if (ts.isClassLike(node)) name = `${node.name ? node.name.text : '(class)'}.${name}`;
    else if (isFunctionUnit(node)) name = `${ownName(node)} > ${name}`;
  }
  return name;
}

/**
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isFunctionUnit(node) {
  return (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    Boolean(node.body)
  );
}

/**
 * Lines that hold code rather than blanks or comments.
 * @param {string} text
 * @returns {number}
 */
function codeLines(text) {
  return text.split('\n').filter((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
  }).length;
}

/**
 * Parses one file and fingerprints every function in it, plus every run of statements and of JSX children.
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @param {Map<string, number>} intern shared subtree ids
 * @returns {{units: object[], sequences: object[]}}
 */
function extractUnits(file, text, intern) {
  const kind = SCRIPT_KINDS[path.extname(file)] || ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const shapes = shapesOf(source, intern);
  const units = [];
  const sequences = [];
  const seen = new Map();
  const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = (node, owner) => {
    const run = runOf(node);
    if (run && run.length > 1) {
      const items = run.filter((item) => shapes.has(item)).map((item) => {
        const start = item.getStart(source);
        const { steps, names } = stepsOf(item, true);
        const { id, size } = shapes.get(item);
        return { id, kind: item.kind, nodes: size, bag: size >= MIN_BAG_NODES ? bagOf(item, shapes) : null, start: lineOf(start), end: lineOf(item.end), lines: codeLines(text.slice(start, item.end)), steps, names };
      });
      if (items.length > 1) sequences.push({ file, owner, items });
    }
    let inner = owner;
    if (isFunctionUnit(node)) {
      const start = node.getStart(source);
      const startLine = source.getLineAndCharacterOfPosition(start).line + 1;
      const endLine = source.getLineAndCharacterOfPosition(node.end).line + 1;
      const name = qualifiedName(node);
      inner = name;
      const count = (seen.get(name) || 0) + 1;
      seen.set(name, count);
      const shape = structure(node, shapes, intern);
      const { steps, names } = stepsOf(node);
      units.push({
        id: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
        file,
        name,
        startLine,
        endLine,
        lines: codeLines(text.slice(start, node.end)),
        nodes: shape.nodes,
        subtrees: shape.subtrees,
        indexed: shape.indexed,
        flow: flowFeatures(node),
        steps,
        stepNames: names,
        runs: stepRuns(steps),
      });
    }
    ts.forEachChild(node, (child) => {
      visit(child, inner);
    });
  };
  visit(source, '(top level)');
  return { units, sequences };
}

module.exports = { isSourceFile, extractUnits, codeLines };
