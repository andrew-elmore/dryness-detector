const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, choiceExit, catchKind, tryFact, paramTest, countCode, holder, pathOf, mergeParts, joinParts, holeOf, callFact, resultNode } = require('./treesitter');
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
const SPLAT_PARAMS = new Set(['list_splat_pattern', 'dictionary_splat_pattern']);
const COMPREHENSIONS = new Set(['list_comprehension', 'dictionary_comprehension', 'set_comprehension', 'generator_expression']);
const LITERALS = { string: new Set(['string']), bool: new Set(['true', 'false']), null: new Set(['none']), number: new Set(['integer', 'float']) };
const EXITS = { raise_statement: 'throw', return_statement: 'return', break_statement: 'break', continue_statement: 'continue' };
const RESULT_PASSES = new Set(['await']);
const ENUM_BASES = new Set(['Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag']);
const DATACLASS = /^@(dataclasses\.)?dataclass\b/;
const VOCAB = {
  wrappers: new Set(['Optional', 'Awaitable', 'Annotated', 'Final', 'ClassVar']),
  collections: new Set(['List', 'list', 'Sequence', 'MutableSequence', 'Iterable', 'Iterator', 'Collection', 'Set', 'set', 'FrozenSet', 'frozenset', 'AbstractSet']),
  primitives: new Set(['str', 'int', 'float', 'bool', 'bytes', 'complex', 'None', 'object', 'Any', 'dict', 'Dict', 'Mapping', 'tuple', 'Tuple']),
  stdlibPorts: new Map([['open', 'file'], ['pathlib', 'file'], ['Path', 'file'], ['shutil', 'file'], ['urllib', 'http'], ['http.client', 'http'], ['socket', 'net'], ['subprocess', 'process']]),
  textCalls: new Set(['os.path', 'posixpath', 'ntpath', 'urllib.parse', 'print', 'str', 'logging']),
  asyncCalls: new Set([
    'asyncio.sleep', 'asyncio.gather', 'asyncio.wait', 'asyncio.wait_for', 'asyncio.shield', 'asyncio.create_task', 'asyncio.ensure_future',
    'asyncio.as_completed', 'asyncio.run', 'asyncio.timeout', 'asyncio.to_thread', 'asyncio.TaskGroup', 'asyncio.Event', 'asyncio.Lock',
    'asyncio.Semaphore', 'asyncio.Condition', 'asyncio.Queue', 'asyncio.Future', 'asyncio.get_event_loop', 'asyncio.get_running_loop',
    'time.sleep', 'threading', 'concurrent.futures',
  ]),
  wrapperCalls: new Set(['super']),
  classValues: true,
  opNames: new Map([
    ['json.loads', 'PARSE'], ['json.load', 'PARSE'], ['int', 'PARSE'], ['float', 'PARSE'], ['json.dumps', 'SERIALIZE'], ['json.dump', 'SERIALIZE'],
    ['map', 'MAP'], ['filter', 'FILTER'], ['sorted', 'SORT'], ['sort', 'SORT'], ['limit', 'PAGINATE'], ['offset', 'PAGINATE'], ['skip', 'PAGINATE'],
    ['take', 'PAGINATE'],
    ['sum', 'AGGREGATE'], ['len', 'AGGREGATE'], ['min', 'AGGREGATE'], ['max', 'AGGREGATE'],
  ]),
  builtinMethods: new Set([
    'get', 'items', 'keys', 'values', 'append', 'extend', 'insert', 'pop', 'remove', 'update', 'setdefault', 'copy', 'clear', 'strip', 'lstrip',
    'rstrip', 'split', 'rsplit', 'splitlines', 'join', 'format', 'lower', 'upper', 'replace', 'startswith', 'endswith', 'encode', 'decode',
    'count', 'index', 'find', 'reverse', 'add', 'discard', 'union', 'intersection', 'title', 'isdigit',
  ]),
  bareFields: false,
  errorValues: false,
  textMethods: new Set(['startswith', 'endswith', 'replace', 'split', 'rsplit', 'find', 'rfind', 'index', 'removeprefix', 'removesuffix', 'strip', 'lstrip', 'rstrip', 'format', 'join', 'match', 'fullmatch', 'search', 'sub']),
  searchMethods: new Set(['startswith', 'endswith', 'replace', 'split', 'rsplit', 'find', 'rfind', 'removeprefix', 'removesuffix', 'strip', 'lstrip', 'rstrip', 'match', 'fullmatch', 'search', 'sub']),
  memoryTypes: new Set(['dict', 'list', 'set', 'frozenset', 'tuple', 'Dict', 'List', 'Set', 'Tuple', 'defaultdict', 'OrderedDict', 'Counter', 'deque']),
  continuations: new Set(),
  cancelTypes: new Set(),
};
const TESTS = { type: /\bisinstance\s*\(|\bissubclass\s*\(|\btype\s*\(/, null: /\bis\s+(not\s+)?None\b|[!=]=\s*None\b/, joins: ['or', 'and'] };
const RECEIVERS = new Set(['self', 'cls']);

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
    case 'for_statement': case 'for_in_clause': return bind(targets(node.get('left')), 'element', () => ({ ...defDetails(node, node.get('right'), null), ...(node.get('left').type === 'identifier' ? {} : { unpacked: true }) }));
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
 * What a call is: its name, receiver, path, literal arguments, whether it is awaited, and whether it calls a class by
 * its name, which by Python's naming starts with a capital and is not all capitals, to make an object.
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
    construct: /^_*[A-Z]\w*[a-z]\w*$/.test(name.split('.').pop()),
    typeArgs: [],
    pos: call.start,
    end: call.end,
  };
}

/**
 * The arguments of a call node, with the keyword of each keyword argument and the value inside * and ** unpacking.
 * @param {object} call
 * @param {Function} unwrap
 * @returns {{node: object|null, index: number, keyword?: string}[]}
 */
function callArguments(call, unwrap) {
  const list = call.get('arguments');
  if (!list || list.type !== 'argument_list') return [];
  return argumentsOf(list).map((arg, index) => {
    if (arg.type === 'keyword_argument') return { node: unwrap(arg.get('value')), index, keyword: arg.get('name').text };
    if (arg.type === 'list_splat' || arg.type === 'dictionary_splat') return { node: arg.namedNodes[0] ? unwrap(arg.namedNodes[0]) : null, index };
    return { node: unwrap(arg), index };
  });
}

/**
 * The last plain name of a callee, like "Order" for models.Order.
 * @param {object|null} callee
 * @returns {string}
 */
function lastName(callee) {
  if (!callee) return '';
  if (callee.type === 'attribute') return (callee.get('attribute') || callee).text;
  return callee.type === 'identifier' ? callee.text : '';
}

/**
 * The value a declaring node gives its names: the right side of an assignment or walrus, or the node itself. An
 * assignment that unpacks into several names gives no one of them the whole value.
 * @param {object} node
 * @returns {object|null}
 */
function valueOf(node) {
  if (node.type === 'assignment') return unpacks(node) ? null : node.get('right');
  if (node.type === 'named_expression') return node.get('value');
  return node;
}

/**
 * Whether an assignment unpacks its value into a pattern of names, like `a, b = pair`.
 * @param {object} node an assignment
 * @returns {boolean}
 */
function unpacks(node) {
  const left = node.get('left');
  return Boolean(left) && left.type !== 'identifier';
}

/**
 * The type a declaration or expression has as written: its annotation, a function's return annotation, or the class a
 * call to a capitalized name builds. The names an assignment unpacks into have no type here.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function typeOf(node, unwrap) {
  if (!node) return null;
  switch (node.type) {
    case 'typed_parameter': case 'typed_default_parameter': return node.get('type') ? node.get('type').text : null;
    case 'function_definition': return node.get('return_type') ? node.get('return_type').text : null;
    case 'assignment':
      if (unpacks(node)) return null;
      return node.get('type') ? node.get('type').text : typeOf(node.get('right'), unwrap);
    case 'named_expression': return typeOf(node.get('value'), unwrap);
    case 'await': case 'parenthesized_expression': return typeOf(node.namedNodes[0], unwrap);
    case 'call': {
      const callee = unwrap(node.get('function'));
      return /^[A-Z]/.test(lastName(callee)) ? callee.text : null;
    }
    default: return null;
  }
}

/**
 * The text of a string node with no interpolation, or null.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function plainString(node, unwrap) {
  const parts = node && stringParts(node, unwrap);
  return parts && parts.length === 1 && 'text' in parts[0] ? parts[0].text : null;
}

/**
 * The fields a dictionary literal, or a call that builds a class or dict from keyword arguments, sets, with the
 * plain string value of each field that has one.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').LiteralShape|null}
 */
function literalShape(node, unwrap) {
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr) return null;
  const shape = { fields: [], values: {} };
  const add = (name, valueNode) => {
    shape.fields.push(name);
    const text = plainString(valueNode && unwrap(valueNode), unwrap);
    if (text !== null) shape.values[name] = text;
  };
  if (expr.type === 'dictionary') {
    for (const pair of expr.namedNodes.filter((child) => child.type === 'pair')) {
      const key = plainString(unwrap(pair.get('key')), unwrap);
      if (key !== null) add(key, pair.get('value'));
    }
    return shape;
  }
  const name = expr.type === 'call' ? lastName(unwrap(expr.get('function'))) : '';
  if (!/^[A-Z]/.test(name) && name !== 'dict') return null;
  for (const arg of callArguments(expr, unwrap).filter((item) => item.keyword)) add(arg.keyword, arg.node);
  return shape;
}

