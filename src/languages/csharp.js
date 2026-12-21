const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, catchKind, tryFact, paramTest, blockEnd, countCode, holder, pathOf } = require('./treesitter');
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
    case 'foreach_statement': return bind(targets(node.get('left')), 'element', () => defDetails(node, node.get('right'), node.get('type')));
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
 * What a call or constructor call is: its name, receiver, path, literal arguments, and whether it is awaited.
 * @param {object} call an invocation_expression or object_creation_expression
 * @param {Function} unwrap
 * @returns {import('../core').CallDescriptor}
 */
function describeCall(call, unwrap) {
  const creation = call.type === 'object_creation_expression';
  const callee = creation ? call.get('type') : unwrap(call.get('function'));
  const list = call.namedNodes.find((child) => child.type === 'argument_list');
  const args = (list ? list.namedNodes.filter((child) => child.type === 'argument') : []).map((arg, index) => {
    const value = arg.namedNodes.find((child) => child.field !== 'name');
    const item = { node: value ? unwrap(value) : null, index };
    if (arg.get('name')) item.keyword = arg.get('name').text;
    return item;
  });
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
  const binding = parent && parent.type === 'conditional_access_expression' && child.field === 'condition' ? parent.namedNodes.find((item) => item.type === 'member_binding_expression') : null;
  if ((parent && parent.type === 'member_access_expression') || binding) {
    const outer = holder(parent, WRAPPERS);
    if (outer.parent && outer.parent.type === 'invocation_expression' && outer.child.field === 'function') return { call: { ...describeCall(outer.parent, unwrap), argIndex: -1 } };
    return { field: simpleName((binding || parent).get('name')) };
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
 * receiver.
 * @param {object} fn
 * @returns {{params: import('../core').FlowFacts['params'], receiver: import('../core').FlowFacts['receiver']}}
 */
function paramsOf(fn) {
  const list = fn.get('parameters') || fn.namedNodes.find((child) => child.type === 'parameter_list');
  if (!list) return { params: [], receiver: null };
  if (list.type === 'implicit_parameter' || list.type === 'identifier') return { params: [{ name: list.text, type: null, attrs: [], default: null }], receiver: null };
  let receiver = null;
  const params = [];
  for (const param of list.namedNodes.filter((child) => child.type === 'parameter' && child.get('name'))) {
    const type = param.get('type') ? param.get('type').text : null;
    if (param.namedNodes.some((child) => child.type === 'modifier' && child.text === 'this')) receiver = { name: param.get('name').text, type };
    else params.push({ name: param.get('name').text, type, attrs: param.namedNodes.filter((child) => child.type === 'attribute_list').map((child) => child.text), default: paramDefault(param) ? paramDefault(param).text : null });
  }
  return { params, receiver };
}

/**
 * The guards, error handlers, transaction scopes, returns, parameters and attributes of a function.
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
  return collectFacts(fn, {
    identifiers: IDENTIFIERS,
    isRead,
    callable,
    params: paramsOf,
    attachments: () => fn.namedNodes.filter((child) => child.type === 'attribute_list').map((child) => child.text),
    registration: () => argumentCall((call) => describeCall(call, unwrap), argumentOf(fn)),
    guardOf: (node) => {
      if (node.type === 'if_statement') return { test: node.get('condition'), exits: branchExit(node.get('consequence'), exitOf), runsWhen: true };
      const right = node.type === 'binary_expression' ? unwrap(node.get('right')) : null;
      return right && right.type === 'throw_expression' && (node.get('operator') || {}).type === '??' ? { test: node.get('left'), exits: 'throw', runsWhen: false } : null;
    },
    subject: (test) => paramTest(test, unwrap),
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
      if (node.type === 'return_statement' || node.type === 'arrow_expression_clause') return node.namedNodes[0] || node;
      return node.field === 'body' && node.parent && node.parent.type === 'lambda_expression' && node.type !== 'block' ? node : null;
    },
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
  callable,
  codeLines: (text) => countCode(text, ['//', '/*', '*', '#region', '#endregion', '#pragma', '#nullable']),
});
