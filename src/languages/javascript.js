const path = require('path');
const ts = require('typescript');
const { KNOWN, GLOBAL_OBJECTS } = require('./javascript-known');
const { pathOf, mergeParts, joinParts, callFact, testKind, nullNames, valueRanges } = require('./treesitter');
const { TRANSACTION_CALL } = require('../core');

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
const TYPED_KINDS = new Set([ts.ScriptKind.TS, ts.ScriptKind.TSX]);
const EQUALITY = new Map([
  [ts.SyntaxKind.EqualsEqualsToken, true],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, true],
  [ts.SyntaxKind.ExclamationEqualsToken, false],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, false],
]);
const VOCAB = {
  wrappers: new Set(['Promise', 'PromiseLike', 'Awaited', 'Readonly', 'Partial', 'Required', 'NonNullable']),
  collections: new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet', 'Iterable', 'AsyncIterable']),
  primitives: new Set(['string', 'number', 'boolean', 'bigint', 'symbol', 'any', 'unknown', 'void', 'never', 'object', 'null', 'undefined', 'String', 'Number', 'Boolean', 'Object', 'Date', 'Function', 'Record', 'Map']),
  stdlibPorts: new Map([['fetch', 'http'], ['XMLHttpRequest', 'http'], ['http', 'http'], ['https', 'http'], ['fs', 'file'], ['fs/promises', 'file'], ['child_process', 'process'], ['net', 'net']]),
  textCalls: new Set(['path', 'url', 'URL', 'URLSearchParams', 'console', 'String', 'encodeURI', 'encodeURIComponent']),
  asyncCalls: new Set(['Promise', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestAnimationFrame', 'timers', 'timers/promises', 'node:timers', 'node:timers/promises']),
  wrapperCalls: new Set(),
  classValues: true,
  opNames: new Map([
    ['JSON.parse', 'PARSE'], ['parseInt', 'PARSE'], ['parseFloat', 'PARSE'], ['Number', 'PARSE'], ['BigInt', 'PARSE'], ['json', 'PARSE'],
    ['JSON.stringify', 'SERIALIZE'], ['map', 'MAP'], ['flatMap', 'MAP'], ['filter', 'FILTER'], ['sort', 'SORT'], ['toSorted', 'SORT'],
    ['slice', 'PAGINATE'], ['limit', 'PAGINATE'], ['offset', 'PAGINATE'], ['skip', 'PAGINATE'], ['take', 'PAGINATE'], ['reduce', 'AGGREGATE'], ['reduceRight', 'AGGREGATE'], ['Object.assign', 'MERGE'], ['catch', 'HANDLE'],
  ]),
  builtinMethods: new Set([
    'push', 'pop', 'shift', 'unshift', 'splice', 'concat', 'join', 'split', 'includes', 'indexOf', 'lastIndexOf', 'find', 'findIndex', 'findLast',
    'some', 'every', 'forEach', 'reverse', 'keys', 'values', 'entries', 'get', 'set', 'has', 'delete', 'add', 'clear', 'then', 'finally', 'toString',
    'valueOf', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'startsWith', 'endsWith', 'charAt', 'substring', 'padStart', 'padEnd',
    'test', 'exec', 'match', 'flat', 'fill', 'at', 'apply', 'call', 'bind', 'toFixed', 'toISOString', 'getTime', 'text', 'append',
  ]),
  bareFields: false,
  errorValues: false,
  textMethods: new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'replace', 'replaceAll', 'split', 'match', 'matchAll', 'search', 'concat', 'padStart', 'padEnd', 'localeCompare', 'test']),
  searchMethods: new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'replace', 'replaceAll', 'split', 'match', 'matchAll', 'search', 'localeCompare', 'test']),
  memoryTypes: new Set(['Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'ReadonlyArray', 'ReadonlyMap', 'ReadonlySet', 'Record']),
  continuations: new Set(['then']),
  cancelTypes: new Set(['AbortSignal']),
};
const TESTS = { type: /\btypeof\b|\binstanceof\b|\bArray\.isArray\s*\(/, null: /[!=]==?\s*(null|undefined)\b|\b(null|undefined)\s*[!=]==?/, joins: ['||', '&&'] };
const MODULE_SUFFIXES = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'];
const ALIASES = [['@/', 'src/'], ['~/', 'src/']];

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
 * What kind of value a returned or assigned expression makes, for the consistency facts: as valueKind tells, or self
 * for this, the object the function runs on, which the data-flow fingerprint does not tell apart from other values.
 * @param {ts.Node} expression
 * @returns {string}
 */
function factKind(expression) {
  const expr = unwrap(expression);
  return expr && expr.kind === ts.SyntaxKind.ThisKeyword ? 'self' : valueKind(expression);
}

/**
 * The closest ancestor, skipping parentheses, casts and non-null assertions, and the child it was reached through.
 * @param {ts.Node} node
 * @returns {{parent: ts.Node|undefined, child: ts.Node}}
 */
function outerOf(node) {
  let child = node;
  let parent = node.parent;
  while (parent && unwrap(parent) !== parent) {
    child = parent;
    parent = parent.parent;
  }
  return { parent, child };
}

/**
 * A literal argument's kind and value, or null when the argument is not a literal.
 * @param {ts.Node} node
 * @returns {{kind: string, value: string}|null}
 */
function literalOf(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { kind: 'string', value: node.text };
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'bool', value: node.getText() };
  if (node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined')) return { kind: 'null', value: node.getText() };
  if (ts.isNumericLiteral(node)) return { kind: 'number', value: node.text };
  return null;
}

/**
 * What a call or constructor call is: its name, receiver, path, literal arguments, whether it is awaited, and whether
 * it is a constructor call.
 * @param {ts.CallExpression|ts.NewExpression} call
 * @returns {import('../core').CallDescriptor}
 */
function describeCall(call) {
  const callee = unwrap(call.expression);
  const name = calledName(call.expression);
  const literals = [];
  (call.arguments || []).forEach((arg, index) => {
    const literal = literalOf(unwrap(arg));
    if (literal) literals.push({ index, ...literal });
  });
  const { parent } = outerOf(call);
  return {
    name,
    receiver: ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression).getText() : null,
    path: pathOf(callee.getText(), name),
    literals,
    awaited: Boolean(parent) && ts.isAwaitExpression(parent),
    macro: false,
    construct: ts.isNewExpression(call),
    typeArgs: (call.typeArguments || []).map((type) => type.getText()),
    pos: call.pos,
    end: call.end,
    ...(ts.isFunctionExpression(callee) || ts.isArrowFunction(callee) || callee.kind === ts.SyntaxKind.ImportKeyword ? { inPlace: true } : {}),
  };
}

/**
 * The call with the awaits and parentheses around it, whose value is the call's result.
 * @param {ts.CallExpression|ts.NewExpression} call
 * @returns {ts.Node}
 */
function resultOf(call) {
  let { parent, child } = outerOf(call);
  while (parent && ts.isAwaitExpression(parent)) ({ parent, child } = outerOf(parent));
  return child;
}

/**
 * A property's name as written, without quotes.
 * @param {ts.PropertyName} name
 * @returns {string}
 */
function propertyName(name) {
  return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : name.getText();
}

/**
 * The type a declaration or expression has as written: its annotation, a function's return type, a cast, the class a
 * `new` builds. A variable holding a function has no type here, and neither do the names a destructuring pattern
 * binds, since the type is that of the whole value. A generic call's type argument, like Order in db.query<Order>(sql),
 * is no type of its result, which may hold one Order or many; the call keeps it in typeArgs.
 * @param {ts.Node|undefined} node
 * @returns {string|null}
 */
function typeOf(node) {
  if (!node) return null;
  if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && !ts.isIdentifier(node.name)) return null;
  if (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
    if (node.type) return node.type.getText();
    return node.initializer && !isFunctionUnit(unwrap(node.initializer)) ? typeOf(node.initializer) : null;
  }
  if (isFunctionUnit(node)) return node.type ? node.type.getText() : null;
  if (isAssignment(node)) return typeOf(node.right);
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) return node.type.getText();
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return typeOf(node.expression);
  if (ts.isNewExpression(node)) return `${unwrap(node.expression).getText()}${node.typeArguments ? `<${node.typeArguments.map((type) => type.getText()).join(', ')}>` : ''}`;
  return null;
}