/**
 * The parts of a string: its text, and each interpolated value as a name or an expression. Concatenated strings and
 * strings joined with + are read too.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').StringPart[]|null}
 */
function stringParts(node, unwrap) {
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr) return null;
  if (expr.type === 'string') {
    return mergeParts(expr.namedNodes.flatMap((child) => {
      if (child.type === 'string_content' || child.type === 'escape_sequence') return [{ text: child.text }];
      return child.type === 'interpolation' ? [holeOf(child.get('expression') && unwrap(child.get('expression')))] : [];
    }));
  }
  if (expr.type === 'concatenated_string') return mergeParts(expr.namedNodes.filter((child) => child.type === 'string').flatMap((child) => stringParts(child, unwrap)));
  if (expr.type !== 'binary_operator' || !expr.nodes.some((child) => !child.named && child.type === '+')) return null;
  const left = unwrap(expr.get('left'));
  const right = unwrap(expr.get('right'));
  return joinParts(stringParts(left, unwrap), stringParts(right, unwrap), [holeOf(left), holeOf(right)]);
}

/**
 * The decorators written on a definition, as text.
 * @param {object} node
 * @returns {string[]}
 */
function decoratorTexts(node) {
  return node.parent && node.parent.type === 'decorated_definition' ? node.parent.namedNodes.filter((child) => child.type === 'decorator').map((child) => child.text) : [];
}

