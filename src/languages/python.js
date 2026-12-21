const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, catchKind, tryFact, paramTest, countCode, holder, pathOf } = require('./treesitter');
const { TRANSACTION_CALL } = require('../core');

const KNOWN = new Set([
  'len', 'range', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'reversed', 'sum', 'min', 'max', 'any', 'all',
  'abs', 'round', 'list', 'dict', 'set', 'frozenset', 'tuple', 'str', 'int', 'float', 'bool', 'bytes', 'type',
  'isinstance', 'issubclass', 'getattr', 'setattr', 'hasattr', 'delattr', 'print', 'open', 'iter', 'next', 'repr',
  'super', 'self', 'cls', 'append', 'extend', 'insert', 'pop', 'remove', 'clear', 'copy', 'sort', 'count', 'index',
  'get', 'items', 'keys', 'values', 'update', 'setdefault', 'add', 'discard', 'union', 'intersection', 'difference',
  'join', 'split', 'rsplit', 'splitlines', 'strip', 'lstrip', 'rstrip', 'replace', 'lower', 'upper', 'title',
  'startswith', 'endswith', 'find', 'format', 'encode', 'decode', 'read', 'write', 'readlines', 'close',
  'loads', 'dumps', 'load', 'dump', 'match', 'search', 'sub', 'findall', 'compile', 'now', 'today', 'strftime',
  'strptime', 'isoformat', 'exists', 'debug', 'info', 'warning', 'error', 'exception',
  'Exception', 'ValueError', 'TypeError', 'KeyError', 'IndexError', 'AttributeError', 'RuntimeError',
  'NotImplementedError', 'StopIteration', 'FileNotFoundError', 'PermissionError', 'OSError',
  'json', 'os', 're', 'math', 'datetime', 'time', 'logging', 'random', 'itertools', 'functools', 'collections',
  'pathlib', 'Path', 'asyncio', 'np', 'pd', 'requests', 'logger', 'log',
]);
const GLOBAL_OBJECTS = new Set(['json', 'os', 're', 'math', 'datetime', 'time', 'logging', 'random', 'itertools', 'functools', 'collections', 'asyncio', 'np', 'pd', 'requests', 'Path']);
const IDENTIFIERS = new Set(['identifier']);
const WRAPPERS = { parenthesized_expression: null };
const NOISE = new Set(['comment', 'decorator', 'type', 'import_statement', 'import_from_statement', 'future_import_statement', 'pass_statement']);
const NOISE_FIELDS = new Set(['return_type', 'type', 'type_parameters']);
const FUNCTIONS = new Set(['function_definition', 'lambda']);
const LOOPS = new Set(['for_statement', 'while_statement']);
const COMPREHENSIONS = new Set(['list_comprehension', 'dictionary_comprehension', 'set_comprehension', 'generator_expression']);
const LITERALS = { string: new Set(['string']), bool: new Set(['true', 'false']), null: new Set(['none']), number: new Set(['integer', 'float']) };
const EXITS = { raise_statement: 'throw', return_statement: 'return', break_statement: 'break', continue_statement: 'continue' };

/**
 * @param {object} node
 * @returns {boolean}
 */
function isDocstring(node) {
  if (node.type !== 'expression_statement' || !node.parent || !['block', 'module'].includes(node.parent.type)) return false;
  const inner = node.namedNodes;
  if (inner.length !== 1 || inner[0].type !== 'string') return false;
  const first = node.parent.namedNodes.find((child) => child.type !== 'comment');
  return first === node;
}

/**
 * Whether an expression is made only of literal values: strings, numbers, and lists or dicts of them.
 * @param {object} node
 * @returns {boolean}
 */
function isLiteral(node) {
  if (['string', 'concatenated_string', 'integer', 'float', 'true', 'false', 'none'].includes(node.type)) return !node.namedNodes.some((child) => child.type === 'interpolation');
  if (['list', 'tuple', 'set', 'dictionary', 'pair', 'unary_operator', 'parenthesized_expression'].includes(node.type)) return node.namedNodes.filter((child) => child.type !== 'comment').every(isLiteral);
  return false;
}