/**
 * The fields an object literal sets, with the plain string value of each field that has one, the name a field is set
 * to when it is a plain name, like ordersReducer in { orders: ordersReducer } or orders in { orders }, and the shape of
 * each field set to an object literal of its own. Spreads are left out. The names a destructuring pattern binds have no
 * shape.
 * @param {ts.Node|undefined} node a value or a declaring node
 * @returns {import('../core').LiteralShape|null}
 */
function literalShape(node) {
  if (!node) return null;
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? literalShape(node.initializer) : null;
  if (isAssignment(node)) return literalShape(node.right);
  const expr = unwrap(node);
  if (!expr || !ts.isObjectLiteralExpression(expr)) return null;
  const shape = { fields: [], values: {} };
  const refs = {};
  const nested = {};
  for (const property of expr.properties) {
    if (!property.name) continue;
    const name = propertyName(property.name);
    shape.fields.push(name);
    const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : null;
    const literal = value ? literalOf(value) : null;
    if (literal && literal.kind === 'string') shape.values[name] = literal.value;
    if (literal && literal.kind === 'bool') shape.flags = { ...(shape.flags || {}), [name]: literal.value };
    if (ts.isShorthandPropertyAssignment(property)) refs[name] = property.name.text;
    else if (value && ts.isIdentifier(value)) refs[name] = value.text;
    else if (value && ts.isObjectLiteralExpression(value)) nested[name] = literalShape(value);
  }
  if (Object.keys(refs).length) shape.refs = refs;
  if (Object.keys(nested).length) shape.nested = nested;
  return shape;
}

/**
 * The part a value that is not text stands for inside a string: a variable name, or the expression as written.
 * @param {ts.Node} node
 * @returns {import('../core').StringPart}
 */
function holeOf(node) {
  const expr = unwrap(node);
  return ts.isIdentifier(expr) ? { name: expr.text } : { expr: expr.getText() };
}

/**
 * The parts of a string: its text, and each value put into a template or joined with + as a name or an expression.
 * The names a destructuring pattern binds hold no string, and neither does a compound assignment like +=, which adds
 * to the string held before.
 * @param {ts.Node|undefined} node a value or a declaring node
 * @returns {import('../core').StringPart[]|null}
 */
