const path = require('path');
const ts = require('typescript');
const { KNOWN, GLOBAL_OBJECTS } = require('./javascript-known');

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
 * For every local variable, where its value is set and how it is used, in source order.
 * @param {ts.Node} fn
 * @returns {Map<string, {pos: number, kind: string, what: string}[]>}
 */
function flowEvents(fn) {
  const events = new Map();
  const record = (name, pos, kind, what) => {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push({ pos, kind, what });
  };
  const declare = (bindingName, pos, what) => bindingNames(bindingName).forEach((name) => record(name, pos, 'def', what));

  const visit = (node) => {
    if (node.dryCheckIgnored) return;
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
  return events;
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
    const trimmed = line.replace(/\/\*.*?\*\//g, '').trim();
    return trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
  }).length;
}

/**
 * @param {ts.Node} node
 * @returns {ts.Node[]}
 */
function all(node) {
  const out = [];
  ts.forEachChild(node, (child) => {
    out.push(child);
  });
  return out;
}

/**
 * Every comment in a file, found as the trivia in front of each token.
 * @param {ts.SourceFile} root
 * @param {string} text
 * @returns {{start: number, end: number}[]}
 */
function comments(root, text) {
  const found = new Map();
  const jsxText = [];
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const kids = node.getChildren(root);
    if (kids.length) {
      kids.forEach(visit);
      return;
    }
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxText.push(node);
      return;
    }
    for (const range of [...(ts.getLeadingCommentRanges(text, node.pos) || []), ...(ts.getTrailingCommentRanges(text, node.end) || [])]) found.set(range.pos, { start: range.pos, end: range.end });
  };
  visit(root);
  return [...found.values()].filter((range) => !jsxText.some((node) => node.pos <= range.start && range.start < node.end));
}

/** @type {import('../core').Language} */
module.exports = {
  name: 'JavaScript/TypeScript',
  pattern: /\.(m|c)?[jt]sx?$/,
  skipped: /(^|\/)(node_modules|dist|build|coverage|\.next|out|vendor|bin|obj)\/|(^|\/)wwwroot\/(lib|libs|plugins|vendor|assets)\/|\.d\.[cm]?ts$|\.(min|bundle|slim)\.js$|(-vsdoc|\.intellisense)\.js$|[-.]\d+\.\d+(\.\d+)?\.js$/,
  tests: /(^|\/)(__tests__|__mocks__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/,
  parse: (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, SCRIPT_KINDS[path.extname(file)] || ts.ScriptKind.JS),
  all,
  tree: all,
  comments,
  attachments: new Set([ts.SyntaxKind.Decorator]),
  containers: new Set(),
  codeLineFlags: (root, text) => Uint8Array.from(['', ...text.split('\n')], (line, index) => (index && codeLines(line) ? 1 : 0)),
  children,
  label,
  stepOf,
  stepName: (node, step) => (ts.isCallExpression(node) ? calledName(node.expression) : step),
  runOf,
  isFunction: isFunctionUnit,
  qualifiedName,
  kind: (node) => node.kind,
  start: (node) => node.getStart(),
  end: (node) => node.end,
  flowEvents,
  codeLines,
  lines: (node, text) => codeLines(text.slice(node.getStart(), node.end)),
};
