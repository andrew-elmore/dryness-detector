const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, choiceExit, catchKind, tryFact, paramTest, blockEnd, countCode, holder, pathOf, mergeParts, joinParts, holeOf, callFact, resultNode, typeArgumentTexts, unquote } = require('./treesitter');
const { TRANSACTION_CALL } = require('../core');

const KNOWN = new Set([
  'Select', 'SelectMany', 'Where', 'OrderBy', 'OrderByDescending', 'ThenBy', 'ThenByDescending', 'GroupBy',
  'Join', 'GroupJoin', 'Any', 'All', 'First', 'FirstOrDefault', 'Single', 'SingleOrDefault', 'Last',
  'LastOrDefault', 'ElementAt', 'Count', 'LongCount', 'Sum', 'Min', 'Max', 'Average', 'Aggregate', 'Distinct',
  'DistinctBy', 'Skip', 'Take', 'SkipWhile', 'TakeWhile', 'ToList', 'ToArray', 'ToDictionary', 'ToHashSet',
  'ToLookup', 'Contains', 'Concat', 'Union', 'Intersect', 'Except', 'Zip', 'Reverse', 'Cast', 'OfType',
  'AsEnumerable', 'AsQueryable', 'DefaultIfEmpty', 'Include', 'ThenInclude', 'AsNoTracking', 'ToListAsync',
  'ToArrayAsync', 'FirstOrDefaultAsync', 'SingleOrDefaultAsync', 'AnyAsync', 'CountAsync', 'SumAsync',
  'SaveChanges', 'SaveChangesAsync', 'Add', 'AddAsync', 'AddRange', 'Remove', 'RemoveAt', 'RemoveRange',
  'Update', 'Find', 'FindAsync', 'Insert', 'Clear', 'ContainsKey', 'TryGetValue', 'TryAdd', 'GetValueOrDefault',
  'TryParse', 'Parse', 'ToString', 'Equals', 'GetHashCode', 'CompareTo', 'Format', 'Split', 'Trim', 'TrimStart',
  'TrimEnd', 'ToLower', 'ToUpper', 'ToLowerInvariant', 'ToUpperInvariant', 'Replace', 'Substring', 'StartsWith',
  'EndsWith', 'IndexOf', 'IsNullOrEmpty', 'IsNullOrWhiteSpace', 'PadLeft', 'PadRight', 'Append', 'AppendLine',
  'ConfigureAwait', 'WhenAll', 'WhenAny', 'FromResult', 'Run', 'Delay', 'GetAwaiter', 'GetResult', 'Dispose',
  'DisposeAsync', 'Serialize', 'Deserialize', 'SerializeObject', 'DeserializeObject', 'Log', 'LogInformation',
  'LogWarning', 'LogError', 'LogDebug', 'LogTrace', 'LogCritical', 'Ok', 'BadRequest', 'NotFound', 'NoContent',
  'Created', 'CreatedAtAction', 'Unauthorized', 'Forbid', 'StatusCode', 'Map', 'ThrowIfNull', 'nameof',
  'Math', 'string', 'String', 'Console', 'Task', 'File', 'Path', 'Directory', 'Convert', 'Enumerable',
  'JsonSerializer', 'JsonConvert', 'DateTime', 'DateTimeOffset', 'TimeSpan', 'Guid', 'Regex', 'Encoding',
  'Array', 'Environment', 'Activator', 'Interlocked', 'Debug', 'List', 'Dictionary', 'HashSet', 'Queue', 'Stack',
  'StringBuilder', 'Exception', 'ArgumentException', 'ArgumentNullException', 'ArgumentOutOfRangeException',
  'InvalidOperationException', 'NotImplementedException', 'NotSupportedException', 'KeyNotFoundException',
  'UnauthorizedAccessException', 'HttpClient', 'HttpRequestMessage', 'CancellationToken', 'value', 'this', 'base',
]);
const GLOBAL_OBJECTS = new Set(['Math', 'string', 'String', 'Console', 'Task', 'File', 'Path', 'Directory', 'Convert', 'Enumerable', 'JsonSerializer', 'JsonConvert', 'DateTime', 'DateTimeOffset', 'TimeSpan', 'Guid', 'Regex', 'Encoding', 'Array', 'Environment', 'Activator', 'Interlocked', 'Debug']);
const IDENTIFIERS = new Set(['identifier']);
const WRAPPERS = { parenthesized_expression: null, cast_expression: 'value', as_expression: 'left', checked_expression: null };
const NOISE = new Set([
  'comment', 'attribute_list', 'type_parameter_list', 'type_parameter_constraints_clause', 'type_argument_list',
  'base_list', 'using_directive', 'extern_alias_directive', 'preproc_region', 'preproc_endregion', 'preproc_pragma',
  'preproc_nullable', 'empty_statement',
]);
const NOISE_FIELDS = new Set(['type', 'returns', 'rank']);
const FUNCTIONS = new Set([
  'method_declaration', 'constructor_declaration', 'destructor_declaration', 'operator_declaration',
  'conversion_operator_declaration', 'local_function_statement', 'lambda_expression', 'anonymous_method_expression',
  'accessor_declaration',
]);
const CLASSES = new Set(['class_declaration', 'struct_declaration', 'record_declaration', 'interface_declaration']);
const LOOPS = new Set(['for_statement', 'foreach_statement', 'while_statement', 'do_statement']);
const STRINGS = new Set(['string_literal', 'verbatim_string_literal', 'raw_string_literal', 'character_literal', 'interpolated_string_expression']);
const LITERALS = { string: new Set(['string_literal', 'verbatim_string_literal', 'raw_string_literal']), bool: new Set(['boolean_literal']), null: new Set(['null_literal']), number: new Set(['integer_literal', 'real_literal']) };
const EXITS = { throw_statement: 'throw', return_statement: 'return', break_statement: 'break', continue_statement: 'continue' };
const DECLARATIONS = new Set(['class_declaration', 'struct_declaration', 'record_declaration', 'record_struct_declaration', 'interface_declaration']);
const RESULT_PASSES = new Set(['await_expression']);
const VOCAB = {
  wrappers: new Set(['Task', 'ValueTask', 'ActionResult', 'Nullable', 'Lazy']),
  collections: new Set(['List', 'IList', 'IEnumerable', 'ICollection', 'IReadOnlyList', 'IReadOnlyCollection', 'IQueryable', 'IOrderedQueryable', 'IOrderedEnumerable', 'IAsyncEnumerable', 'HashSet', 'ISet', 'Collection', 'ObservableCollection', 'ImmutableList', 'ImmutableArray', 'Array']),
  primitives: new Set(['bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float', 'int', 'uint', 'long', 'ulong', 'short', 'ushort', 'nint', 'nuint', 'object', 'string', 'void', 'dynamic', 'String', 'Object', 'Guid', 'DateTime', 'DateTimeOffset', 'TimeSpan']),
  stdlibPorts: new Map([['File', 'file'], ['Directory', 'file'], ['FileStream', 'file'], ['StreamReader', 'file'], ['StreamWriter', 'file'], ['HttpClient', 'http'], ['Process', 'process'], ['TcpClient', 'net'], ['Socket', 'net']]),
  textCalls: new Set(['string', 'String', 'Path', 'Uri', 'Console', 'Debug', 'Trace', 'StringBuilder']),
  asyncCalls: new Set(['Task', 'ValueTask', 'Parallel', 'Thread', 'SemaphoreSlim', 'TaskCompletionSource', 'PeriodicTimer']),
  wrapperCalls: new Set(),
  classValues: false,
  opNames: new Map([
    ['Where', 'FILTER'], ['Select', 'MAP'], ['SelectMany', 'MAP'], ['OrderBy', 'SORT'], ['OrderByDescending', 'SORT'],
    ['ThenBy', 'SORT'], ['ThenByDescending', 'SORT'], ['Skip', 'PAGINATE'], ['Take', 'PAGINATE'], ['Sum', 'AGGREGATE'], ['Count', 'AGGREGATE'],
    ['LongCount', 'AGGREGATE'], ['Min', 'AGGREGATE'], ['Max', 'AGGREGATE'], ['Average', 'AGGREGATE'], ['Aggregate', 'AGGREGATE'],
    ['CountAsync', 'AGGREGATE'], ['SumAsync', 'AGGREGATE'], ['JsonSerializer.Deserialize', 'PARSE'], ['JsonConvert.DeserializeObject', 'PARSE'],
    ['Parse', 'PARSE'], ['TryParse', 'PARSE'], ['JsonSerializer.Serialize', 'SERIALIZE'], ['JsonConvert.SerializeObject', 'SERIALIZE'],
    ['ThrowIfNull', 'NULL_GUARD'], ['ThrowIfNullOrEmpty', 'NULL_GUARD'],
  ]),
  builtinMethods: new Set([
    'ToString', 'Equals', 'GetHashCode', 'GetType', 'CompareTo', 'Add', 'AddRange', 'Remove', 'Contains', 'ContainsKey', 'TryGetValue', 'Clear',
    'Insert', 'IndexOf', 'ToList', 'ToArray', 'ToDictionary', 'Any', 'All', 'First', 'FirstOrDefault', 'Single', 'SingleOrDefault', 'Split',
    'Trim', 'Replace', 'StartsWith', 'EndsWith', 'Substring', 'ToLower', 'ToUpper', 'GetValueOrDefault',
  ]),
  bareFields: true,
  errorValues: false,
  textMethods: new Set(['StartsWith', 'EndsWith', 'Contains', 'IndexOf', 'LastIndexOf', 'Replace', 'Split', 'Trim', 'TrimStart', 'TrimEnd', 'Equals', 'Format', 'Join', 'IsMatch', 'Match']),
  searchMethods: new Set(['StartsWith', 'EndsWith', 'Contains', 'IndexOf', 'LastIndexOf', 'Replace', 'Split', 'Trim', 'TrimStart', 'TrimEnd', 'Equals', 'IsMatch', 'Match']),
  memoryTypes: new Set(['List', 'Dictionary', 'HashSet', 'SortedDictionary', 'SortedList', 'SortedSet', 'ConcurrentDictionary', 'ConcurrentBag', 'ConcurrentQueue', 'Queue', 'Stack', 'StringBuilder', 'IDictionary', 'IReadOnlyDictionary']),
  continuations: new Set(),
  cancelTypes: new Set(['CancellationToken']),
};
const TESTS = {
  type: /\bis\s+(?!(not\s+)?null\b)(not\s+)?[A-Za-z_]\w*|\btypeof\s*\(|\.GetType\s*\(/,
  null: /[!=]=\s*null\b|\bnull\s*[!=]=|\bis\s+(not\s+)?null\b|\bIsNullOrEmpty\s*\(|\bIsNullOrWhiteSpace\s*\(/,
  joins: ['||', '&&'],
};

/**
 * @param {object} node
 * @returns {boolean}
 */
function isNoise(node) {
  if (node.type === 'modifier') return node.text !== 'async';
  return NOISE.has(node.type) || (NOISE_FIELDS.has(node.field) && node.parent && node.parent.type !== 'object_creation_expression');
}

/**
 * The last plain name of a possibly generic or qualified name.
 * @param {object} node
 * @returns {string}
 */
function simpleName(node) {
  if (!node) return '';
  if (node.type === 'identifier') return node.text;
  if (node.type === 'generic_name') return (node.namedNodes.find((child) => child.type === 'identifier') || node).text;
  if (node.type === 'qualified_name') return simpleName(node.get('name'));
  return node.text;
}

/**
 * A short name for what a call does: a known method or type, or a generic call.
 * @param {object} callee
 * @returns {string}
 */
function calleeName(callee) {
  if (!callee) return 'call';
  if (callee.type === 'identifier' || callee.type === 'generic_name') {
    const name = simpleName(callee);
    return KNOWN.has(name) ? name : 'call';
  }
  if (callee.type === 'member_access_expression' || callee.type === 'member_binding_expression') {
    const method = simpleName(callee.get('name'));
    const object = callee.get('expression');
    if (object && (object.type === 'identifier' || object.type === 'predefined_type') && GLOBAL_OBJECTS.has(object.text)) return `${object.text}.${method}`;
    return KNOWN.has(method) ? method : 'method';
  }
  if (callee.type === 'conditional_access_expression') return calleeName(callee.namedNodes.find((child) => child.type === 'member_binding_expression'));
  return 'call';
}

/**
 * The name actually called, for showing in the report.
 * @param {object} callee
 * @returns {string}
 */
function calledName(callee) {
  if (!callee) return 'call';
  const short = calleeName(callee);
  if (short.includes('.')) return short;
  if (callee.type === 'identifier' || callee.type === 'generic_name') return simpleName(callee);
  if (callee.type === 'member_access_expression' || callee.type === 'member_binding_expression') return simpleName(callee.get('name'));
  if (callee.type === 'conditional_access_expression') return calledName(callee.namedNodes.find((child) => child.type === 'member_binding_expression'));
  return 'call';
}

/**
 * @param {object} node
 * @returns {string|null}
 */
function assignmentStep(node) {
  const op = node.nodes.find((child) => !child.named);
  return op && op.type === '=' ? 'assign' : 'accumulate';
}

/**
 * @param {object} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function stepOf(node, unwrap) {
  switch (node.type) {
    case 'invocation_expression': return calleeName(unwrap(node.get('function')));
    case 'object_creation_expression': {
      const name = simpleName(node.get('type'));
      return `new ${KNOWN.has(name) ? name : 'call'}`;
    }
    case 'await_expression': return 'await';
    case 'return_statement': return 'return';
    case 'yield_statement': return 'yield';
    case 'if_statement': return 'if';
    case 'switch_statement': case 'switch_expression': return 'switch';
    case 'try_statement': return 'try';
    case 'throw_statement': case 'throw_expression': return 'throw';
    case 'using_statement': return 'using';
    case 'lock_statement': return 'lock';
    case 'assignment_expression': return node.parent && node.parent.type === 'initializer_expression' ? null : assignmentStep(node);
    case 'anonymous_object_creation_expression': return 'build object';
    case 'initializer_expression': return 'build object';
    case 'array_creation_expression': case 'implicit_array_creation_expression': case 'collection_expression': return 'build array';
    case 'conditional_expression': return 'ternary';
    default: return LOOPS.has(node.type) ? 'loop' : null;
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
    case 'await_expression': return `await:${valueKind(expr.namedNodes[0], unwrap)}`;
    case 'invocation_expression': return `call:${calleeName(unwrap(expr.get('function')))}`;
    case 'object_creation_expression': return `new:${stepOf(expr, unwrap).slice(4)}`;
    case 'anonymous_object_creation_expression': return 'object';
    case 'array_creation_expression': case 'implicit_array_creation_expression': case 'collection_expression': return 'array';
    case 'member_access_expression': case 'element_access_expression': case 'conditional_access_expression': return 'field';
    case 'binary_expression': return `op:${(expr.get('operator') || {}).type}`;
    case 'conditional_expression': case 'switch_expression': return 'choice';
    case 'identifier': return 'copy';
    case 'interpolated_string_expression': return 'template';
    case 'lambda_expression': case 'anonymous_method_expression': return 'function';
    default: return STRINGS.has(expr.type) || /literal$/.test(expr.type) ? 'literal' : 'value';
  }
}

/**
 * The identifiers a pattern or tuple binds.
 * @param {object} target
 * @returns {object[]}
 */
function targets(target) {
  if (!target) return [];
  if (target.type === 'identifier') return [target];
  if (['tuple_pattern', 'tuple_expression', 'argument', 'parenthesized_variable_designation', 'declaration_expression'].includes(target.type)) {
    return target.nodes.filter((child) => child.field === 'name' || child.named).flatMap((child) => (child.field === 'type' ? [] : targets(child)));
  }
  return [];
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
    case 'parameter': return bind([node.get('name')].filter(Boolean), 'param', () => defDetails(node, paramDefault(node), node.get('type')));
    case 'implicit_parameter': return [];
    case 'variable_declarator': {
      const name = node.get('name');
      const value = node.namedNodes.find((child) => child !== name && child.field !== 'name');
      const loop = node.parent && node.parent.parent;
      const what = value ? valueKind(value, unwrap) : loop && loop.type === 'using_statement' ? 'context' : 'declare';
      return name ? bind([name], what, () => defDetails(node, value || null, node.parent && node.parent.get('type'))) : [];
    }
    case 'assignment_expression': {
      const left = unwrap(node.get('left'));
      if (!left || left.type !== 'identifier') return [];
      if (node.parent && node.parent.type === 'initializer_expression') return [left];
      return bind([left], assignmentStep(node) === 'assign' ? valueKind(node.get('right'), unwrap) : `update:${node.nodes.find((child) => !child.named).type}`, () => defDetails(node, node.get('right'), null));
    }
    case 'foreach_statement': return bind(targets(node.get('left')), 'element', () => ({ ...defDetails(node, node.get('right'), node.get('type')), ...(node.get('left') && node.get('left').type !== 'identifier' ? { unpacked: true } : {}) }));
    case 'catch_declaration': return bind([node.get('name')].filter(Boolean), 'error', () => defDetails(node, null, node.get('type')));
    case 'declaration_expression': return bind([node.get('name')].filter(Boolean), 'out', () => defDetails(node, null, node.get('type')));
    case 'declaration_pattern': {
      const tested = node.parent && node.parent.type === 'is_pattern_expression' ? node.parent.get('expression') : null;
      return bind([node.get('name')].filter(Boolean), 'pattern', () => defDetails(node, tested, node.get('type')));
    }
    default: return [];
  }
}

/**
 * A parameter's default value, if it has one.
 * @param {object} param
 * @returns {object|null}
 */
function paramDefault(param) {
  return param.namedNodes.find((child) => !child.field && !['attribute_list', 'modifier', 'comment'].includes(child.type)) || null;
}

/**
 * Lambda parameters written without parentheses are not identifier nodes, so they are recorded here.
 * @param {object} node
 * @param {Function} record
 * @param {Function} unwrap
 * @returns {object[]}
 */
function defineAll(node, record, unwrap) {
  if (node.type === 'implicit_parameter') record(node.text, node.start, 'def', 'param');
  return define(node, record, unwrap);
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isRead(node) {
  const parent = node.parent;
  if (!parent) return false;
  if ((parent.type === 'member_access_expression' || parent.type === 'member_binding_expression') && node.field === 'name') return false;
  if (node.field === 'name' && parent.type !== 'member_access_expression') return false;
  if (NOISE_FIELDS.has(node.field) || node.field === 'qualifier') return false;
  if (['qualified_name', 'generic_name', 'attribute', 'base_list', 'using_directive', 'name_colon', 'name_equals', 'anonymous_object_creation_expression', 'type_parameter_constraint', 'type_parameter_constraints_clause', 'goto_statement', 'labeled_statement'].includes(parent.type)) return false;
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
    case 'member_access_expression': {
      const outer = holder(parent, WRAPPERS);
      if (outer.parent && outer.parent.type === 'invocation_expression' && outer.child.field === 'function') return `receiver:${calleeName(parent)}`;
      if (outer.parent && outer.parent.type === 'assignment_expression' && outer.child.field === 'left') return 'write-field';
      return 'read-field';
    }
    case 'conditional_access_expression': return 'read-field';
    case 'element_access_expression': return child.field === 'expression' ? 'index-into' : 'index-by';
    case 'invocation_expression': return child.field === 'function' ? 'invoke' : 'use';
    case 'argument': {
      const list = parent.parent;
      const call = list && list.parent;
      if (list && list.type === 'bracketed_argument_list') return 'index-by';
      if (call && call.type === 'invocation_expression') return `arg:${calleeName(unwrap(call.get('function')))}`;
      if (call && call.type === 'object_creation_expression') return `arg:${stepOf(call, unwrap)}`;
      return 'arg:call';
    }
    case 'binary_expression': return `op:${(parent.get('operator') || {}).type}`;
    case 'prefix_unary_expression': case 'postfix_unary_expression': return `unary:${(parent.nodes.find((c) => !c.named) || {}).type}`;
    case 'return_statement': case 'arrow_expression_clause': return 'return';
    case 'lambda_expression': return child.field === 'body' ? 'return' : 'use';
    case 'if_statement': case 'while_statement': case 'do_statement': return 'condition';
    case 'conditional_expression': return child.field === 'condition' ? 'condition' : 'choice';
    case 'assignment_expression': {
      if (child.field !== 'right') return 'use';
      return parent.parent && parent.parent.type === 'initializer_expression' ? 'into-object' : 'alias';
    }
    case 'initializer_expression': case 'collection_element': case 'expression_element': return 'into-array';
    case 'interpolation': return 'template';
    case 'await_expression': return 'await';
    case 'foreach_statement': return child.field === 'right' ? 'iterate' : 'use';
    case 'variable_declarator': return 'alias';
    case 'throw_statement': case 'throw_expression': return 'throw';
    case 'switch_statement': case 'switch_expression': return 'switch';
    case 'is_pattern_expression': return 'test';
    default: return 'use';
  }
}

/**
 * The call or constructor call a node is an argument of, with its position and name, or null.
 * @param {object} node
 * @returns {{call: object, index: number, keyword?: string}|null}
 */
function argumentOf(node) {
  const { parent } = holder(node, WRAPPERS);
  const list = parent && parent.type === 'argument' ? parent.parent : null;
  const call = list && list.type === 'argument_list' ? list.parent : null;
  if (!call || !['invocation_expression', 'object_creation_expression'].includes(call.type)) return null;
  const found = { call, index: list.namedNodes.filter((child) => child.type === 'argument').indexOf(parent) };
  if (parent.get('name')) found.keyword = parent.get('name').text;
  return found;
}

/**
 * What a call or constructor call is: its name, receiver, path, literal arguments, whether it is awaited, and whether
 * it is a constructor call.
 * @param {object} call an invocation_expression or object_creation_expression
 * @param {Function} unwrap
 * @returns {import('../core').CallDescriptor}
 */
function describeCall(call, unwrap) {
  const creation = call.type === 'object_creation_expression';
  const callee = creation ? call.get('type') : unwrap(call.get('function'));
  const args = callArguments(call, unwrap);
  const name = creation ? simpleName(callee) : calledName(callee);
  let receiver = null;
  if (!creation && callee && callee.type === 'member_access_expression') receiver = callee.get('expression').text;
  if (!creation && callee && callee.type === 'conditional_access_expression') receiver = callee.namedNodes[0].text;
  const outer = holder(call, WRAPPERS).parent;
  return {
    name,
    receiver,
    path: callee ? pathOf(callee.text, name) : [name],
    literals: literalArgs(args, LITERALS),
    awaited: Boolean(outer) && outer.type === 'await_expression',
    macro: false,
    construct: creation,
    typeArgs: typeArgsOf(callee),
    pos: call.start,
    end: call.end,
  };
}

/**
 * The type arguments written on the name a callee or created type ends in, like ["Order"] for _db.Set<Order>.
 * @param {object|null} callee
 * @returns {string[]}
 */
function typeArgsOf(callee) {
  let name = callee;
  if (callee && (callee.type === 'member_access_expression' || callee.type === 'member_binding_expression' || callee.type === 'qualified_name')) name = callee.get('name');
  if (callee && callee.type === 'conditional_access_expression') {
    const binding = callee.namedNodes.find((child) => child.type === 'member_binding_expression');
    name = binding && binding.get('name');
  }
  return name && name.type === 'generic_name' ? typeArgumentTexts(name.namedNodes.find((child) => child.type === 'type_argument_list')) : [];
}

/**
 * The arguments of a call or constructor call, with the name of each named argument.
 * @param {object} call
 * @param {Function} unwrap
 * @returns {{node: object|null, index: number, keyword?: string}[]}
 */
function callArguments(call, unwrap) {
  const list = call.namedNodes.find((child) => child.type === 'argument_list');
  return (list ? list.namedNodes.filter((child) => child.type === 'argument') : []).map((arg, index) => {
    const value = arg.namedNodes.find((child) => child.field !== 'name');
    const item = { node: value ? unwrap(value) : null, index };
    if (arg.get('name')) item.keyword = arg.get('name').text;
    return item;
  });
}

/**
 * A type as written, unless it is `var`.
 * @param {object|null} type
 * @returns {string|null}
 */
function explicitType(type) {
  return type && type.type !== 'implicit_type' ? type.text : null;
}

/**
 * The value a variable declarator is given, if any.
 * @param {object} declarator
 * @returns {object|null}
 */
function declaratorValue(declarator) {
  const name = declarator.get('name');
  return declarator.namedNodes.find((child) => child !== name && child.field !== 'name' && child.type !== 'bracketed_argument_list') || null;
}

/**
 * The type a declaration or expression has as written: its declared type, a method's return type, the type a `new`
 * builds or a cast. A `var` declaration takes the type of its value. A generic call's type argument, like Order in
 * QueryAsync<Order>(sql), is no type of its result, which may hold one Order or many; the call keeps it in typeArgs.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function typeOf(node, unwrap) {
  if (!node) return null;
  switch (node.type) {
    case 'parameter': case 'property_declaration': case 'declaration_pattern': case 'catch_declaration':
    case 'declaration_expression': case 'foreach_statement':
      return explicitType(node.get('type'));
    case 'method_declaration': case 'local_function_statement': return explicitType(node.get('returns') || node.get('type'));
    case 'variable_declaration': {
      const first = node.namedNodes.find((child) => child.type === 'variable_declarator');
      return explicitType(node.get('type')) || (first ? typeOf(declaratorValue(first), unwrap) : null);
    }
    case 'variable_declarator': {
      const declared = node.parent && node.parent.type === 'variable_declaration' ? explicitType(node.parent.get('type')) : null;
      return declared || typeOf(declaratorValue(node), unwrap);
    }
    case 'field_declaration': return typeOf(node.namedNodes.find((child) => child.type === 'variable_declaration'), unwrap);
    case 'assignment_expression': return typeOf(node.get('right'), unwrap);
    case 'object_creation_expression': return node.get('type') ? node.get('type').text : null;
    case 'cast_expression': return node.get('type') ? node.get('type').text : null;
    case 'as_expression': return node.get('right') ? node.get('right').text : null;
    case 'await_expression': case 'parenthesized_expression': return typeOf(node.namedNodes[0], unwrap);
    default: return null;
  }
}

/**
 * The value a declaring node gives its name: a declarator's value, an assignment's right side, or the node itself.
 * @param {object} node
 * @returns {object|null}
 */
function valueOf(node) {
  if (node.type === 'variable_declarator') return declaratorValue(node);
  if (node.type === 'assignment_expression') return node.get('right');
  return node;
}

/**
 * The plain text of a string literal with no interpolation, or null.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function plainString(node, unwrap) {
  const parts = node && stringParts(node, unwrap);
  return parts && parts.length === 1 && 'text' in parts[0] ? parts[0].text : null;
}

/**
 * The members an anonymous object sets: `name = value`, or a name taken from the value, like Status for order.Status.
 * @param {object} expr an anonymous_object_creation_expression
 * @returns {{name: string, value: object|null}[]}
 */
function anonymousMembers(expr) {
  const groups = [[]];
  for (const child of expr.nodes.slice(2, -1)) {
    if (child.type === ',') groups.push([]);
    else if (!/comment$/.test(child.type)) groups[groups.length - 1].push(child);
  }
  return groups.filter((group) => group.length).map((group) => {
    const equals = group.findIndex((child) => child.type === '=');
    if (equals > 0) return { name: group[0].text, value: group[equals + 1] || null };
    const only = group[group.length - 1];
    const name = only.type === 'member_access_expression' ? simpleName(only.get('name')) : only.text;
    return { name, value: only };
  });
}

/**
 * The members an anonymous object or an object initializer sets, with the plain string value of each member that
 * has one.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').LiteralShape|null}
 */
function literalShape(node, unwrap) {
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr) return null;
  let members = null;
  if (expr.type === 'anonymous_object_creation_expression') members = anonymousMembers(expr);
  const initializer = ['object_creation_expression', 'implicit_object_creation_expression'].includes(expr.type) ? expr.namedNodes.find((child) => child.type === 'initializer_expression') : expr.type === 'initializer_expression' ? expr : null;
  if (initializer) {
    members = initializer.namedNodes.filter((child) => child.type === 'assignment_expression' && child.get('left')).map((child) => ({ name: simpleName(child.get('left')), value: child.get('right') }));
  }
  if (!members) return null;
  const shape = { fields: [], values: {} };
  for (const member of members) {
    shape.fields.push(member.name);
    const text = plainString(member.value && unwrap(member.value), unwrap);
    if (text !== null) shape.values[member.name] = text;
  }
  return shape;
}

/**
 * The parts of a string: its text, and each interpolated value as a name or an expression. Strings joined with + are
 * read too. A compound assignment like +=, which adds to the string held before, holds no string of its own.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').StringPart[]|null}
 */
function stringParts(node, unwrap) {
  if (node && node.type === 'assignment_expression' && (node.get('operator') || {}).type !== '=') return null;
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr) return null;
  if (expr.type === 'string_literal' || expr.type === 'raw_string_literal') {
    const content = expr.namedNodes.filter((child) => ['string_literal_content', 'escape_sequence', 'string_content', 'raw_string_content'].includes(child.type));
    return mergeParts(content.length ? content.map((child) => ({ text: child.text })) : [{ text: unquote(expr.text) }]);
  }
  if (expr.type === 'verbatim_string_literal') return [{ text: unquote(expr.text) }];
  if (expr.type === 'interpolated_string_expression') {
    return mergeParts(expr.namedNodes.flatMap((child) => {
      if (['string_content', 'escape_sequence', 'string_literal_content'].includes(child.type)) return [{ text: child.text }];
      if (child.type !== 'interpolation') return [];
      const inner = child.namedNodes.find((item) => !['interpolation_brace', 'interpolation_alignment_clause', 'interpolation_format_clause'].includes(item.type));
      return [holeOf(inner ? unwrap(inner) : null)];
    }));
  }
  if (expr.type !== 'binary_expression' || (expr.get('operator') || {}).type !== '+') return null;
  const left = unwrap(expr.get('left'));
  const right = unwrap(expr.get('right'));
  return joinParts(stringParts(left, unwrap), stringParts(right, unwrap), [holeOf(left), holeOf(right)]);
}

/**
 * The attributes written on a declaration or parameter, as text.
 * @param {object} node
 * @returns {string[]}
 */
function attributeTexts(node) {
  return node.namedNodes.filter((child) => child.type === 'attribute_list').map((child) => child.text);
}

/**
 * The fields of a class, struct, record or interface: a record's positional parameters, its properties, and its
 * fields.
 * @param {object} node
 * @returns {{name: string, type: string|null, marks: string[]}[]}
 */
function declaredFields(node) {
  const fields = [];
  const parameters = node.namedNodes.find((child) => child.type === 'parameter_list');
  for (const param of parameters ? parameters.namedNodes.filter((child) => child.type === 'parameter' && child.get('name')) : []) {
    fields.push({ name: param.get('name').text, type: explicitType(param.get('type')), marks: attributeTexts(param) });
  }
  const body = node.get('body') || node.namedNodes.find((child) => child.type === 'declaration_list');
  for (const member of body ? body.namedNodes : []) {
    if (member.type === 'property_declaration' && member.get('name')) fields.push({ name: member.get('name').text, type: explicitType(member.get('type')), marks: attributeTexts(member) });
    if (member.type !== 'field_declaration') continue;
    const declaration = member.namedNodes.find((child) => child.type === 'variable_declaration');
    for (const declarator of declaration ? declaration.namedNodes.filter((child) => child.type === 'variable_declarator' && child.get('name')) : []) {
      fields.push({ name: declarator.get('name').text, type: explicitType(declaration.get('type')), marks: attributeTexts(member) });
    }
  }
  return fields;
}

/**
 * The instance methods a class, struct, record or interface declares: its method declarations that are not static.
 * @param {object} node
 * @returns {string[]}
 */
function declaredMethods(node) {
  const body = node.get('body') || node.namedNodes.find((child) => child.type === 'declaration_list');
  const isStatic = (member) => member.namedNodes.some((child) => child.type === 'modifier' && child.text === 'static');
  return (body ? body.namedNodes : []).filter((member) => member.type === 'method_declaration' && member.get('name') && !isStatic(member)).map((member) => member.get('name').text);
}

/**
 * The string values a class, struct or record keeps in its fields and properties where they are declared, const,
 * static or not, by name.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {Object<string, import('../core').StringPart[]>}
 */
function declaredConstants(node, unwrap) {
  const constants = {};
  const body = node.get('body') || node.namedNodes.find((child) => child.type === 'declaration_list');
  for (const member of body ? body.namedNodes : []) {
    const declaration = member.type === 'field_declaration' ? member.namedNodes.find((child) => child.type === 'variable_declaration') : null;
    const declarators = declaration ? declaration.namedNodes.filter((child) => child.type === 'variable_declarator' && child.get('name')) : [];
    const values = declarators.map((declarator) => [declarator.get('name').text, stringParts(declarator, unwrap)]);
    if (member.type === 'property_declaration' && member.get('name') && member.get('value')) values.push([member.get('name').text, stringParts(member.get('value'), unwrap)]);
    values.filter(([, parts]) => parts).forEach(([name, parts]) => { constants[name] = parts; });
  }
  return constants;
}

/**
 * Every class, struct, record and interface in a file, with its bases, attributes, fields, methods and the string
 * values it keeps, and whether it declares a primary constructor, a parameter list after its name. An interface's
 * methods are those it declares without a body.
 * @param {object} root
 * @param {Function} unwrap
 * @returns {import('../core').Declaration[]}
 */
function declarations(root, unwrap) {
  const found = [];
  const visit = (node) => {
    if (DECLARATIONS.has(node.type) && node.get('name')) {
      const bases = node.namedNodes.find((child) => child.type === 'base_list');
      found.push({
        name: node.get('name').text,
        fields: declaredFields(node),
        bases: bases ? bases.namedNodes.filter((child) => !/comment$/.test(child.type)).map((child) => child.text) : [],
        marks: attributeTexts(node),
        methods: declaredMethods(node),
        constants: declaredConstants(node, unwrap),
        ...(node.namedNodes.some((child) => child.type === 'parameter_list') ? { madeConstructor: true } : {}),
        start: node.start,
      });
    }
    node.nodes.forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * The names a file binds itself: each alias a using directive gives a namespace or type, like Db for
 * `using Db = Dapper.SqlMapper;`, with what it names as the module. Types are known by their names across the
 * codebase, so a plain using binds no name.
 * @param {object} root
 * @returns {import('../core').Binding[]}
 */
function bindings(root) {
  const found = [];
  const visit = (node) => {
    for (const child of node.namedNodes) {
      const alias = child.type === 'using_directive' ? child.text.match(/^\s*(?:global\s+)?using\s+(?:static\s+)?(\w+)\s*=\s*([^;]+?)\s*;/) : null;
      if (alias) found.push({ name: alias[1], module: alias[2], member: null });
      if (['namespace_declaration', 'file_scoped_namespace_declaration', 'declaration_list'].includes(child.type)) visit(child);
    }
  };
  visit(root);
  return found;
}

/**
 * The namespaces a file declares, nested ones written in full, the namespaces its plain using directives bring in,
 * those of them a global using directive brings into every file of the project, and the types its using static
 * directives bring in. Aliases are bindings and are left out.
 * @param {object} root
 * @returns {import('../core').ModuleFacts}
 */
function imports(root) {
  const facts = { namespaces: [], usings: [], statics: [], globalUsings: [] };
  const visit = (node, prefix) => {
    for (const child of node.namedNodes) {
      const using = child.type === 'using_directive' ? child.text.match(/^\s*(global\s+)?using\s+(static\s+)?(?:global::)?([\w.]+)\s*;/) : null;
      if (using) facts[using[2] ? 'statics' : 'usings'].push(using[3]);
      if (using && using[1] && !using[2]) facts.globalUsings.push(using[3]);
      else if (['namespace_declaration', 'file_scoped_namespace_declaration'].includes(child.type) && child.get('name')) {
        const name = prefix ? `${prefix}.${child.get('name').text}` : child.get('name').text;
        facts.namespaces.push(name);
        visit(child, name);
      } else if (child.type === 'declaration_list') visit(child, prefix);
    }
  };
  visit(root, '');
  return facts;
}

/**
 * The field a read of a variable reads or writes, or the call it is the receiver or an argument of.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {{field?: string, call?: object}}
 */
function describeUse(node, unwrap) {
  const { parent, child } = holder(node, WRAPPERS);
  const binding = parent && parent.type === 'conditional_access_expression' && child.field === 'condition' ? parent.namedNodes.find((item) => item.type === 'member_binding_expression') : null;
  if ((parent && parent.type === 'member_access_expression') || binding) {
    const outer = holder(parent, WRAPPERS);
    const safe = binding ? { nullSafe: true } : {};
    if (outer.parent && outer.parent.type === 'invocation_expression' && outer.child.field === 'function') return { call: { ...describeCall(outer.parent, unwrap), argIndex: -1 }, ...safe };
    return { field: simpleName((binding || parent).get('name')), ...safe };
  }
  const call = argumentCall((found) => describeCall(found, unwrap), argumentOf(node));
  return call ? { call } : {};
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function callable(node) {
  return FUNCTIONS.has(node.type) && Boolean(node.get('body') || node.namedNodes.find((child) => child.type === 'block' || child.type === 'arrow_expression_clause'));
}

/**
 * The first call in a node, outside lambdas.
 * @param {object} node
 * @returns {object|null}
 */
function firstCall(node) {
  if (node.type === 'invocation_expression') return node;
  if (FUNCTIONS.has(node.type)) return null;
  for (const child of node.namedNodes) {
    const found = firstCall(child);
    if (found) return found;
  }
  return null;
}

/**
 * The parameters a function declares, as written, with an extension method's this parameter kept apart as the
 * receiver, and a params array, which takes any number of arguments, last.
 * @param {object} fn
 * @returns {{params: import('../core').FlowFacts['params'], receiver: import('../core').FlowFacts['receiver']}}
 */
function paramsOf(fn) {
  const list = fn.get('parameters') || fn.namedNodes.find((child) => child.type === 'parameter_list');
  if (!list) return { params: [], receiver: null };
  if (list.type === 'implicit_parameter' || list.type === 'identifier') return { params: [{ name: list.text, type: null, attrs: [], default: null, optional: false, variadic: false }], receiver: null };
  let receiver = null;
  const params = [];
  for (const param of list.namedNodes.filter((child) => child.type === 'parameter' && child.get('name'))) {
    const type = param.get('type') ? param.get('type').text : null;
    const value = paramDefault(param);
    if (param.namedNodes.some((child) => child.type === 'modifier' && child.text === 'this')) receiver = { name: param.get('name').text, type };
    else params.push({ name: param.get('name').text, type, attrs: param.namedNodes.filter((child) => child.type === 'attribute_list').map((child) => child.text), default: value ? value.text : null, optional: Boolean(value), variadic: false });
  }
  const rest = list.nodes.some((child) => child.type === 'params') ? list.get('name') : null;
  if (rest) params.push({ name: rest.text, type: list.get('type') ? list.get('type').text : null, attrs: [], default: null, optional: false, variadic: true });
  return { params, receiver };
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
 * The fact of a call or `new`: what it is, what its arguments are and where its result goes; null for any other node.
 * @param {object} node
 * @param {Function} unwrap
 * @param {object} [reader] the rules from callReader, when they are already built
 * @returns {import('../core').CallFact|null}
 */
function callFactOf(node, unwrap, reader = null) {
  if (node.type !== 'invocation_expression' && node.type !== 'object_creation_expression') return null;
  return callFact(node, callArguments(node, unwrap), resultNode(node, WRAPPERS, RESULT_PASSES), reader || callReader(unwrap));
}

/**
 * The site a node is, if the syntax alone shows what is done to a value there. Task.Result waits for a call rather
 * than reading data from what it gives back, so it is no field site.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {import('../core').FlowSite|null}
 */
function siteOf(node, unwrap) {
  const { parent, child } = holder(node, WRAPPERS);
  const first = node.namedNodes.find((item) => item.type !== 'comment');
  switch (node.type) {
    case 'anonymous_object_creation_expression': return { kind: 'object', start: node.start, end: node.end };
    case 'initializer_expression': return parent && parent.type === 'object_creation_expression' ? { kind: 'object', start: node.start, end: node.end } : null;
    case 'with_expression': return first ? { kind: 'spread', start: first.start, end: first.end } : null;
    case 'element_access_expression': {
      const value = node.get('expression');
      const ranged = node.namedNodes.find((item) => item.type === 'bracketed_argument_list' && item.namedNodes.some((arg) => arg.namedNodes.some((inner) => inner.type === 'range_expression')));
      return value && ranged ? { kind: 'slice', start: value.start, end: value.end, at: ranged.start } : null;
    }
    case 'throw_statement': case 'throw_expression': return first ? { kind: 'throw', start: first.start, end: first.end } : null;
    case 'assignment_expression': {
      const left = unwrap(node.get('left'));
      const right = node.get('right');
      const member = left && ['member_access_expression', 'element_access_expression'].includes(left.type);
      return member && right && !(parent && parent.type === 'initializer_expression') ? { kind: 'write', target: left.text, start: right.start, end: right.end } : null;
    }
    case 'member_access_expression': {
      const object = node.get('expression');
      const called = parent && parent.type === 'invocation_expression' && child.field === 'function';
      const assigned = parent && parent.type === 'assignment_expression' && child.field === 'left';
      const name = node.get('name');
      if (object && object.type === 'this' && !called && !assigned) return { kind: 'member', target: node.text, start: node.start, end: node.end };
      return object && name && name.text !== 'Result' && isCallResult(object) && !called && !assigned ? { kind: 'field', target: name.text, start: node.start, end: node.end } : null;
    }
    default: return null;
  }
}

/**
 * Whether an expression is the result of a call, awaited or not, like GetAsync(url) in (await _http.GetAsync(url)).Content.
 * @param {object} node
 * @returns {boolean}
 */
function isCallResult(node) {
  let inner = node;
  while (inner && ['parenthesized_expression', 'await_expression'].includes(inner.type)) inner = inner.namedNodes.find((item) => item.type !== 'comment');
  return Boolean(inner) && inner.type === 'invocation_expression';
}

/**
 * The guards, error handlers, transaction scopes, returns, sites, parameters and attributes of a function. A returned
 * choice, like `return user is null ? NotFound() : Ok(user);`, is a guard when only one branch reads what its test
 * reads: the other branch is the way out. Any other choice, like `user != null ? user.Name : null`, is a guard whose
 * branches go on.
 * @param {object} fn
 * @param {Function} unwrap
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn, unwrap) {
  const exitOf = (node) => EXITS[node.type] || null;
  const transaction = (header) => {
    const call = header.map(firstCall).find(Boolean);
    const described = call && describeCall(call, unwrap);
    return described && TRANSACTION_CALL.test(described.name) ? described : null;
  };
  const reader = callReader(unwrap);
  return collectFacts(fn, {
    identifiers: IDENTIFIERS,
    isRead,
    callable,
    params: paramsOf,
    attachments: () => fn.namedNodes.filter((child) => child.type === 'attribute_list').map((child) => child.text),
    registration: () => argumentCall((call) => describeCall(call, unwrap), argumentOf(fn)),
    guardOf: (node) => {
      if (node.type === 'if_statement') return { test: node.get('condition'), exits: branchExit(node.get('consequence'), exitOf), runsWhen: true };
      if (node.type === 'conditional_expression') {
        const { parent } = holder(node, WRAPPERS);
        const returned = parent && ['return_statement', 'arrow_expression_clause'].includes(parent.type);
        if (!returned) return { test: node.get('condition'), exits: null, runsWhen: true };
        const runsWhen = choiceExit(node.get('condition'), node.get('consequence'), node.get('alternative'), IDENTIFIERS);
        return runsWhen === null ? null : { test: node.get('condition'), exits: 'return', runsWhen };
      }
      const right = node.type === 'binary_expression' ? unwrap(node.get('right')) : null;
      return right && right.type === 'throw_expression' && (node.get('operator') || {}).type === '??' ? { test: node.get('left'), exits: 'throw', runsWhen: false, kind: 'null', binds: true } : null;
    },
    subject: (test) => paramTest(test, unwrap),
    tests: TESTS,
    siteOf: (node) => siteOf(node, unwrap),
    tryOf: (node) => {
      if (node.type !== 'try_statement') return null;
      const handlers = node.namedNodes.filter((child) => child.type === 'catch_clause').map((handler) => {
        const declaration = handler.namedNodes.find((child) => child.type === 'catch_declaration');
        const type = declaration && declaration.get('type');
        return { type: type ? type.text : null, kind: catchKind(handler.get('body'), exitOf) };
      });
      return tryFact(node, node.get('body'), handlers);
    },
    scopeOf: (node) => {
      if (node.type === 'using_statement') {
        const call = transaction(node.namedNodes.filter((child) => child.field !== 'body'));
        return call ? { start: node.start, end: node.end, kind: 'transaction', call } : null;
      }
      if (node.type !== 'local_declaration_statement' || !node.nodes.some((child) => !child.named && child.type === 'using')) return null;
      const call = transaction(node.namedNodes);
      return call ? { start: node.start, end: blockEnd(node), kind: 'transaction', call } : null;
    },
    returnOf: (node) => {
      if (node.type === 'return_statement' || node.type === 'arrow_expression_clause') return node.namedNodes[0] || node.nodes.find((child) => child.type === 'this') || node;
      return node.field === 'body' && node.parent && node.parent.type === 'lambda_expression' && node.type !== 'block' ? node : null;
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
  switch (node.type) {
    case 'compilation_unit': case 'block': case 'declaration_list': case 'switch_body': case 'initializer_expression':
    case 'switch_expression': case 'namespace_declaration': case 'file_scoped_namespace_declaration':
      return node.namedNodes.filter((child) => child.field !== 'name');
    case 'switch_section': return node.namedNodes.filter((child) => /statement$|^block$/.test(child.type));
    case 'anonymous_object_creation_expression': return null;
    default: return null;
  }
}

/**
 * The name a function is known by where it is defined.
 * @param {object} fn
 * @returns {string}
 */
function ownName(fn) {
  if (fn.type === 'accessor_declaration') {
    const property = fn.parent && fn.parent.parent;
    const name = property && property.get('name');
    return `${name ? name.text : '(property)'}.${(fn.get('name') || fn).text}`;
  }
  if (fn.type === 'constructor_declaration') return 'constructor';
  if (fn.type === 'destructor_declaration') return 'destructor';
  if (fn.type === 'operator_declaration' || fn.type === 'conversion_operator_declaration') return 'operator';
  const name = fn.get('name');
  if (name) return name.text;
  const { parent, child } = holder(fn, WRAPPERS);
  if (!parent) return '(lambda)';
  if (parent.type === 'variable_declarator') return (parent.get('name') || parent).text;
  if (parent.type === 'assignment_expression' && child.field === 'right') return parent.get('left').text.slice(0, 40);
  if (parent.type === 'argument' && parent.parent && parent.parent.parent && parent.parent.parent.type === 'invocation_expression') {
    const callee = parent.parent.parent.get('function').text;
    return `(callback to ${callee.length > 40 ? `${callee.slice(0, 37)}...` : callee})`;
  }
  return '(lambda)';
}

/**
 * Whether a constructor only stores what it was given, like the dependency-injection constructors every service
 * has. Those look alike by design and can't be shared, so they are not compared.
 * @param {object} node
 * @returns {boolean}
 */
function isWiring(node) {
  if (node.type !== 'constructor_declaration') return false;
  const body = node.get('body');
  if (!body) return true;
  const statements = body.type === 'block' ? body.namedNodes.filter((child) => child.type !== 'comment') : [body];
  return statements.every((statement) => {
    const expr = statement.namedNodes[0];
    if (!expr || expr.type !== 'assignment_expression' || assignmentStep(expr) !== 'assign') return false;
    const right = expr.get('right');
    return right.type === 'identifier' || (right.type === 'binary_expression' && right.get('left').type === 'identifier' && right.get('right').type === 'throw_expression');
  });
}

/**
 * Whether an expression is made only of literal values: strings, numbers, and arrays of them.
 * @param {object} node
 * @returns {boolean}
 */
function isLiteral(node) {
  if (STRINGS.has(node.type)) return node.type !== 'interpolated_string_expression';
  if (/literal$/.test(node.type)) return true;
  if (['initializer_expression', 'implicit_array_creation_expression', 'collection_expression', 'collection_element', 'expression_element', 'prefix_unary_expression'].includes(node.type)) return node.namedNodes.filter((child) => child.type !== 'comment').every(isLiteral);
  return false;
}

/**
 * Whether a class member only declares data: an auto-property like { get; set; } or a field with no starting value or a literal one.
 * A row of those describes a shape rather than doing anything, so it isn't lined up against other rows.
 * @param {object} node
 * @returns {boolean}
 */
function isDeclarationOnly(node) {
  if (node.type === 'property_declaration') {
    const accessors = node.get('accessors');
    return Boolean(accessors) && !node.get('value') && accessors.namedNodes.every((accessor) => accessor.type !== 'accessor_declaration' || !accessor.get('body'));
  }
  if (node.type === 'field_declaration') {
    return node.namedNodes.filter((child) => child.type === 'variable_declaration').every((declaration) => declaration.namedNodes.filter((child) => child.type === 'variable_declarator').every((declarator) => declarator.namedNodes.length === 1 || isLiteral(declarator.namedNodes[declarator.namedNodes.length - 1])));
  }
  return false;
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isFunction(node) {
  return callable(node) && !isWiring(node);
}

/**
 * The function's name with its enclosing types and functions, like "OrderService.Total > AddLine".
 * @param {object} fn
 * @returns {string}
 */
function qualifiedName(fn) {
  let name = ownName(fn);
  for (let node = fn.parent; node; node = node.parent) {
    if (CLASSES.has(node.type)) name = `${node.get('name').text}.${name}`;
    else if (isFunction(node)) name = `${ownName(node)} > ${name}`;
  }
  return name;
}

module.exports = adapter({
  name: 'C#',
  attachments: new Set(['attribute_list']),
  pattern: /\.cs$/,
  skipped: /(^|\/)(bin|obj|packages|node_modules|Migrations|TestResults)\/|\.(Designer|designer|g|g\.i|generated|AssemblyInfo|AssemblyAttributes)\.cs$|(^|\/)(AssemblyInfo|GlobalUsings)\.cs$/,
  tests: /(^|\/)[^/]*\.(Tests?|UnitTests|IntegrationTests|Specs?)\/|(^|\/)(tests?|Tests?)\/|(Tests?|Specs?)\.cs$/,
  flowOnly: /^(?!(.*\/)?(bin|obj|packages|node_modules)\/)(.*\/)?GlobalUsings\.cs$/,
  grammar: 'tree-sitter-c_sharp.wasm',
  known: KNOWN,
  identifiers: IDENTIFIERS,
  strings: STRINGS,
  interpolations: new Set(['interpolation']),
  numbers: new Set(['integer_literal', 'real_literal']),
  wrappers: WRAPPERS,
  isNoise,
  stepOf,
  stepName: (node, step, unwrap) => (node.type === 'invocation_expression' ? calledName(unwrap(node.get('function'))) : step),
  runOf,
  skippedInRow: (node) => isWiring(node) || isDeclarationOnly(node),
  isFunction,
  qualifiedName,
  flowEvents: (fn, unwrap, options) => collectFlow(fn, (node, record) => defineAll(node, record, unwrap), isRead, (node) => useKind(node, unwrap), IDENTIFIERS, (node) => describeUse(node, unwrap), options),
  flowFacts,
  describeCall,
  callFact: callFactOf,
  callable,
  typeOf,
  declarations,
  bindings,
  imports,
  scope: { kind: 'namespaces', separator: '.' },
  literalShape,
  stringParts,
  vocab: VOCAB,
  codeLines: (text) => countCode(text, ['//', '/*', '*', '#region', '#endregion', '#pragma', '#nullable']),
});