function stringParts(node) {
  if (node && ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? stringParts(node.initializer) : null;
  if (node && isAssignment(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? stringParts(node.right) : null;
  const expr = node && unwrap(node);
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [{ text: expr.text }];
  if (ts.isTemplateExpression(expr)) return mergeParts([{ text: expr.head.text }, ...expr.templateSpans.flatMap((span) => [holeOf(span.expression), { text: span.literal.text }])]);
  if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null;
  return joinParts(stringParts(expr.left), stringParts(expr.right), [holeOf(expr.left), holeOf(expr.right)]);
}

/**
 * The fields of an interface, an object type alias or a class: property signatures and declarations, and constructor
 * parameters that declare properties.
 * @param {ts.Node} node
 * @returns {{name: string, type: string|null, marks: string[]}[]|null} null when the node declares no record
 */
function declaredFields(node) {
  let members = null;
  if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) members = node.members;
  else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) members = node.type.members;
  if (!members) return null;
  const fields = [];
  for (const member of members) {
    if ((ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) && member.name) fields.push({ name: propertyName(member.name), type: typeOf(member), marks: decoratorsOf(member) });
    if (!ts.isConstructorDeclaration(member)) continue;
    for (const param of member.parameters.filter((item) => ts.isParameterPropertyDeclaration(item, member) && ts.isIdentifier(item.name))) {
      fields.push({ name: param.name.text, type: param.type ? param.type.getText() : null, marks: decoratorsOf(param) });
    }
  }
  return fields;
}

/**
 * The instance methods of an interface, an object type alias or a class: method signatures and method declarations
 * that are not static.
 * @param {ts.Node} node
 * @returns {string[]}
 */
function declaredMethods(node) {
  const members = ts.isTypeAliasDeclaration(node) ? node.type.members : node.members;
  const isStatic = (member) => (ts.getModifiers(member) || []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
  return members.filter((member) => (ts.isMethodSignature(member) || ts.isMethodDeclaration(member)) && member.name && !isStatic(member)).map((member) => propertyName(member.name));
}

/**
 * The string values a class keeps in its properties where they are declared, static or not, by name.
 * @param {ts.Node} node
 * @returns {Object<string, import('../core').StringPart[]>}
 */
function declaredConstants(node) {
  const constants = {};
  for (const member of ts.isClassDeclaration(node) ? node.members : []) {
    const parts = ts.isPropertyDeclaration(member) && member.initializer ? stringParts(member.initializer) : null;
    if (parts) constants[propertyName(member.name)] = parts;
  }
  return constants;
}

/**
 * Every named interface, object type alias and class in a file, with its bases, decorators, fields, methods and the
 * string values it keeps; an interface or a type alias is marked typeOnly, since it is no value when the code runs,
 * and a class with a decorator constructorUnknown, since a class decorator may give back a class with another
 * constructor.
 * @param {ts.SourceFile} root
 * @returns {import('../core').Declaration[]}
 */
function declarations(root) {
  const found = [];
  const visit = (node) => {
    const fields = node.name ? declaredFields(node) : null;
    if (fields) {
      const bases = (node.heritageClauses || []).flatMap((clause) => clause.types.map((type) => type.getText()));
      const marks = decoratorsOf(node);
      found.push({ name: node.name.text, fields, bases, marks, methods: declaredMethods(node), constants: declaredConstants(node), start: node.getStart(), ...(ts.isClassDeclaration(node) ? {} : { typeOnly: true }), ...(marks.length ? { constructorUnknown: true } : {}) });
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/**
 * The module a require('x') call brings in, or the field read from one, like y in require('x').y.
 * @param {ts.Node|undefined} node
 * @returns {{spec: string, member: string|null}|null}
 */
function requiredModule(node) {
  const expr = node && unwrap(node);
  if (expr && ts.isPropertyAccessExpression(expr)) {
    const inner = requiredModule(expr.expression);
    return inner && !inner.member ? { spec: inner.spec, member: expr.name.text } : null;
  }
  const required = expr && ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'require';
  return required && expr.arguments.length === 1 && ts.isStringLiteralLike(expr.arguments[0]) ? { spec: expr.arguments[0].text, member: null } : null;
}

/**
 * The name a call a value is set from starts with, awaited or not, like superagentPromise for
 * superagentPromise(agent) or express for express.Router(); null for any other value.
 * @param {ts.Node|undefined} node
 * @returns {string|null}
 */
function callRoot(node) {
  let expr = node && unwrap(node);
  if (expr && ts.isAwaitExpression(expr)) expr = unwrap(expr.expression);
  if (!expr || !ts.isCallExpression(expr)) return null;
  let callee = unwrap(expr.expression);
  while (callee && (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee))) callee = unwrap(callee.expression);
  return callee && ts.isIdentifier(callee) ? callee.text : null;
}

/**
 * A module as a binding names it: a package as written, a Node built-in without its node: prefix, so 'node:fs' is
 * fs, or a relative path read from the file's folder, without its extension or a trailing /index, so '../db' in
 * server/repos/orders.js is server/db.
 * @param {string} spec
 * @param {string} file repo-relative path
 * @returns {string}
 */
function modulePath(spec, file) {
  if (!/^\.\.?(\/|$)/.test(spec)) return spec.replace(/^node:/, '');
  return moduleOf(path.posix.join(path.posix.dirname(file), spec));
}

/**
 * The module other files import a file's top-level names from, as a binding names it: its path without the extension
 * or a trailing /index, so server/db/index.ts is server/db.
 * @param {string} file repo-relative path
 * @returns {string}
 */
function moduleOf(file) {
  return file.replace(/\.(m|c)?[jt]sx?$/, '').replace(/\/index$/, '');
}

/**
 * The name a statement exports as the module's default, as in `export default pool`, `export = pool` or
 * `module.exports = pool`, or null.
 * @param {ts.Statement} statement
 * @returns {string|null}
 */
function defaultExport(statement) {
  if (ts.isExportAssignment(statement)) return ts.isIdentifier(statement.expression) ? statement.expression.text : null;
  if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) return null;
  const { left, operatorToken, right } = statement.expression;
  const exports = ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === 'module' && left.name.text === 'exports';
  return exports && operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(right) ? right.text : null;
}

/**
 * The binding of a module-level variable the file defines with no string value: the type it evidently has, or else
 * the name the call it is set from starts with, and the shape of the literal object it is set to, whether or not that
 * object has a type, like the fields of `const initialState: OrdersState = { items: [], status: 'idle' }`, and where
 * the value it is set to is written.
 * @param {ts.VariableDeclaration} declaration one whose name is a plain identifier
 * @returns {import('../core').Binding}
 */
function definedBinding(declaration) {
  const binding = { name: declaration.name.text, module: null, member: null };
  if (declaration.initializer) binding.at = [declaration.initializer.pos, declaration.initializer.end];
  const type = typeOf(declaration);
  const from = type ? null : callRoot(declaration.initializer);
  const shape = literalShape(declaration);
  if (type) binding.type = type;
  if (from) binding.from = from;
  if (shape) binding.shape = shape;
  return binding;
}

/**
 * The names a file binds at its top level: each import or require, and each name it exports again from another module
 * (`export { default as User } from "./User"`), with the module it comes from and the name
 * imported from it, and each module-level variable, function, class and enum, with neither, and with the parts of
 * the string a variable is set to, or else the type it evidently has or the name the call it is set from starts with,
 * along with the shape of the literal object it is set to and where that value is written. A default or namespace import binds the module itself. The name the file exports as its default is marked.
 * @param {ts.SourceFile} root
 * @param {string} file repo-relative path
 * @returns {import('../core').Binding[]}
 */
function bindings(root, file) {
  const found = [];
  const add = (name, spec, member) => found.push({ name, module: spec === null ? null : modulePath(spec, file), member });
  const defaults = new Set(root.statements.map(defaultExport).filter(Boolean));
  for (const statement of root.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const spec = statement.moduleSpecifier.text;
      const { name, namedBindings } = statement.importClause;
      if (name) add(name.text, spec, null);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) add(namedBindings.name.text, spec, null);
      if (namedBindings && ts.isNamedImports(namedBindings)) namedBindings.elements.forEach((item) => add(item.name.text, spec, (item.propertyName || item.name).text));
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      statement.exportClause.elements.forEach((item) => add(item.name.text, statement.moduleSpecifier.text, (item.propertyName || item.name).text));
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) && ts.isStringLiteralLike(statement.moduleReference.expression)) {
      add(statement.name.text, statement.moduleReference.expression.text, null);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const required = requiredModule(declaration.initializer);
        const parts = required ? null : stringParts(declaration);
        if (required && ts.isIdentifier(declaration.name)) add(declaration.name.text, required.spec, required.member);
        else if (required && !required.member && ts.isObjectBindingPattern(declaration.name)) {
          declaration.name.elements.forEach((item) => (ts.isIdentifier(item.name) ? add(item.name.text, required.spec, item.propertyName ? propertyName(item.propertyName) : item.name.text) : bindingNames(item.name).forEach((each) => add(each, null, null))));
        } else if (parts) found.push({ name: declaration.name.text, module: null, member: null, parts });
        else if (ts.isIdentifier(declaration.name) && (typeOf(declaration) || callRoot(declaration.initializer) || literalShape(declaration))) found.push(definedBinding(declaration));
        else bindingNames(declaration.name).forEach((each) => add(each, null, null));
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) add(statement.name.text, null, null);
  }
  return found.map((binding) => (defaults.has(binding.name) ? { ...binding, default: true } : binding));
}