/**
 * The instance methods a class body defines: functions that are not special methods like __init__ or __str__ and are
 * not marked @staticmethod or @classmethod.
 * @param {object|null} body
 * @returns {string[]}
 */
function declaredMethods(body) {
  const functions = (body ? body.namedNodes : []).map((child) => (child.type === 'decorated_definition' ? child.get('definition') : child)).filter((child) => child && child.type === 'function_definition' && child.get('name'));
  const shared = (fn) => decoratorTexts(fn).some((text) => /^@(staticmethod|classmethod)\b/.test(text));
  return functions.filter((fn) => !/^__\w+__$/.test(fn.get('name').text) && !shared(fn)).map((fn) => fn.get('name').text);
}

/**
 * The names a call is made with: the name it calls, and each argument that is a plain name or path or a plain string,
 * like Column and Integer for Column(Integer, primary_key=True), or relationship and Order for
 * relationship("Order").
 * @param {object} call
 * @param {Function} unwrap
 * @returns {string[]}
 */
function callNames(call, unwrap) {
  const args = callArguments(call, unwrap).map(({ node }) => node && (['identifier', 'attribute'].includes(node.type) ? node.text : plainString(node, unwrap)));
  return [call.get('function').text, ...args].filter(Boolean);
}

/**
 * Every class in a file, with its bases, decorators, methods, class-level fields (the typed ones, and the untyped ones
 * set by a call, like id = Column(Integer), with the names that call is made with), the string values its class
 * attributes are set to, whether it extends one of the standard library's enum types, whether the standard
 * library's @dataclass writes its __init__, and whether another decorator may write it.
 * @param {object} root
 * @param {Function} unwrap
 * @returns {import('../core').Declaration[]}
 */