/**
 * Whether a statement at module or class level only sets a constant, like CATEGORY = "Billing" or a list of
 * column names. A row of those is settings rather than code, so it isn't lined up against other rows.
 * @param {object} node
 * @returns {boolean}
 */
function isConstant(node) {
  const owner = node.parent && (node.parent.type === 'module' ? node.parent : node.parent.type === 'block' && node.parent.parent && node.parent.parent.type === 'class_definition' ? node.parent : null);
  if (!owner || node.type !== 'expression_statement') return false;
  const expr = node.namedNodes[0];
  return Boolean(expr) && expr.type === 'assignment' && Boolean(expr.get('right')) && isLiteral(expr.get('right'));
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isNoise(node) {
  return NOISE.has(node.type) || NOISE_FIELDS.has(node.field) || isDocstring(node);
}

/**
 * A short name for what a call does: a known function or method, or a generic call.
 * @param {object} callee
 * @returns {string}
 */
function calleeName(callee) {
  if (!callee) return 'call';
  if (callee.type === 'identifier') return KNOWN.has(callee.text) ? callee.text : 'call';
  if (callee.type === 'attribute') {
    const method = callee.get('attribute');
    const object = callee.get('object');
    const name = method ? method.text : '';
    if (object && object.type === 'identifier' && GLOBAL_OBJECTS.has(object.text)) return `${object.text}.${name}`;
    return KNOWN.has(name) ? name : 'method';
  }
  return 'call';
}

/**
 * The name actually called, for showing in the report.
 * @param {object} callee
 * @returns {string}
 */
function calledName(callee) {
  if (!callee) return 'call';
  if (callee.type === 'identifier') return callee.text;
  if (callee.type === 'attribute') {
    const short = calleeName(callee);
    return short.includes('.') ? short : (callee.get('attribute') || callee).text;
  }
  return 'call';
}

/**
 * @param {object} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function stepOf(node, unwrap) {
  switch (node.type) {
    case 'call': return calleeName(unwrap(node.get('function')));
    case 'await': return 'await';
    case 'return_statement': return 'return';
    case 'yield': return 'yield';
    case 'if_statement': case 'elif_clause': return 'if';
    case 'match_statement': return 'switch';
    case 'try_statement': return 'try';
    case 'raise_statement': return 'throw';
    case 'with_statement': return 'with';
    case 'assignment': return 'assign';
    case 'augmented_assignment': return 'accumulate';
    case 'dictionary': return 'build object';
    case 'list': case 'set': return 'build array';
    case 'conditional_expression': return 'ternary';
    default:
      if (LOOPS.has(node.type)) return 'loop';
      if (COMPREHENSIONS.has(node.type)) return 'comprehension';
      return null;
  }
}

/**
 * What kind of value an expression produces.
 * @param {object} expression
 * @param {Function} unwrap
 * @returns {string}
 */
function valueKind(expression, unwrap) {
  const expr = expression && unwrap(expression);
  if (!expr) return 'none';
  switch (expr.type) {
    case 'await': return `await:${valueKind(expr.namedNodes[0], unwrap)}`;
    case 'call': return `call:${calleeName(unwrap(expr.get('function')))}`;
    case 'dictionary': case 'dictionary_comprehension': return 'object';
    case 'list': case 'tuple': case 'set': case 'list_comprehension': case 'set_comprehension': return 'array';
    case 'attribute': case 'subscript': return 'field';
    case 'binary_operator': case 'boolean_operator': case 'comparison_operator': return `op:${expr.nodes.filter((child) => !child.named).map((child) => child.type).join(' ')}`;
    case 'conditional_expression': return 'choice';
    case 'identifier': return 'copy';
    case 'lambda': return 'function';
    case 'string': return expr.namedNodes.some((child) => child.type === 'interpolation') ? 'template' : 'literal';
    case 'integer': case 'float': case 'true': case 'false': case 'none': return 'literal';
    default: return 'value';
  }
}

/**
 * The identifiers a target of an assignment or loop binds.
 * @param {object} target
 * @returns {object[]}
 */
function targets(target) {
  if (!target) return [];
  if (target.type === 'identifier') return [target];
  if (['pattern_list', 'tuple_pattern', 'list_pattern', 'tuple', 'list', 'list_splat_pattern', 'as_pattern_target'].includes(target.type)) return target.namedNodes.flatMap(targets);
  return [];
}

/**
 * The identifier a parameter binds.
 * @param {object} param
 * @returns {object|null}
 */
function paramName(param) {
  if (param.type === 'identifier') return param;
  return param.get('name') || param.namedNodes.find((child) => child.type === 'identifier') || null;
}

/**
 * Records the variables a node defines, and returns the identifiers that were names rather than reads.
 * @param {object} node
 * @param {Function} record
 * @param {Function} unwrap
 * @returns {object[]}
 */
function define(node, record, unwrap) {
  const bind = (list, what, details) => {
    list.forEach((id) => record(id.text, id.start, 'def', what, details));
    return list;
  };
  switch (node.type) {
    case 'parameters': case 'lambda_parameters':
      return node.namedNodes.flatMap((param) => {
        const name = paramName(param);
        return name ? bind([name], 'param', () => defDetails(param, param.get('value'), param.get('type'))) : [];
      });
    case 'assignment': {
      const left = node.get('left');
      const right = node.get('right');
      if (!right) return [];
      const list = targets(left);
      return bind(list, left && left.type === 'identifier' ? valueKind(right, unwrap) : `unpack:${valueKind(right, unwrap)}`, () => defDetails(node, right, node.get('type')));
    }
    case 'augmented_assignment': {
      const left = node.get('left');
      const op = node.nodes.find((child) => !child.named);
      return left && left.type === 'identifier' ? bind([left], `update:${op ? op.type : '?'}`, () => defDetails(node, node.get('right'), null)) : [];
    }
    case 'named_expression': return bind(targets(node.get('name')), valueKind(node.get('value'), unwrap), () => defDetails(node, node.get('value'), null));
    case 'for_statement': case 'for_in_clause': return bind(targets(node.get('left')), 'element', () => defDetails(node, node.get('right'), null));
    case 'as_pattern': {
      const inExcept = node.parent && node.parent.type === 'except_clause';
      return bind(targets(node.get('alias')), inExcept ? 'error' : 'context', () => defDetails(node, inExcept ? null : node.namedNodes[0], null));
    }
    default: return [];
  }
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isRead(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'attribute' && node.field === 'attribute') return false;
  if (parent.type === 'keyword_argument' && node.field === 'name') return false;
  if (['function_definition', 'class_definition'].includes(parent.type) && node.field === 'name') return false;
  if (['dotted_name', 'aliased_import', 'import_statement', 'import_from_statement', 'global_statement', 'nonlocal_statement', 'decorator', 'type'].includes(parent.type)) return false;
  if (['default_parameter', 'typed_default_parameter', 'typed_parameter', 'list_splat_pattern', 'dictionary_splat_pattern'].includes(parent.type) && parent.parent && ['parameters', 'lambda_parameters'].includes(parent.parent.type) && node.field !== 'value') return false;
  return true;
}

/**
 * How a read of a variable is used.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {string}
 */
function useKind(node, unwrap) {
  const { parent, child } = holder(node, WRAPPERS);
  if (!parent) return 'use';
  switch (parent.type) {
    case 'attribute': {
      if (child.field !== 'object') return 'use';
      const outer = holder(parent, WRAPPERS);
      if (outer.parent && outer.parent.type === 'call' && outer.child.field === 'function') return `receiver:${calleeName(parent)}`;
      if (outer.parent && ['assignment', 'augmented_assignment'].includes(outer.parent.type) && outer.child.field === 'left') return 'write-field';
      return 'read-field';
    }
    case 'subscript': return child.field === 'value' ? 'index-into' : 'index-by';
    case 'call': return child.field === 'function' ? 'invoke' : 'use';
    case 'argument_list': return `arg:${calleeName(parent.parent && unwrap(parent.parent.get('function')))}`;
    case 'keyword_argument': {
      const call = parent.parent && parent.parent.parent;
      return `arg:${calleeName(call && call.type === 'call' ? unwrap(call.get('function')) : null)}`;
    }
    case 'binary_operator': case 'boolean_operator': case 'comparison_operator': return `op:${parent.nodes.filter((c) => !c.named).map((c) => c.type).join(' ')}`;
    case 'not_operator': return 'unary:not';
    case 'unary_operator': return `unary:${(parent.nodes.find((c) => !c.named) || {}).type}`;
    case 'return_statement': return 'return';
    case 'lambda': return child.field === 'body' ? 'return' : 'use';
    case 'if_statement': case 'elif_clause': case 'while_statement': case 'if_clause': return 'condition';
    case 'conditional_expression': return 'choice';
    case 'pair': return 'into-object';
    case 'list': case 'tuple': case 'set': case 'expression_list': return 'into-array';
    case 'list_splat': case 'dictionary_splat': return 'spread';
    case 'interpolation': return 'template';
    case 'await': return 'await';
    case 'for_statement': case 'for_in_clause': return child.field === 'right' ? 'iterate' : 'use';
    case 'assignment': return child.field === 'right' ? 'alias' : 'use';
    case 'raise_statement': return 'throw';
    case 'match_statement': return 'switch';
    case 'yield': return 'yield';
    default: return 'use';
  }
}

/**
 * The arguments of an argument list, without comments.
 * @param {object} list
 * @returns {object[]}
 */
function argumentsOf(list) {
  return list.namedNodes.filter((child) => child.type !== 'comment');
}

/**
 * The call a node is an argument of, directly or unpacked with * or **, with its position and keyword, or null.
 * @param {object} node
 * @returns {{call: object, index: number, keyword?: string}|null}
 */
function argumentOf(node) {
  const { parent, child } = holder(node, WRAPPERS);
  if (!parent) return null;
  if (parent.type === 'list_splat' || parent.type === 'dictionary_splat') return argumentOf(parent);
  if (parent.type === 'argument_list' && parent.parent && parent.parent.type === 'call') return { call: parent.parent, index: argumentsOf(parent).indexOf(child) };
  const list = parent.type === 'keyword_argument' && child.field === 'value' ? parent.parent : null;
  if (!list || list.type !== 'argument_list' || !list.parent || list.parent.type !== 'call') return null;
  return { call: list.parent, index: argumentsOf(list).indexOf(parent), keyword: parent.get('name').text };
}

/**
 * What a call is: its name, receiver, path, literal arguments, and whether it is awaited.
 * @param {object} call
 * @param {Function} unwrap
 * @returns {import('../core').CallDescriptor}
 */
function describeCall(call, unwrap) {
  const callee = unwrap(call.get('function'));
  const list = call.get('arguments');
  const plain = (node) => (node && node.type === 'string' && node.namedNodes.some((child) => child.type === 'interpolation') ? null : node);
  const args = list && list.type === 'argument_list' ? argumentsOf(list).map((arg, index) => (arg.type === 'keyword_argument' ? { node: plain(unwrap(arg.get('value'))), index, keyword: arg.get('name').text } : { node: plain(unwrap(arg)), index })) : [];
  const name = calledName(callee);
  const outer = holder(call, WRAPPERS).parent;
  return {
    name,
    receiver: callee && callee.type === 'attribute' ? callee.get('object').text : null,
    path: callee ? pathOf(callee.text, name) : [name],
    literals: literalArgs(args, LITERALS),
    awaited: Boolean(outer) && outer.type === 'await',
    macro: false,
  };
}

/**
 * The field a read of a variable reads or writes, or the call it is the receiver or an argument of.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {{field?: string, call?: object}}
 */
function describeUse(node, unwrap) {
  const { parent, child } = holder(node, WRAPPERS);
  if (parent && parent.type === 'attribute' && child.field === 'object') {
    const outer = holder(parent, WRAPPERS);
    if (outer.parent && outer.parent.type === 'call' && outer.child.field === 'function') return { call: { ...describeCall(outer.parent, unwrap), argIndex: -1 } };
    return { field: parent.get('attribute').text };
  }
  const call = argumentCall((found) => describeCall(found, unwrap), argumentOf(node));
  return call ? { call } : {};
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function callable(node) {
  return FUNCTIONS.has(node.type) && Boolean(node.get('body'));
}

/**
 * The guards, error handlers, transaction scopes, returns, parameters and decorators of a function.
 * @param {object} fn
 * @param {Function} unwrap
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn, unwrap) {
  const exitOf = (node) => EXITS[node.type] || null;
  const parameters = fn.get('parameters');
  const decorators = fn.parent && fn.parent.type === 'decorated_definition' ? fn.parent.namedNodes.filter((child) => child.type === 'decorator').map((child) => child.text) : [];
  return collectFacts(fn, {
    identifiers: IDENTIFIERS,
    isRead,
    callable,
    params: () => {
      const params = (parameters ? argumentsOf(parameters) : []).map((param) => ({ param, name: paramName(param) })).filter((item) => item.name).map(({ param, name }) => ({
        name: name.text,
        type: param.get('type') ? param.get('type').text : null,
        attrs: [],
        default: param.get('value') ? param.get('value').text : null,
      }));
      const container = decorators.length ? fn.parent.parent : fn.parent;
      const method = fn.type === 'function_definition' && container && container.type === 'block' && container.parent && container.parent.type === 'class_definition';
      const bound = method && !decorators.some((text) => /^@staticmethod\b/.test(text)) && parameters && argumentsOf(parameters)[0];
      if (!bound || !['identifier', 'typed_parameter'].includes(bound.type)) return { params, receiver: null };
      const [receiver, ...rest] = params;
      return { params: rest, receiver: { name: receiver.name, type: receiver.type } };
    },
    attachments: () => decorators,
    registration: () => argumentCall((call) => describeCall(call, unwrap), argumentOf(fn)),
    guardOf: (node) => {
      if (node.type === 'if_statement' || node.type === 'elif_clause') return { test: node.get('condition'), exits: branchExit(node.get('consequence'), exitOf), runsWhen: true };
      return node.type === 'assert_statement' ? { test: node.namedNodes[0], exits: 'throw', runsWhen: false } : null;
    },
    subject: (test) => paramTest(test, unwrap),
    tryOf: (node) => {
      if (node.type !== 'try_statement') return null;
      const handlers = node.namedNodes.filter((child) => child.type === 'except_clause' || child.type === 'except_group_clause').map((handler) => {
        const caught = handler.get('value') || handler.namedNodes.find((child) => child.type !== 'block' && !/comment$/.test(child.type));
        const type = caught && caught.type === 'as_pattern' ? caught.namedNodes[0] : caught;
        return { type: type ? type.text : null, kind: catchKind(handler.namedNodes.find((child) => child.type === 'block'), exitOf) };
      });
      return tryFact(node, node.get('body'), handlers);
    },
    scopeOf: (node) => {
      if (node.type !== 'with_statement') return null;
      const clause = node.namedNodes.find((child) => child.type === 'with_clause');
      for (const item of clause ? clause.namedNodes.filter((child) => child.type === 'with_item') : []) {
        const value = item.get('value');
        const expr = value && unwrap(value.type === 'as_pattern' ? value.namedNodes[0] : value);
        const call = expr && expr.type === 'await' ? unwrap(expr.namedNodes[0]) : expr;
        if (!call || call.type !== 'call') continue;
        const described = describeCall(call, unwrap);
        if (TRANSACTION_CALL.test(described.name)) return { start: node.start, end: node.end, kind: 'transaction', call: described };
      }
      return null;
    },
    returnOf: (node) => {
      if (node.type === 'return_statement') return node.namedNodes[0] || node;
      return node.field === 'body' && node.parent && node.parent.type === 'lambda' ? node : null;
    },
  });
}

/**
 * @param {object} node
 * @returns {object[]|null}
 */
function runOf(node) {
  if (node.parent && isWiring(node.parent)) return null;
  if (node.type === 'module' || node.type === 'block' || node.type === 'dictionary') return node.namedNodes;
  return null;
}

/**
 * The name a function is known by where it is defined.
 * @param {object} fn
 * @returns {string}
 */
function ownName(fn) {
  if (fn.type === 'function_definition') return (fn.get('name') || fn).text;
  const { parent, child } = holder(fn, WRAPPERS);
  if (!parent) return '(lambda)';
  if (parent.type === 'assignment' && child.field === 'right') return parent.get('left').text.slice(0, 40);
  if (parent.type === 'keyword_argument') return parent.get('name').text;
  if (parent.type === 'pair') return parent.get('key').text.slice(0, 40);
  if (parent.type === 'argument_list' && parent.parent && parent.parent.type === 'call') {
    const callee = parent.parent.get('function').text;
    return `(callback to ${callee.length > 40 ? `${callee.slice(0, 37)}...` : callee})`;
  }
  return '(lambda)';
}

/**
 * Whether an __init__ only stores what it was given or sets plain starting values. Those look alike by design
 * and can't be shared, so they are not compared.
 * @param {object} node
 * @returns {boolean}
 */
function isWiring(node) {
  if (node.type !== 'function_definition' || (node.get('name') || {}).text !== '__init__') return false;
  const body = node.get('body');
  return Boolean(body) && body.namedNodes.filter((child) => !isNoise(child)).every((statement) => {
    const expr = statement.namedNodes[0];
    if (!expr) return false;
    if (expr.type === 'call') return /^super\(\)\./.test(expr.get('function').text);
    if (expr.type !== 'assignment') return false;
    const left = expr.get('left');
    const right = expr.get('right');
    return left.type === 'attribute' && Boolean(right) && (['identifier', 'none', 'true', 'false', 'integer', 'float', 'string'].includes(right.type) || (['list', 'dictionary', 'set', 'tuple'].includes(right.type) && !right.namedNodes.length));
  });
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isFunction(node) {
  return callable(node) && !isWiring(node);
}

/**
 * The function's name with its enclosing classes and functions, like "Cart.total > add_line".
 * @param {object} fn
 * @returns {string}
 */
function qualifiedName(fn) {
  let name = ownName(fn);
  for (let node = fn.parent; node; node = node.parent) {
    if (node.type === 'class_definition') name = `${node.get('name').text}.${name}`;
    else if (isFunction(node)) name = `${ownName(node)} > ${name}`;
  }
  return name;
}

/**
 * Lines that hold code, leaving out blanks, comments and docstrings.
 * @param {string} text
 * @returns {number}
 */
function codeLines(text) {
  return countCode(text.replace(/^[ \t]*[rRuUbB]{0,2}("""|''')[\s\S]*?\1/gm, ''), ['#']);
}

module.exports = adapter({
  name: 'Python',
  attachments: new Set(['decorator']),
  containers: new Set(['block']),
  pattern: /\.pyi?$/,
  skipped: /(^|\/)(\.?venv|site-packages|__pycache__|\.tox|\.eggs|build|dist|migrations)\/|\.pyi$/,
  tests: /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.py$|_tests?\.py$|(^|\/)conftest\.py$/,
  grammar: 'tree-sitter-python.wasm',
  known: KNOWN,
  identifiers: IDENTIFIERS,
  strings: new Set(['string', 'concatenated_string']),
  interpolations: new Set(['interpolation']),
  numbers: new Set(['integer', 'float']),
  wrappers: WRAPPERS,
  isNoise,
  stepOf,
  stepName: (node, step, unwrap) => (node.type === 'call' ? calledName(unwrap(node.get('function'))) : step),
  runOf,
  skippedInRow: (node) => isDocstring(node) || isWiring(node) || isConstant(node),
  isFunction,
  qualifiedName,
  flowEvents: (fn, unwrap, options) => collectFlow(fn, (node, record) => define(node, record, unwrap), isRead, (node) => useKind(node, unwrap), IDENTIFIERS, (node) => describeUse(node, unwrap), options),
  flowFacts,
  describeCall,
  callable,
  codeLines,
});