/**
 * The file a module specifier points at, or null for a package. A specifier that starts with an alias, like @/lib/db,
 * is read from src/ at the repo root, or, when no file is there, from the one src/ folder deeper down that holds it.
 * A specifier that starts with any other path alias the project's compiler settings may name, like ~/hooks/x or
 * @server/models/user, is read as the folder its alias names, like server/models/user, or else, for ~ or a path of two
 * or more parts after the alias, as the one file of the codebase whose path ends with that path, like app/hooks/x, or,
 * of several, the one that shares the most leading folders with the importing file, like app/models/base/Model for
 * ~/models/base/Model imported in app/models/User.ts beside server/models/base/Model.ts; a
 * package name, like @scope/package, names no file and stays a package.
 * @param {string} fromFile repo-relative path of the importing file
 * @param {string} spec
 * @param {Set<string>} files
 * @returns {string|null}
 */
function resolveModule(fromFile, spec, files) {
  const alias = ALIASES.find(([prefix]) => spec.startsWith(prefix));
  const named = /^(~|@[\w.-]+)\/(.+)$/.exec(spec);
  const exact = (base) => MODULE_SUFFIXES.map((suffix) => base + suffix).find((candidate) => files.has(candidate));
  const shared = (file) => {
    const [mine, theirs] = [fromFile, file].map((item) => item.split('/').slice(0, -1));
    let count = 0;
    while (count < mine.length && mine[count] === theirs[count]) count += 1;
    return count;
  };
  const nested = (base) => {
    const list = [...files].filter((file) => MODULE_SUFFIXES.some((suffix) => file.endsWith(`/${base}${suffix}`)));
    const most = Math.max(0, ...list.map(shared));
    const kept = list.length > 1 ? list.filter((file) => shared(file) === most) : list;
    return kept.length === 1 ? kept[0] : null;
  };
  if (spec.startsWith('.')) return exact(path.posix.join(path.posix.dirname(fromFile), spec)) || null;
  if (alias) {
    const base = alias[1] + spec.slice(alias[0].length);
    const found = exact(base) || nested(base);
    if (found) return found;
  }
  if (!named) return null;
  return exact(`${named[1].replace(/^[~@]/, '')}/${named[2]}`) || (named[1] === '~' || named[2].includes('/') ? nested(named[2]) : null);
}

/**
 * The function a declaration holds, looking through wrappers like memo(...) and forwardRef(...).
 * @param {ts.Node|undefined} node
 * @returns {ts.Node|null}
 */
function functionOf(node) {
  if (!node) return null;
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) return node;
  if (ts.isCallExpression(node)) return node.arguments.map(functionOf).find(Boolean) || null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return functionOf(node.expression);
  return null;
}

/**
 * The functions an object literal holds as members, like list in { list() {...} } or { list: (page) => ... }, by
 * where each starts, and the members that name a value of the file, like list in { list }.
 * @param {string} owner the name the object is known by
 * @param {ts.Node|undefined} node
 * @returns {{owner: string, name: string, start?: number, local?: string}[]}
 */
function objectMembers(owner, node) {
  const object = node && unwrap(node);
  if (!object || !ts.isObjectLiteralExpression(object)) return [];
  return object.properties.flatMap((property) => {
    if (ts.isShorthandPropertyAssignment(property)) return [{ owner, name: property.name.text, local: property.name.text }];
    const held = ts.isMethodDeclaration(property) ? property : ts.isPropertyAssignment(property) ? functionOf(property.initializer) : null;
    if (held && property.name) return [{ owner, name: propertyName(property.name), start: held.getStart() }];
    const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : null;
    return value && ts.isIdentifier(value) && property.name ? [{ owner, name: propertyName(property.name), local: value.text }] : [];
  });
}

/**
 * What a CommonJS export statement adds: module.exports = name, module.exports = { a, b: c, d() {} },
 * module.exports = function () {}, module.exports = new OrderRepo(), and exports.a = ... or module.exports.a = ....
 * A function it exports, or a value whose type is written, like the object `new OrderRepo()` builds, is a declaration
 * named by what it is assigned to, like module.exports.d or exports.a, with where the function starts or the type.
 * @param {ts.Statement} statement
 * @param {import('../core').ModuleFacts} facts filled in place
 */