function declarations(root, unwrap) {
  const found = [];
  const visit = (node) => {
    if (node.type === 'class_definition' && node.get('name')) {
      const bases = node.get('superclasses');
      const body = node.get('body');
      const assignments = (body ? body.namedNodes : []).filter((child) => child.type === 'expression_statement').map((child) => child.namedNodes[0]).filter((expr) => expr && expr.type === 'assignment' && expr.get('left').type === 'identifier');
      const fields = assignments.filter((expr) => expr.get('type') || (expr.get('right') && expr.get('right').type === 'call'));
      const constants = {};
      assignments.map((expr) => [expr.get('left').text, stringParts(expr, unwrap)]).filter(([, parts]) => parts).forEach(([name, parts]) => { constants[name] = parts; });
      const baseTexts = bases ? bases.namedNodes.filter((child) => !['keyword_argument', 'comment'].includes(child.type)).map((child) => child.text) : [];
      found.push({
        name: node.get('name').text,
        fields: fields.map((expr) => (expr.get('type') ? { name: expr.get('left').text, type: expr.get('type').text, marks: [] } : { name: expr.get('left').text, type: null, marks: [], names: callNames(expr.get('right'), unwrap) })),
        bases: baseTexts,
        marks: decoratorTexts(node),
        methods: declaredMethods(body),
        constants,
        enum: baseTexts.some((base) => ENUM_BASES.has(base.split('.').pop())),
        ...(decoratorTexts(node).some((text) => DATACLASS.test(text) && !/\binit\s*=\s*False\b/.test(text)) ? { madeConstructor: true } : {}),
        ...(decoratorTexts(node).some((text) => !DATACLASS.test(text)) ? { constructorUnknown: true } : {}),
        start: node.start,
      });
    }
    node.nodes.forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * The dotted name of the module an import names, with a relative one like .db or ..db read from the file's folder, so
 * from .db import session in app/x.py names app.db. One that names no folder, like . in a file at the repo root,
 * stays as written.
 * @param {object} node a dotted_name or relative_import
 * @param {string} file repo-relative path
 * @returns {string}
 */
function moduleName(node, file) {
  const dots = node.text.match(/^\.*/)[0].length;
  if (!dots) return node.text;
  const folders = file.split('/').slice(0, -1);
  const base = folders.slice(0, Math.max(0, folders.length - dots + 1));
  return [...base, ...(node.text.slice(dots) ? [node.text.slice(dots)] : [])].join('.') || node.text;
}

/**
 * The dotted name other files import a file's top-level names from, read from the repo root, so app/db.py and
 * app/db/__init__.py are app.db.
 * @param {string} file repo-relative path
 * @returns {string}
 */
function moduleOf(file) {
  return file.replace(/\.pyi?$/, '').replace(/(^|\/)__init__$/, '').split('/').join('.');
}

/**
 * The file of the codebase a dotted module names: a.b.c as a/b/c.py or a/b/c/__init__.py from the repo root, or else
 * the one such file deeper down, under a folder like src or a package root. A relative import is already read from
 * its file by the binding.
 * @param {string} fromFile repo-relative path of the importing file
 * @param {string} module
 * @param {Set<string>} files
 * @returns {string|null}
 */
function resolveModule(fromFile, module, files) {
  const base = module.split('.').join('/');
  const ends = [`${base}.py`, `${base}/__init__.py`];
  const exact = ends.find((end) => files.has(end));
  if (exact) return exact;
  const nested = [...files].filter((file) => ends.some((end) => file.endsWith(`/${end}`)));
  return nested.length === 1 ? nested[0] : null;
}

/**
 * The name a call a value is set from starts with, awaited or not, like psycopg for psycopg.connect(); null for any
 * other value.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function callRoot(node, unwrap) {
  let expr = node && unwrap(node);
  if (expr && expr.type === 'await') expr = unwrap(expr.namedNodes[0]);
  if (!expr || expr.type !== 'call') return null;
  let callee = unwrap(expr.get('function'));
  while (callee && (callee.type === 'attribute' || callee.type === 'call')) callee = unwrap(callee.type === 'attribute' ? callee.get('object') : callee.get('function'));
  return callee && callee.type === 'identifier' ? callee.text : null;
}

/**
 * The names a file binds at its top level: each import, with the module it comes from and the name imported from it,
 * and each module-level variable, function and class, with neither, and with the parts of the string a variable is
 * set to, or else the type it evidently has, or else the name the call it is set from starts with, along with where
 * the value it is set to is written.
 * @param {object} root
 * @param {string} file repo-relative path
 * @param {Function} unwrap
 * @returns {import('../core').Binding[]}
 */
function bindings(root, file, unwrap) {
  const found = [];
  const add = (name, module, member) => found.push({ name, module, member });
  const visit = (node) => {
    const names = node.namedNodes.filter((child) => child.field === 'name');
    if (node.type === 'import_statement') {
      names.forEach((item) => (item.type === 'aliased_import' ? add(item.get('alias').text, item.get('name').text, null) : add(item.text.split('.')[0], item.text.split('.')[0], null)));
      return;
    }
    if (node.type === 'import_from_statement') {
      const module = moduleName(node.get('module_name'), file);
      names.forEach((item) => (item.type === 'aliased_import' ? add(item.get('alias').text, module, item.get('name').text) : add(item.text, module, item.text)));
      return;
    }
    if (['function_definition', 'class_definition'].includes(node.type)) {
      if (node.get('name')) add(node.get('name').text, null, null);
      return;
    }
    if (node.type === 'lambda' || COMPREHENSIONS.has(node.type)) return;
    const valued = node.type === 'assignment' && node.get('left').type === 'identifier' && Boolean(node.get('right'));
    const parts = valued ? stringParts(node, unwrap) : null;
    const type = !parts && valued ? typeOf(node, unwrap) : null;
    const from = !parts && !type && valued ? callRoot(node.get('right'), unwrap) : null;
    const at = type || from ? [node.get('right').start, node.get('right').end] : null;
    if (parts) found.push({ name: node.get('left').text, module: null, member: null, parts });
    else if (type) found.push({ name: node.get('left').text, module: null, member: null, type, at });
    else if (from) found.push({ name: node.get('left').text, module: null, member: null, from, at });
    else if (node.type === 'assignment') targets(node.get('left')).forEach((id) => add(id.text, null, null));
    node.namedNodes.forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * What a file says about the modules it loads past its top-level bindings: the imports written inside its functions,
 * like `from .jobs.scheduled import daily_job` in a command that loads its jobs when it runs, each with the module it
 * comes from and the name imported from it, and every import of all names, like `from .v1 import *`, named *, which
 * binds no name of its own.
 * @param {object} root
 * @param {string} file repo-relative path
 * @returns {import('../core').ModuleFacts}
 */
function imports(root, file) {
  const found = [];
  const visit = (node, nested) => {
    if (nested && node.type === 'import_statement') {
      node.namedNodes.filter((child) => child.field === 'name').forEach((item) => found.push({ name: (item.type === 'aliased_import' ? item.get('alias') : item).text, module: (item.type === 'aliased_import' ? item.get('name') : item).text, member: null }));
      return;
    }
    if (node.type === 'import_from_statement' && node.namedNodes.some((child) => child.type === 'wildcard_import')) {
      found.push({ name: '*', module: moduleName(node.get('module_name'), file), member: null });
      return;
    }
    if (nested && node.type === 'import_from_statement') {
      const module = moduleName(node.get('module_name'), file);
      node.namedNodes.filter((child) => child.field === 'name').forEach((item) => found.push({ name: (item.type === 'aliased_import' ? item.get('alias') : item).text, module, member: (item.type === 'aliased_import' ? item.get('name') : item).text }));
      return;
    }
    node.namedNodes.forEach((child) => visit(child, nested || node.type === 'function_definition'));
  };
  visit(root, false);
  return { imports: found };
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
 * The rules callFact reads a call with.
 * @param {Function} unwrap
 * @returns {object}
 */
function callReader(unwrap) {
  return {
    describeCall: (call) => describeCall(call, unwrap),
    useKind: (node) => useKind(node, unwrap),
    describeUse: (node) => describeUse(node, unwrap),
    start: (node) => node.start,
    end: (node) => node.end,
    text: (node) => node.text,
    valueKind: (node) => valueKind(node, unwrap),
    typeOf: (node) => typeOf(node, unwrap),
    literalShape: (node) => literalShape(node, unwrap),
    stringParts: (node) => stringParts(node, unwrap),
  };
}

/**
 * The fact of a call: what it is, what its arguments are and where its result goes; null for any other node.
 * @param {object} node
 * @param {Function} unwrap
 * @param {object} [reader] the rules from callReader, when they are already built
 * @returns {import('../core').CallFact|null}
 */
function callFactOf(node, unwrap, reader = null) {
  if (node.type !== 'call') return null;
  return callFact(node, callArguments(node, unwrap), resultNode(node, WRAPPERS, RESULT_PASSES), reader || callReader(unwrap));
}

/**
 * Whether a comprehension yields more than its loop variable, like to_view(row) or row["id"] rather than row.
 * @param {object} node a comprehension
 * @returns {boolean}
 */
function comprehensionMaps(node) {
  const body = node.get('body');
  if (!body || body.type !== 'identifier') return true;
  return !node.namedNodes.filter((child) => child.type === 'for_in_clause').some((clause) => targets(clause.get('left')).some((id) => id.text === body.text));
}

/**
 * Whether an expression is the result of a call, awaited or not, like client.get(url) in (await client.get(url)).text.
 * @param {object} node
 * @returns {boolean}
 */
function isCallResult(node) {
  let inner = node;
  while (inner && ['parenthesized_expression', 'await'].includes(inner.type)) inner = inner.namedNodes.find((item) => item.type !== 'comment');
  return Boolean(inner) && inner.type === 'call';
}

/**
 * The site a node is, if the syntax alone shows what is done to a value there.
 * @param {object} node
 * @returns {import('../core').FlowSite|null}
 */
function siteOf(node) {
  const { parent, child } = holder(node, WRAPPERS);
  switch (node.type) {
    case 'dictionary': return { kind: 'object', start: node.start, end: node.end };
    case 'dictionary_splat': case 'list_splat': {
      const value = node.namedNodes[0];
      return value && parent && ['dictionary', 'list', 'set', 'tuple'].includes(parent.type) ? { kind: 'spread', start: value.start, end: value.end } : null;
    }
    case 'subscript': {
      const value = node.get('value');
      const slice = node.namedNodes.find((item) => item.field === 'subscript' && item.type === 'slice');
      return value && slice ? { kind: 'slice', start: value.start, end: value.end, at: slice.start } : null;
    }
    case 'raise_statement': {
      const value = node.namedNodes.find((item) => !/comment$/.test(item.type));
      return value ? { kind: 'throw', start: value.start, end: value.end } : null;
    }
    case 'assignment': {
      const left = node.get('left');
      const right = node.get('right');
      return right && left && ['attribute', 'subscript'].includes(left.type) ? { kind: 'write', target: left.text, start: right.start, end: right.end } : null;
    }
    case 'attribute': {
      const object = node.get('object');
      const called = parent && parent.type === 'call' && child.field === 'function';
      const assigned = parent && ['assignment', 'augmented_assignment'].includes(parent.type) && child.field === 'left';
      const name = node.get('attribute');
      if (object && object.type === 'identifier' && RECEIVERS.has(object.text) && !called && !assigned) return { kind: 'member', target: node.text, start: node.start, end: node.end };
      return object && name && isCallResult(object) && !called && !assigned ? { kind: 'field', target: name.text, start: node.start, end: node.end } : null;
    }
    default:
      if (COMPREHENSIONS.has(node.type)) return { kind: 'comprehension', start: node.start, end: node.end, filter: node.namedNodes.some((item) => item.type === 'if_clause'), map: comprehensionMaps(node) };
      return null;
  }
}

/**
 * The guards, error handlers, transaction scopes, returns, sites, parameters and decorators of a function. A returned
 * choice, like `return [] if case is None else case.participants`, is a guard when only one branch reads what its test
 * reads: the other branch is the way out. Any other choice, like `service.name if service else None`, is a guard whose
 * branches go on.
 * @param {object} fn
 * @param {Function} unwrap
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn, unwrap) {
  const exitOf = (node) => EXITS[node.type] || null;
  const reader = callReader(unwrap);
  const parameters = fn.get('parameters');
  const decorators = decoratorTexts(fn);
  return collectFacts(fn, {
    identifiers: IDENTIFIERS,
    isRead,
    callable,
    params: () => {
      const splatOf = (param) => [param, param.namedNodes[0]].find((node) => node && SPLAT_PARAMS.has(node.type)) || null;
      const params = (parameters ? argumentsOf(parameters) : []).map((param) => ({ param, splat: splatOf(param), name: paramName(param) || (splatOf(param) && paramName(splatOf(param))) })).filter((item) => item.name).map(({ param, splat, name }) => ({
        name: name.text,
        type: param.get('type') ? param.get('type').text : null,
        attrs: [],
        default: param.get('value') ? param.get('value').text : null,
        optional: Boolean(param.get('value')),
        variadic: Boolean(splat),
      }));
      const container = decorators.length ? fn.parent.parent : fn.parent;
      const method = fn.type === 'function_definition' && container && container.type === 'block' && container.parent && container.parent.type === 'class_definition';
      const bound = method && !decorators.some((text) => /^@staticmethod\b/.test(text)) && parameters && argumentsOf(parameters)[0];
      if (!bound || !['identifier', 'typed_parameter'].includes(bound.type) || splatOf(bound)) return { params, receiver: null };
      const [receiver, ...rest] = params;
      return { params: rest, receiver: { name: receiver.name, type: receiver.type } };
    },
    attachments: () => decorators,
    registration: () => argumentCall((call) => describeCall(call, unwrap), argumentOf(fn)),
    guardOf: (node) => {
      if (node.type === 'if_statement' || node.type === 'elif_clause') return { test: node.get('condition'), exits: branchExit(node.get('consequence'), exitOf), runsWhen: true };
      if (node.type === 'conditional_expression' && node.namedNodes.length === 3) {
        const { parent } = holder(node, WRAPPERS);
        const [consequence, test, alternative] = node.namedNodes;
        if (!parent || parent.type !== 'return_statement') return { test, exits: null, runsWhen: true };
        const runsWhen = choiceExit(test, consequence, alternative, IDENTIFIERS);
        return runsWhen === null ? null : { test, exits: 'return', runsWhen };
      }
      return node.type === 'assert_statement' ? { test: node.namedNodes[0], exits: 'throw', runsWhen: false } : null;
    },
    subject: (test) => paramTest(test, unwrap),
    tests: TESTS,
    siteOf,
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
    valueKind: reader.valueKind,
    callOf: (node) => callFactOf(node, unwrap, reader),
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
  callFact: callFactOf,
  callable,
  typeOf,
  declarations,
  bindings,
  imports,
  moduleOf,
  resolveModule,
  scope: { kind: 'modules', separator: '.' },
  literalShape,
  stringParts,
  vocab: VOCAB,
  codeLines,
});