function commonExports(statement, facts) {
  if (!ts.isExpressionStatement(statement) || !isAssignment(statement.expression) || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
  const { left, right } = statement.expression;
  const target = left.getText().replace(/\s+/g, '');
  const value = unwrap(right);
  const held = functionOf(value);
  const type = held ? null : typeOf(value);
  const decl = held ? { name: target, start: held.getStart() } : { name: target, type };
  if (target === 'module.exports') {
    if (ts.isIdentifier(value)) facts.exports.push({ name: 'default', local: value.text, commonjs: true });
    else if (held || type) {
      facts.decls.push(decl);
      facts.exports.push({ name: 'default', local: target, commonjs: true });
    }
    for (const member of objectMembers(target, value)) {
      if (member.local) facts.exports.push({ name: member.name, local: member.local, commonjs: true });
      else {
        facts.decls.push({ name: `${target}.${member.name}`, start: member.start });
        facts.exports.push({ name: member.name, local: `${target}.${member.name}`, commonjs: true });
      }
    }
    return;
  }
  const named = target.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/);
  if (!named) return;
  if (ts.isIdentifier(value)) facts.exports.push({ name: named[1], local: value.text, commonjs: true });
  else if (held || type) {
    facts.decls.push(decl);
    facts.exports.push({ name: named[1], local: target, commonjs: true });
  }
}

/**
 * The module facts of a file: what it imports, ES and CommonJS alike, what it exports and re-exports, its top-level
 * declarations with where the function each one holds starts, the type of a value exported as written, like the class
 * in `export default new OrderRepo()`, and the functions of its top-level objects. Modules are
 * the specifiers as written; imports and exports CommonJS gives are marked.
 * @param {ts.SourceFile} root
 * @returns {import('../core').ModuleFacts}
 */
function imports(root) {
  const facts = { imports: [], exports: [], stars: [], decls: [], members: [] };
  const exported = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
  const isDefault = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default) !== 0;
  for (const statement of root.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const module = statement.moduleSpecifier.text;
      const { name, namedBindings } = statement.importClause;
      if (name) facts.imports.push({ name: name.text, module, member: 'default' });
      if (namedBindings && ts.isNamespaceImport(namedBindings)) facts.imports.push({ name: namedBindings.name.text, module, member: '*' });
      if (namedBindings && ts.isNamedImports(namedBindings)) namedBindings.elements.forEach((item) => facts.imports.push({ name: item.name.text, module, member: (item.propertyName || item.name).text }));
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) && ts.isStringLiteralLike(statement.moduleReference.expression)) {
      facts.imports.push({ name: statement.name.text, module: statement.moduleReference.expression.text, member: '*', commonjs: true });
    } else if (ts.isExportDeclaration(statement)) {
      const module = statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      const clause = statement.exportClause;
      if (!clause && module) facts.stars.push(module);
      else if (clause && ts.isNamespaceExport(clause)) facts.exports.push({ name: clause.name.text, module, member: '*' });
      else if (clause) {
        for (const element of clause.elements) {
          const local = (element.propertyName || element.name).text;
          facts.exports.push(module ? { name: element.name.text, module, member: local } : { name: element.name.text, local });
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      if (ts.isIdentifier(statement.expression)) facts.exports.push({ name: 'default', local: statement.expression.text });
      else {
        const held = functionOf(statement.expression);
        const type = held ? null : typeOf(statement.expression);
        facts.decls.push({ name: 'default', ...(held ? { start: held.getStart() } : {}), ...(type ? { type } : {}) });
        facts.members.push(...objectMembers('default', statement.expression));
        facts.exports.push({ name: 'default', local: 'default' });
      }
    } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      const name = statement.name ? statement.name.text : 'default';
      facts.decls.push({ name, ...(ts.isFunctionDeclaration(statement) && statement.body ? { start: statement.getStart() } : {}) });
      if (exported(statement)) facts.exports.push({ name: isDefault(statement) ? 'default' : name, local: name });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const required = requiredModule(declaration.initializer);
        if (required && ts.isObjectBindingPattern(declaration.name) && !required.member) {
          declaration.name.elements.filter((item) => ts.isIdentifier(item.name)).forEach((item) => facts.imports.push({ name: item.name.text, module: required.spec, member: item.propertyName ? propertyName(item.propertyName) : item.name.text, commonjs: true }));
        }
        if (!ts.isIdentifier(declaration.name)) continue;
        const name = declaration.name.text;
        if (exported(statement)) facts.exports.push({ name, local: name });
        if (required) {
          facts.imports.push({ name, module: required.spec, member: required.member || '*', commonjs: true });
          continue;
        }
        const held = functionOf(declaration.initializer);
        facts.decls.push({ name, ...(held ? { start: held.getStart() } : {}) });
        facts.members.push(...objectMembers(name, declaration.initializer));
      }
    } else commonExports(statement, facts);
  }
  return facts;
}

/**
 * A file's module facts with each module read as the file it points at: its declarations, its imports by name, its
 * exports by name and the files it re-exports whole. A module that is a package, or that no file is, is left out.
 * @param {string} file repo-relative path
 * @param {import('../core').ModuleFacts} facts
 * @param {Set<string>} files
 * @param {boolean} [commonjs] whether to read CommonJS imports and exports too
 * @returns {{file: string, decls: Map<string, {name: string, start?: number, type?: string}>, imports: Map<string,
 *   {from: string, name: string}>, exports: Map<string, object>, stars: string[]}}
 */
function moduleTable(file, facts, files, commonjs = true) {
  const kept = (item) => commonjs || !item.commonjs;
  const from = (spec) => resolveModule(file, spec, files);
  const table = { file, decls: new Map(facts.decls.map((decl) => [decl.name, decl])), imports: new Map(), exports: new Map(), stars: [] };
  for (const item of facts.imports.filter(kept)) {
    const source = from(item.module);
    if (source) table.imports.set(item.name, { from: source, name: item.member });
  }
  for (const item of facts.exports.filter(kept)) {
    const source = item.module ? from(item.module) : null;
    if (!item.module) table.exports.set(item.name, { local: item.local });
    else if (source) table.exports.set(item.name, item.member === '*' ? { namespace: source } : { from: source, name: item.member });
  }
  for (const spec of facts.stars) {
    const source = from(spec);
    if (source) table.stars.push(source);
  }
  return table;
}

/**
 * Follows imports and re-exports to the declaration a name in a file stands for.
 * @param {Map<string, object>} modules module tables by file
 * @param {string} file
 * @param {string} name
 * @param {Set<string>} [seen]
 * @returns {{file: string, name: string}|{namespace: string}|null}
 */
function resolveExport(modules, file, name, seen = new Set()) {
  const module = modules.get(file);
  const key = `${file}#${name}`;
  if (!module || seen.has(key)) return null;
  seen.add(key);
  const entry = module.exports.get(name);
  if (entry && entry.namespace) return { namespace: entry.namespace };
  if (entry && entry.from) return resolveExport(modules, entry.from, entry.name, seen);
  if (entry) return resolveLocal(modules, file, entry.local, seen);
  for (const star of module.stars) {
    const found = resolveExport(modules, star, name, seen);
    if (found) return found;
  }
  return null;
}

/**
 * The declaration a name used at the top level of a file stands for.
 * @param {Map<string, object>} modules module tables by file
 * @param {string} file
 * @param {string} name
 * @param {Set<string>} [seen]
 * @returns {{file: string, name: string}|{namespace: string}|null}
 */
function resolveLocal(modules, file, name, seen = new Set()) {
  const module = modules.get(file);
  if (!module) return null;
  if (module.decls.has(name)) return { file, name };
  const imported = module.imports.get(name);
  if (!imported) return null;
  if (imported.name === '*') return { namespace: imported.from };
  return resolveExport(modules, imported.from, imported.name, seen);
}

/**
 * The call or constructor call a node is an argument of, directly or spread, with its position, or null.
 * @param {ts.Node} node
 * @returns {{call: ts.CallExpression|ts.NewExpression, index: number}|null}
 */
function argumentOf(node) {
  const { parent, child } = outerOf(node);
  if (parent && ts.isSpreadElement(parent)) return argumentOf(parent);
  if (!parent || !(ts.isCallExpression(parent) || ts.isNewExpression(parent)) || !parent.arguments) return null;
  const index = parent.arguments.indexOf(child);
  return index === -1 ? null : { call: parent, index };
}

/**
 * The field a read of a variable reads or writes, with the field read from that field, like body in ctx.request.body,
 * or the call it is the receiver or an argument of, and whether the read goes on only when the variable holds a value,
 * like team?.name.
 * @param {ts.Identifier} node
 * @returns {{field?: string, subfield?: string, call?: object, nullSafe?: true}}
 */
function describeUse(node) {
  const { parent, child } = outerOf(node);
  if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === child) {
    const holder = parent.parent;
    const safe = parent.questionDotToken ? { nullSafe: true } : {};
    if (holder && ts.isCallExpression(holder) && holder.expression === parent) return { call: { ...describeCall(holder), argIndex: -1 }, ...safe };
    const next = holder && ts.isPropertyAccessExpression(holder) && holder.expression === parent ? holder.name.text : null;
    return next ? { field: parent.name.text, subfield: next, ...safe } : { field: parent.name.text, ...safe };
  }
  const found = argumentOf(node);
  return found ? { call: { ...describeCall(found.call), argIndex: found.index } } : {};
}

/**
 * The details of a definition: the span of its value, the declaring node, the annotated type, and whether the value
 * is this, the object the function runs on.
 * @param {ts.Node} node the declaring node
 * @param {ts.Node|undefined} value
 * @param {ts.TypeNode|undefined} type
 * @returns {{node: ts.Node, span?: [number, number], type?: string, self?: boolean}}
 */
function defDetails(node, value, type) {
  const details = { node };
  if (value) details.span = [value.pos, value.end];
  if (type) details.type = type.getText();
  if (value && factKind(value) === 'self') details.self = true;
  return details;
}

/**
 * How an expression that reads a variable is used, for the data-flow fingerprint.
 * @param {ts.Node} node
 * @returns {string}
 */
function useKind(node) {
  const { parent, child } = outerOf(node);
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
 * @param {import('../core').FlowEventOptions} [options]
 * @returns {Map<string, import('../core').FlowEvent[]>}
 */
function flowEvents(fn, options = {}) {
  const events = new Map();
  const record = (name, pos, kind, what, details) => {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push(options.details && details ? { pos, kind, what, ...details() } : { pos, kind, what });
  };
  const declare = (bindingName, pos, what, details) => bindingNames(bindingName).forEach((name) => record(name, pos, 'def', what, details));

  const visit = (node) => {
    if (node.dryCheckIgnored && node.dryCheckIgnored.duplication && !options.includeIgnored) return;
    if (ts.isParameter(node)) declare(node.name, node.pos, 'param', () => defDetails(node, node.initializer, node.type));
    else if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const loop = list && list.parent;
      let what = 'declare';
      let value = node.initializer;
      if (ts.isCatchClause(node.parent)) what = 'error';
      else if (loop && ts.isForOfStatement(loop)) {
        what = 'element';
        value = loop.expression;
      } else if (loop && ts.isForInStatement(loop)) {
        what = 'key';
        value = loop.expression;
      } else if (node.initializer) what = ts.isIdentifier(node.name) ? valueKind(node.initializer) : `unpack:${valueKind(node.initializer)}`;
      declare(node.name, node.pos, what, () => ({ ...defDetails(node, value, node.type), ...(what === 'element' && !ts.isIdentifier(node.name) ? { unpacked: true } : {}) }));
    } else if (isAssignment(node) && ts.isIdentifier(unwrap(node.left))) {
      const op = node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? valueKind(node.right) : `update:${ts.tokenToString(node.operatorToken.kind)}`;
      record(unwrap(node.left).text, node.right.pos, 'def', op, () => defDetails(node, node.right, undefined));
    } else if (ts.isIdentifier(node) && !isNotARead(node)) {
      const parent = node.parent;
      const plainWrite = isAssignment(parent) && unwrap(parent.left) === node;
      if (!plainWrite) record(node.text, node.pos, 'use', useKind(node), options.details && (() => ({ node, ...describeUse(node) })));
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn, visit);
  return events;
}

/**
 * How a branch leaves: the exit of its last statement, looking into blocks.
 * @param {ts.Statement|undefined} branch
 * @returns {string|null}
 */
function branchExit(branch) {
  let last = branch;
  while (last && ts.isBlock(last)) last = last.statements[last.statements.length - 1];
  if (!last) return null;
  if (ts.isThrowStatement(last)) return 'throw';
  if (ts.isReturnStatement(last)) return 'return';
  if (ts.isBreakStatement(last)) return 'break';
  return ts.isContinueStatement(last) ? 'continue' : null;
}

/**
 * What a catch clause does: 'empty', 'rethrow', 'return' or 'other'.
 * @param {ts.CatchClause} clause
 * @returns {string}
 */
function catchKind(clause) {
  if (!clause.block.statements.length) return 'empty';
  const exit = branchExit(clause.block);
  if (exit === 'throw') return 'rethrow';
  return exit === 'return' ? 'return' : 'other';
}

/**
 * The parameter-like name a condition tests and whether the condition holds when that name is truthy: a name alone,
 * a negated test, or a name compared with a true, false, null or undefined literal.
 * @param {ts.Expression} test
 * @returns {{name: string, truthy: boolean}|null}
 */
function paramTest(test) {
  const node = unwrap(test);
  if (ts.isIdentifier(node)) return { name: node.text, truthy: true };
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = paramTest(node.operand);
    return inner && { name: inner.name, truthy: !inner.truthy };
  }
  const equal = ts.isBinaryExpression(node) ? EQUALITY.get(node.operatorToken.kind) : undefined;
  if (equal === undefined) return null;
  const sides = [unwrap(node.left), unwrap(node.right)];
  const name = sides.find((side) => ts.isIdentifier(side) && side.text !== 'undefined');
  const literal = sides.find((side) => side !== name && literalOf(side));
  if (!name || !literal || !['bool', 'null'].includes(literalOf(literal).kind)) return null;
  return { name: name.text, truthy: (literal.kind === ts.SyntaxKind.TrueKeyword) === equal };
}

/**
 * The function a name stands for where a call is written: the nearest function declared by that name, or the function
 * a variable of that name is bound to, in a block or file around the call.
 * @param {ts.Node} at
 * @param {string} name
 * @returns {ts.Node|null}
 */
function localFunction(at, name) {
  for (let holder = at.parent; holder; holder = holder.parent) {
    if (!ts.isBlock(holder) && !ts.isSourceFile(holder)) continue;
    for (const statement of holder.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.name.text === name) return statement;
      if (!ts.isVariableStatement(statement)) continue;
      const found = statement.declarationList.declarations.find((item) => ts.isIdentifier(item.name) && item.name.text === name && item.initializer);
      const value = found ? unwrap(found.initializer) : null;
      if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) return value;
    }
  }
  return null;
}

/**
 * The code a transaction call runs inside: the function it is given, written in place or by the name of one declared
 * around the call, or the rest of the block when its result is kept in a variable.
 * @param {ts.CallExpression} call
 * @returns {{start: number, end: number}|null}
 */
function transactionScope(call) {
  const args = call.arguments.map(unwrap);
  const body = args.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) || args.filter(ts.isIdentifier).map((arg) => localFunction(call, arg.text)).find(Boolean);
  if (body) return { start: body.pos, end: body.end };
  let { parent } = outerOf(call);
  while (parent && ts.isAwaitExpression(parent)) parent = outerOf(parent).parent;
  const statement = parent && ts.isVariableDeclaration(parent) && parent.parent && parent.parent.parent;
  if (!statement || !ts.isVariableStatement(statement)) return null;
  return { start: statement.pos, end: statement.parent ? statement.parent.end : statement.end };
}

/**
 * Decorators on a node, as written.
 * @param {ts.Node} node
 * @returns {string[]}
 */
function decoratorsOf(node) {
  return ((ts.canHaveDecorators(node) && ts.getDecorators(node)) || []).map((decorator) => decorator.getText());
}

/**
 * What kind of value a call argument is, as valueKind tells, with undefined read as the literal it stands for.
 * @param {ts.Node} node the argument, with parentheses, casts and non-null assertions taken off
 * @returns {string}
 */
function argumentKind(node) {
  return node && literalOf(node) ? 'literal' : valueKind(node);
}

const CALL_READER = { describeCall, useKind, describeUse, start: (node) => node.pos, end: (node) => node.end, text: (node) => node.getText(), valueKind: argumentKind, typeOf, literalShape, stringParts, loadedModule: requiredModule };

/**
 * The fact of a call or `new`: what it is, what its arguments are and where its result goes; null for any other node.
 * @param {ts.Node} node
 * @returns {import('../core').CallFact|null}
 */
function callFactOf(node) {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return null;
  const args = (node.arguments || []).map((arg, index) => ({ node: unwrap(arg), index }));
  return callFact(node, args, resultOf(node), CALL_READER);
}

/**
 * Whether a node is the function a call calls, like this.load in this.load().
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isCallee(node) {
  const { parent, child } = outerOf(node);
  return Boolean(parent) && ts.isCallExpression(parent) && parent.expression === child;
}

/**
 * Whether a node is the left side of an assignment.
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isAssigned(node) {
  const { parent, child } = outerOf(node);
  return Boolean(parent) && isAssignment(parent) && parent.left === child;
}

/**
 * The component and prop a value put into markup is handed to: the tag of the element whose attribute it is, when the
 * tag names a component rather than an element, like OrderList for <OrderList orders={orders} />, and the attribute's
 * name, or null for a spread of all props. Nothing for a value that is a child or an attribute of a plain element.
 * @param {ts.JsxExpression|ts.JsxSpreadAttribute} node
 * @returns {{tag?: string, prop?: string|null}}
 */
function componentProp(node) {
  const attribute = ts.isJsxSpreadAttribute(node) ? node : node.parent;
  const element = attribute && (ts.isJsxAttribute(attribute) || ts.isJsxSpreadAttribute(attribute)) && attribute.parent ? attribute.parent.parent : null;
  const tag = element && (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) ? element.tagName.getText() : null;
  if (!tag || !/^[A-Z]|\./.test(tag)) return {};
  return { tag, prop: ts.isJsxAttribute(attribute) ? attribute.name.getText() : null };
}

/**
 * The site a node is, if the syntax alone shows what is done to a value there.
 * @param {ts.Node} node
 * @returns {import('../core').FlowSite|null}
 */
function siteOf(node) {
  if (ts.isObjectLiteralExpression(node)) return { kind: 'object', start: node.pos, end: node.end };
  if (ts.isSpreadAssignment(node) || (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent))) return { kind: 'spread', start: node.expression.pos, end: node.expression.end };
  if ((ts.isJsxExpression(node) && node.expression) || ts.isJsxSpreadAttribute(node)) return { kind: 'ui', start: node.pos, end: node.end, ...componentProp(node) };
  if (ts.isThrowStatement(node) && node.expression) return { kind: 'throw', start: node.expression.pos, end: node.expression.end };
  if (isAssignment(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const left = unwrap(node.left);
    if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) return { kind: 'write', target: left.getText(), start: node.right.pos, end: node.right.end };
  }
  if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword && !isCallee(node) && !isAssigned(node)) return { kind: 'member', target: node.getText(), start: node.pos, end: node.end };
  if (ts.isPropertyAccessExpression(node) && !isCallee(node) && !isAssigned(node) && isCallResult(node.expression)) return { kind: 'field', target: node.name.text, start: node.pos, end: node.end };
  return null;
}

/**
 * Whether an expression is the result of a call, awaited or not, like http.get(url) in (await http.get(url)).data.
 * @param {ts.Expression} node
 * @returns {boolean}
 */
function isCallResult(node) {
  const inner = unwrap(node);
  return ts.isCallExpression(ts.isAwaitExpression(inner) ? unwrap(inner.expression) : inner);
}

/**
 * Whether a node is the value a function returns: the expression of a return statement or the body of an arrow
 * function.
 * @param {ts.Node} node
 * @returns {boolean}
 */
function isReturned(node) {
  const { parent, child } = outerOf(node);
  return Boolean(parent) && (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === child));
}

/**
 * The guards, error handlers, transaction scopes, returns, sites, parameters and decorators of a function. A returned
 * choice, like `return user ? res.json(user) : res.status(404).end()`, is a guard when only one branch reads what its
 * test reads: the other branch is the way out. Any other choice, like `user ? user.name : ''`, is a guard whose branches
 * go on.
 * @param {ts.Node} fn
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn) {
  const typed = TYPED_KINDS.has(SCRIPT_KINDS[path.extname(fn.getSourceFile().fileName)]);
  const all = fn.parameters.map((param) => ({
    name: ts.isIdentifier(param.name) ? param.name.text : param.name.getText(),
    type: param.type ? param.type.getText() : null,
    attrs: decoratorsOf(param),
    default: param.initializer ? param.initializer.getText() : null,
    optional: !typed || Boolean(param.initializer || param.questionToken),
    variadic: Boolean(param.dotDotDotToken),
  }));
  const self = all.length && all[0].name === 'this' ? all[0] : null;
  const params = self ? all.slice(1) : all;
  const found = argumentOf(fn);
  const facts = { guards: [], tries: [], scopes: [], returns: [], calls: [], sites: [], params, receiver: self && { name: self.name, type: self.type }, attachments: decoratorsOf(fn), registration: found ? { ...describeCall(found.call), argIndex: found.index } : null };
  const names = (expression) => {
    const seen = new Set();
    const visit = (node) => {
      if (ts.isIdentifier(node) && !isNotARead(node)) seen.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(expression);
    return [...seen];
  };
  const guard = (node, test, exits, runsWhen) => {
    const subject = paramTest(test);
    const index = subject ? params.findIndex((param) => param.name === subject.name) : -1;
    facts.guards.push({ pos: node.pos, end: node.end, test: [test.pos, test.end], kind: testKind(test.getText(), TESTS), nulls: nullNames(test.getText(), TESTS), tests: names(test), values: valueRanges(test.getFullText(), test.pos), binds: false, exits, conditionalOnParam: index === -1 ? null : index, paramTruthy: index === -1 ? null : subject.truthy === runsWhen, node });
  };
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) facts.returns.push({ pos: fn.body.pos, end: fn.body.end, what: factKind(fn.body), node: fn.body });
  const visit = (node, own) => {
    const call = callFactOf(node);
    if (call) facts.calls.push(call);
    const site = siteOf(node);
    if (site) facts.sites.push(site);
    if (ts.isIfStatement(node)) {
      guard(node, node.expression, branchExit(node.thenStatement), true);
    } else if (ts.isConditionalExpression(node) && isReturned(node)) {
      const tested = new Set(names(node.condition));
      const [whenTrue, whenFalse] = [node.whenTrue, node.whenFalse].map((branch) => names(branch).some((name) => tested.has(name)));
      if (whenTrue !== whenFalse) guard(node, node.condition, 'return', !whenTrue);
    } else if (ts.isConditionalExpression(node)) {
      guard(node, node.condition, null, true);
    } else if (ts.isTryStatement(node)) {
      const clause = node.catchClause;
      const declared = clause && clause.variableDeclaration && clause.variableDeclaration.type;
      const handlers = clause ? [{ type: declared ? declared.getText() : null, kind: catchKind(clause) }] : [];
      facts.tries.push({ start: node.tryBlock.pos, end: node.tryBlock.end, handles: handlers.length > 0, catchKind: handlers.length ? handlers[0].kind : 'none', handlers, node });
    } else if (ts.isReturnStatement(node) && own) {
      facts.returns.push({ pos: (node.expression || node).pos, end: (node.expression || node).end, what: factKind(node.expression), node: node.expression || node });
    } else if (ts.isCallExpression(node) && TRANSACTION_CALL.test(calledName(node.expression))) {
      const scope = transactionScope(node);
      if (scope) facts.scopes.push({ ...scope, kind: 'transaction', call: describeCall(node) });
    }
    ts.forEachChild(node, (child) => visit(child, own && !isFunctionUnit(child)));
  };
  ts.forEachChild(fn, (child) => visit(child, !isFunctionUnit(child)));
  return facts;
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
  tests: /(^|\/)(__tests__|__mocks__|tests?|e2e)\/|(^|\/)src\/testing\/|^testing\/|\.(test|spec)\.[cm]?[jt]sx?$/,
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
  flowFacts,
  describeCall,
  callFact: callFactOf,
  callable: isFunctionUnit,
  typeOf,
  declarations,
  bindings,
  moduleOf,
  imports,
  resolveModule,
  scope: { kind: 'exports', separator: '.', globals: true },
  moduleTable,
  resolveExport,
  resolveLocal,
  functionOf,
  literalShape,
  stringParts,
  vocab: VOCAB,
  codeLines,
  lines: (node, text) => codeLines(text.slice(node.getStart(), node.end)),
};
