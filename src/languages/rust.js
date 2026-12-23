const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, catchKind, tryFact, paramTest, blockEnd, countCode, holder, pathOf, mergeParts, holeOf, callFact, resultNode, typeArgumentTexts } = require('./treesitter');
const { TRANSACTION_CALL } = require('../core');

const KNOWN = new Set([
  // Option, Result and their variants
  'Some', 'None', 'Ok', 'Err', 'Option', 'Result', 'Self', 'self', 'Default', 'default',
  'unwrap', 'unwrap_or', 'unwrap_or_default', 'unwrap_or_else', 'expect', 'ok', 'ok_or', 'ok_or_else', 'map_err',
  'and_then', 'or_else', 'is_some', 'is_none', 'is_ok', 'is_err', 'as_ref', 'as_mut', 'as_deref', 'take', 'replace',
  'copied', 'cloned', 'clone', 'to_owned', 'to_string', 'into', 'from', 'try_into', 'try_from', 'as_str', 'parse',
  // iterators
  'iter', 'iter_mut', 'into_iter', 'map', 'filter', 'filter_map', 'flat_map', 'flatten', 'find', 'find_map', 'any',
  'all', 'position', 'fold', 'sum', 'count', 'min', 'max', 'min_by_key', 'max_by_key', 'collect', 'enumerate', 'zip',
  'chain', 'rev', 'skip', 'take_while', 'skip_while', 'last', 'next', 'peekable', 'for_each', 'partition', 'windows',
  'chunks', 'sort', 'sort_by', 'sort_by_key', 'dedup', 'retain', 'extend', 'drain', 'join', 'split',
  // collections and strings
  'Vec', 'HashMap', 'HashSet', 'BTreeMap', 'BTreeSet', 'String', 'Box', 'Rc', 'Arc', 'new', 'with_capacity',
  'push', 'pop', 'insert', 'remove', 'get', 'get_mut', 'contains', 'contains_key', 'entry', 'or_insert',
  'or_insert_with', 'or_default', 'keys', 'values', 'values_mut', 'len', 'is_empty', 'first', 'clear',
  'starts_with', 'ends_with', 'trim', 'to_lowercase', 'to_uppercase', 'chars', 'lines', 'format',
  // numbers
  'abs', 'saturating_sub', 'saturating_add', 'checked_sub', 'checked_add', 'clamp', 'pow', 'max_by', 'min_by',
  // serde
  'serde_json', 'to_value', 'from_value', 'from_str', 'to_string_pretty', 'Value',
]);
const MACROS = new Set(['vec', 'format', 'println', 'eprintln', 'print', 'write', 'writeln', 'panic', 'assert', 'assert_eq',
  'assert_ne', 'debug_assert', 'matches', 'json', 'unreachable', 'todo', 'unimplemented']);
const LABEL_IDENTIFIERS = new Set(['identifier', 'field_identifier', 'type_identifier', 'shorthand_field_identifier', 'primitive_type']);
const FLOW_IDENTIFIERS = new Set(['identifier']);
const WRAPPERS = { parenthesized_expression: null, reference_expression: 'value' };
const NOISE = new Set(['line_comment', 'block_comment', 'attribute_item', 'inner_attribute_item', 'use_declaration',
  'extern_crate_declaration', 'visibility_modifier', 'mutable_specifier', 'lifetime', 'type_parameters', 'type_arguments',
  'where_clause', 'empty_statement']);
const NOISE_FIELDS = new Set(['return_type', 'type_parameters', 'type_arguments']);
const FUNCTIONS = new Set(['function_item', 'closure_expression']);
const LOOPS = new Set(['for_expression', 'while_expression', 'loop_expression']);
const STRINGS = new Set(['string_literal', 'raw_string_literal', 'char_literal', 'line_comment', 'block_comment']);
const LITERALS = { string: new Set(['string_literal', 'raw_string_literal']), bool: new Set(['boolean_literal']), null: new Set(), number: new Set(['integer_literal', 'float_literal']) };
const EXITS = { return_expression: 'return', break_expression: 'break', continue_expression: 'continue' };
const PANICS = new Set(['panic', 'unreachable', 'todo', 'unimplemented']);
const RESULT_PASSES = new Set(['await_expression', 'try_expression']);
const VOCAB = {
  wrappers: new Set(['Option', 'Result', 'Box', 'Rc', 'Arc', 'Cow', 'Json', 'Path', 'Query']),
  collections: new Set(['Vec', 'VecDeque', 'HashSet', 'BTreeSet', 'LinkedList', 'BinaryHeap']),
  primitives: new Set(['i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64', 'bool', 'char', 'str', 'String', '()', 'Self']),
  stdlibPorts: new Map([['std::fs', 'file'], ['fs', 'file'], ['File', 'file'], ['std::net', 'net'], ['TcpStream', 'net'], ['TcpListener', 'net'], ['UdpSocket', 'net'], ['std::process', 'process'], ['Command', 'process'], ['tokio::fs', 'file'], ['tokio::net', 'net'], ['tokio::process', 'process']]),
  textCalls: new Set(['format', 'format_args', 'concat', 'print', 'println', 'eprint', 'eprintln', 'write', 'writeln', 'panic', 'Path', 'PathBuf', 'std::path', 'Url', 'url']),
  asyncCalls: new Set([
    'tokio::time', 'tokio::spawn', 'tokio::task', 'tokio::join', 'tokio::try_join', 'tokio::select', 'tokio::sync', 'futures::future',
    'futures::join', 'futures::try_join', 'futures::select', 'futures::stream', 'futures::executor', 'std::thread', 'async_std::task',
  ]),
  wrapperCalls: new Set(['Ok', 'Some']),
  classValues: false,
  opNames: new Map([
    ['filter', 'FILTER'], ['filter_map', 'FILTER'], ['retain', 'FILTER'], ['map', 'MAP'], ['flat_map', 'MAP'], ['sort', 'SORT'], ['sort_by', 'SORT'],
    ['sort_by_key', 'SORT'], ['sort_unstable', 'SORT'], ['skip', 'PAGINATE'], ['take', 'PAGINATE'], ['sum', 'AGGREGATE'], ['count', 'AGGREGATE'],
    ['fold', 'AGGREGATE'], ['min', 'AGGREGATE'], ['max', 'AGGREGATE'], ['serde_json::from_str', 'PARSE'], ['serde_json::from_value', 'PARSE'],
    ['serde_json::from_slice', 'PARSE'], ['parse', 'PARSE'], ['serde_json::to_string', 'SERIALIZE'], ['serde_json::to_value', 'SERIALIZE'],
    ['serde_json::to_vec', 'SERIALIZE'], ['serde_json::to_string_pretty', 'SERIALIZE'], ['unwrap', 'CRASH'], ['expect', 'CRASH'],
    ['map_err', 'CONVERT'], ['ok', 'SWALLOW'], ['ok_or', 'NULL_GUARD'], ['ok_or_else', 'NULL_GUARD'],
  ]),
  builtinMethods: new Set([
    'clone', 'to_string', 'to_owned', 'into', 'iter', 'iter_mut', 'into_iter', 'len', 'is_empty', 'push', 'push_str', 'pop', 'get', 'get_mut',
    'insert', 'remove', 'contains', 'contains_key', 'as_str', 'as_ref', 'as_mut', 'as_deref', 'is_some', 'is_none', 'is_ok', 'is_err', 'and_then',
    'or_else', 'collect', 'extend', 'trim', 'split', 'join', 'chars', 'bytes', 'lock', 'borrow', 'borrow_mut', 'first', 'last', 'keys', 'values',
    'entry', 'or_insert', 'starts_with', 'ends_with', 'to_lowercase', 'to_uppercase', 'replace', 'eq', 'cmp', 'fmt',
  ]),
  bareFields: false,
  errorValues: true,
  textMethods: new Set(['starts_with', 'ends_with', 'contains', 'replace', 'replacen', 'split', 'strip_prefix', 'strip_suffix', 'trim_start_matches', 'trim_end_matches', 'find', 'rfind', 'matches', 'join', 'push_str']),
  searchMethods: new Set(['starts_with', 'ends_with', 'contains', 'replace', 'replacen', 'split', 'strip_prefix', 'strip_suffix', 'trim_start_matches', 'trim_end_matches', 'find', 'rfind', 'matches']),
  memoryTypes: new Set(['Vec', 'VecDeque', 'HashMap', 'HashSet', 'BTreeMap', 'BTreeSet', 'LinkedList', 'BinaryHeap', 'String']),
  continuations: new Set(),
  cancelTypes: new Set(),
};
const TESTS = { type: /(?!)/, null: /\.is_none\s*\(\s*\)|\.is_some\s*\(\s*\)|\bNone\b|\bSome\s*\(/, joins: ['||', '&&'] };

/** Set by sourceFiles: whether #[cfg(test)] items are read. */
const options = { includeTests: false };

/**
 * Whether an attribute is #[cfg(test)] or #[test].
 * @param {object} node
 * @returns {boolean}
 */
function isTestAttribute(node) {
  return ['attribute_item', 'inner_attribute_item'].includes(node.type) && /^#!?\[\s*(cfg\s*\(\s*test\s*\)|test)\s*\]$/.test(node.text.replace(/\s+/g, ''));
}

/**
 * Whether an item is marked as test-only by the attributes in front of it. Rust keeps unit tests inline in
 * a #[cfg(test)] mod, so test files can't be skipped by path alone.
 * @param {object} node
 * @returns {boolean}
 */
function isTestItem(node) {
  if (options.includeTests || !node.parent || !node.type.endsWith('_item')) return false;
  const siblings = node.parent.nodes;
  for (let i = siblings.indexOf(node) - 1; i >= 0; i -= 1) {
    const sibling = siblings[i];
    if (sibling.type === 'line_comment' || sibling.type === 'block_comment') continue;
    if (sibling.type !== 'attribute_item') return false;
    if (isTestAttribute(sibling)) return true;
  }
  return false;
}

/**
 * Whether a whole file is test-only (#![cfg(test)] at the top).
 * @param {object} root
 * @returns {boolean}
 */
function isTestFile(root) {
  return !options.includeTests && root.nodes.some((child) => child.type === 'inner_attribute_item' && isTestAttribute(child));
}

/**
 * A type annotation: the `type` field of a parameter, let, field or impl, but not the variant name in a pattern
 * like Some(x), which is an identifier.
 * @param {object} node
 * @returns {boolean}
 */
function isTypeAnnotation(node) {
  return node.field === 'type' && !['identifier', 'scoped_identifier'].includes(node.type);
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isNoise(node) {
  return NOISE.has(node.type) || NOISE_FIELDS.has(node.field) || isTypeAnnotation(node) || isTestItem(node);
}

/**
 * The last segment of a path or name, like `push` for `events.push` or `new` for `Vec::new`.
 * @param {object} callee
 * @returns {string}
 */
function lastName(callee) {
  if (!callee) return '';
  if (callee.type === 'field_expression') return (callee.get('field') || callee).text;
  if (callee.type === 'scoped_identifier') return (callee.get('name') || callee).text;
  if (callee.type === 'generic_function') return lastName(callee.get('function'));
  return callee.text;
}

/**
 * A short name for what a call does: a known function or method, or a generic call.
 * @param {object} callee
 * @returns {string}
 */
function calleeName(callee) {
  if (!callee) return 'call';
  const name = lastName(callee);
  if (callee.type === 'field_expression') return KNOWN.has(name) ? name : 'method';
  if (callee.type === 'scoped_identifier') {
    const path = callee.get('path');
    if (path && KNOWN.has(path.text) && KNOWN.has(name)) return `${path.text}::${name}`;
    return KNOWN.has(name) ? name : 'call';
  }
  return KNOWN.has(name) ? name : 'call';
}

/**
 * @param {object} node a macro_invocation
 * @returns {string}
 */
function macroName(node) {
  const name = (node.get('macro') || node).text;
  return MACROS.has(name) ? `${name}!` : 'macro';
}

/**
 * @param {object} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function stepOf(node, unwrap) {
  switch (node.type) {
    case 'call_expression': return calleeName(unwrap(node.get('function')));
    case 'macro_invocation': return macroName(node);
    case 'await_expression': return 'await';
    case 'try_expression': return '?';
    case 'return_expression': return 'return';
    case 'if_expression': return 'if';
    case 'match_expression': return 'switch';
    case 'let_declaration': case 'assignment_expression': return 'assign';
    case 'compound_assignment_expr': return 'accumulate';
    case 'struct_expression': return 'build object';
    case 'array_expression': return 'build array';
    case 'break_expression': return 'break';
    case 'continue_expression': return 'continue';
    default:
      if (LOOPS.has(node.type)) return 'loop';
      return null;
  }
}

/**
 * The name actually called, for showing in the report.
 * @param {object} node
 * @param {string} step
 * @param {Function} unwrap
 * @returns {string}
 */
function stepName(node, step, unwrap) {
  if (node.type === 'call_expression') return lastName(unwrap(node.get('function'))) || step;
  if (node.type === 'macro_invocation') return `${(node.get('macro') || node).text}!`;
  return step;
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
    case 'try_expression': return `try:${valueKind(expr.namedNodes[0], unwrap)}`;
    case 'call_expression': return `call:${calleeName(unwrap(expr.get('function')))}`;
    case 'macro_invocation': return `macro:${macroName(expr)}`;
    case 'struct_expression': return 'object';
    case 'array_expression': case 'tuple_expression': return 'array';
    case 'field_expression': case 'index_expression': return 'field';
    case 'binary_expression': return `op:${expr.nodes.filter((child) => !child.named).map((child) => child.type).join(' ')}`;
    case 'unary_expression': return `unary:${(expr.nodes.find((child) => !child.named) || {}).type}`;
    case 'if_expression': case 'match_expression': return 'choice';
    case 'identifier': case 'scoped_identifier': return 'copy';
    case 'closure_expression': return 'function';
    case 'block': return 'block';
    case 'string_literal': case 'raw_string_literal': case 'char_literal': case 'integer_literal': case 'float_literal': case 'boolean_literal': return 'literal';
    default: return 'value';
  }
}

/**
 * The identifiers a pattern binds.
 * @param {object} pattern
 * @returns {object[]}
 */
function targets(pattern) {
  if (!pattern) return [];
  switch (pattern.type) {
    case 'identifier': return [pattern];
    case 'shorthand_field_identifier': return [pattern];
    case 'tuple_struct_pattern': return pattern.namedNodes.filter((child) => child.field !== 'type').flatMap(targets);
    case 'struct_pattern': return pattern.namedNodes.filter((child) => child.field !== 'type').flatMap(targets);
    case 'field_pattern': return pattern.get('pattern') ? targets(pattern.get('pattern')) : pattern.namedNodes.filter((child) => child.type === 'shorthand_field_identifier');
    case 'tuple_pattern': case 'slice_pattern': case 'ref_pattern': case 'mut_pattern': case 'reference_pattern':
    case 'or_pattern': case 'match_pattern': case 'captured_pattern':
      return pattern.namedNodes.flatMap(targets);
    default: return [];
  }
}

/**
 * Records the variables a node defines, and returns the identifiers that were names rather than reads. A const or
 * static written inside a function is a definition only when the events carry details, for the consistency input, so
 * the duplication fingerprint stays as it was.
 * @param {object} node
 * @param {Function} record
 * @param {Function} unwrap
 * @param {import('../core').FlowEventOptions} [options]
 * @returns {object[]}
 */
function define(node, record, unwrap, options = {}) {
  const bind = (list, what, details) => {
    list.forEach((id) => record(id.text, id.start, 'def', what, details));
    return list;
  };
  switch (node.type) {
    case 'parameters': case 'closure_parameters':
      return node.namedNodes.flatMap((param) => (param.type === 'parameter' ? bind(targets(param.get('pattern')), 'param', () => defDetails(param, null, param.get('type'))) : bind(targets(param), 'param', () => defDetails(param, null, null))));
    case 'let_declaration': {
      const value = node.get('value');
      const pattern = node.get('pattern');
      if (!value) return targets(pattern);
      return bind(targets(pattern), pattern && pattern.type === 'identifier' ? valueKind(value, unwrap) : `unpack:${valueKind(value, unwrap)}`, () => defDetails(node, value, node.get('type')));
    }
    case 'let_condition': return bind(targets(node.get('pattern')), `match:${valueKind(node.get('value'), unwrap)}`, () => defDetails(node, node.get('value'), null));
    case 'match_arm': {
      const match = node.parent && node.parent.parent;
      return bind(targets(node.get('pattern')), 'match', () => defDetails(node, match && match.type === 'match_expression' ? match.get('value') : null, null));
    }
    case 'assignment_expression': {
      const left = node.get('left');
      return left && left.type === 'identifier' ? bind([left], valueKind(node.get('right'), unwrap), () => defDetails(node, node.get('right'), null)) : [];
    }
    case 'compound_assignment_expr': {
      const left = node.get('left');
      const op = node.nodes.find((child) => !child.named);
      return left && left.type === 'identifier' ? bind([left], `update:${op ? op.type : '?'}`, () => defDetails(node, node.get('right'), null)) : [];
    }
    case 'for_expression': return bind(targets(node.get('pattern')), 'element', () => ({ ...defDetails(node, node.get('value'), null), ...(node.get('pattern') && node.get('pattern').type !== 'identifier' ? { unpacked: true } : {}) }));
    case 'const_item': case 'static_item': {
      const name = node.get('name');
      const value = node.get('value');
      return options.details && name && value ? bind([name], valueKind(value, unwrap), () => defDetails(node, value, node.get('type'))) : [];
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
  if (parent.type === 'scoped_identifier' || parent.type === 'scoped_type_identifier') return false;
  if (parent.type === 'macro_invocation' && node.field === 'macro') return false;
  if (['function_item', 'mod_item', 'const_item', 'static_item', 'struct_item', 'enum_item'].includes(parent.type) && node.field === 'name') return false;
  if (parent.type === 'tuple_struct_pattern' && node.field === 'type') return false;
  if (parent.type === 'generic_function' && node.field === 'function') return true;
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
    case 'field_expression': {
      if (child.field !== 'value') return 'use';
      const outer = holder(parent, WRAPPERS);
      if (outer.parent && outer.parent.type === 'call_expression' && outer.child.field === 'function') return `receiver:${calleeName(parent)}`;
      if (outer.parent && ['assignment_expression', 'compound_assignment_expr'].includes(outer.parent.type) && outer.child.field === 'left') return 'write-field';
      return 'read-field';
    }
    case 'index_expression': return parent.namedNodes[0] === child ? 'index-into' : 'index-by';
    case 'call_expression': return child.field === 'function' ? 'invoke' : 'use';
    case 'arguments': return `arg:${calleeName(parent.parent && unwrap(parent.parent.get('function')))}`;
    case 'token_tree': return 'arg:macro';
    case 'binary_expression': return `op:${parent.nodes.filter((c) => !c.named).map((c) => c.type).join(' ')}`;
    case 'unary_expression': return `unary:${(parent.nodes.find((c) => !c.named) || {}).type}`;
    case 'try_expression': return '?';
    case 'return_expression': return 'return';
    case 'closure_expression': return child.field === 'body' ? 'return' : 'use';
    case 'if_expression': case 'while_expression': return 'condition';
    case 'let_condition': return 'match-on';
    case 'match_expression': return 'switch';
    case 'field_initializer': case 'shorthand_field_initializer': case 'base_field_initializer': return 'into-object';
    case 'array_expression': case 'tuple_expression': return 'into-array';
    case 'await_expression': return 'await';
    case 'for_expression': return child.field === 'value' ? 'iterate' : 'use';
    case 'assignment_expression': return child.field === 'right' ? 'alias' : 'use';
    case 'compound_assignment_expr': return child.field === 'right' ? 'op:accumulate' : 'use';
    case 'let_declaration': return 'alias';
    case 'block': return parent.namedNodes[parent.namedNodes.length - 1] === child ? 'return' : 'use';
    case 'type_cast_expression': return 'cast';
    default: return 'use';
  }
}

/**
 * The call or macro a node is an argument of, with its position, or null. A macro argument's position counts the
 * commas before it at the top of the macro's token tree.
 * @param {object} node
 * @returns {{call: object, index: number}|null}
 */
function argumentOf(node) {
  const { parent, child } = holder(node, WRAPPERS);
  if (!parent) return null;
  if (parent.type === 'arguments' && parent.parent && parent.parent.type === 'call_expression') {
    return { call: parent.parent, index: parent.namedNodes.filter((item) => !item.type.endsWith('comment')).indexOf(child) };
  }
  if (parent.type !== 'token_tree') return null;
  let top = child;
  let tree = parent;
  while (tree.parent && tree.parent.type === 'token_tree') {
    top = tree;
    tree = tree.parent;
  }
  if (!tree.parent || tree.parent.type !== 'macro_invocation') return null;
  return { call: tree.parent, index: tree.nodes.slice(0, tree.nodes.indexOf(top)).filter((token) => token.type === ',').length };
}

/**
 * The arguments of a macro: the tokens between the commas at the top of its token tree, with the node kept only where
 * one token makes up the whole argument, and the argument's text as written.
 * @param {object} macro
 * @returns {{node: object|null, index: number, text: string}[]}
 */
function macroArguments(macro) {
  const tree = macro.namedNodes.find((child) => child.type === 'token_tree');
  const groups = [[]];
  for (const token of tree ? tree.nodes.slice(1, -1) : []) {
    if (token.type === ',') groups.push([]);
    else if (!token.type.endsWith('comment')) groups[groups.length - 1].push(token);
  }
  return groups.map((tokens, index) => ({ node: tokens.length === 1 ? tokens[0] : null, index, text: tokens.length ? macro.doc.text.slice(tokens[0].start, tokens[tokens.length - 1].end) : '' }));
}

/**
 * What a call or macro invocation is: its name, receiver, path, literal arguments, whether it is awaited, and whether
 * it makes a new value of a type by Rust's naming, as Type::new, Type::new_with(...) or Type::default do.
 * @param {object} call a call_expression or macro_invocation
 * @param {Function} unwrap
 * @returns {import('../core').CallDescriptor}
 */
function describeCall(call, unwrap) {
  const outer = holder(call, WRAPPERS).parent;
  const awaited = Boolean(outer) && outer.type === 'await_expression';
  if (call.type === 'macro_invocation') {
    const macro = call.get('macro') || call;
    const name = lastName(macro);
    return { name, receiver: null, path: pathOf(macro.text, name), literals: literalArgs(macroArguments(call), LITERALS), awaited, macro: true, construct: false, typeArgs: [], pos: call.start, end: call.end };
  }
  const callee = unwrap(call.get('function'));
  const target = callee && callee.type === 'generic_function' ? callee.get('function') : callee;
  const name = lastName(callee);
  const path = target ? pathOf(target.text, name) : [name];
  return {
    name,
    receiver: target && target.type === 'field_expression' ? target.get('value').text : null,
    path,
    literals: literalArgs(callArguments(call, unwrap), LITERALS),
    awaited,
    macro: false,
    construct: Boolean(target) && target.type === 'scoped_identifier' && /^[A-Z]/.test(path[path.length - 2] || '') && /^(new(_\w+)?|default)$/.test(name),
    typeArgs: callee && callee.type === 'generic_function' ? typeArgumentTexts(callee.get('type_arguments')) : [],
    pos: call.start,
    end: call.end,
  };
}

/**
 * The arguments of a call, or of a macro where one token makes up the whole argument.
 * @param {object} call a call_expression or macro_invocation
 * @param {Function} unwrap
 * @returns {{node: object|null, index: number}[]}
 */
function callArguments(call, unwrap) {
  if (call.type === 'macro_invocation') return macroArguments(call);
  const list = call.get('arguments');
  return (list ? list.namedNodes.filter((item) => !item.type.endsWith('comment')) : []).map((arg, index) => ({ node: unwrap(arg), index }));
}

/**
 * The type an impl block is for, when a node sits inside one, so Self can be written out.
 * @param {object} node
 * @returns {string|null}
 */
function implType(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'impl_item' && current.get('type')) return current.get('type').text;
  }
  return null;
}

/**
 * A type as written, with Self replaced by the type of the impl block around it.
 * @param {object|null} type
 * @returns {string|null}
 */
function writtenType(type) {
  if (!type) return null;
  return type.text === 'Self' ? implType(type) || 'Self' : type.text;
}

/**
 * The type a declaration or expression has as written: its annotation, a function's return type, the struct it
 * builds, or the type a Type::f call is on. A turbofish call's type argument, like Vec<Order> in .json::<Vec<Order>>(),
 * is no type of its result, which may wrap it; the call keeps it in typeArgs. A parameter unpacked by a
 * one-field tuple-struct pattern, like State(pool): State<PgPool>, has the type inside; the names any other pattern
 * binds, like `let Order { id, status } = ...`, have no type here.
 * @param {object|null} node
 * @param {Function} unwrap
 * @returns {string|null}
 */
function typeOf(node, unwrap) {
  if (!node) return null;
  switch (node.type) {
    case 'parameter': {
      const pattern = node.get('pattern');
      const type = node.get('type');
      const inner = pattern && pattern.type === 'tuple_struct_pattern' ? pattern.namedNodes.filter((child) => child.field !== 'type') : [];
      const args = type && type.type === 'generic_type' ? typeArgumentTexts(type.get('type_arguments')) : [];
      if (inner.length === 1 && args.length === 1 && (pattern.get('type') || {}).text === (type.get('type') || {}).text) return args[0];
      return unpacks(node) ? null : writtenType(type);
    }
    case 'let_declaration': return unpacks(node) ? null : writtenType(node.get('type')) || typeOf(node.get('value'), unwrap);
    case 'function_item': case 'field_declaration': return writtenType(node.get(node.type === 'function_item' ? 'return_type' : 'type'));
    case 'struct_expression': return writtenType(node.get('name'));
    case 'call_expression': {
      const callee = unwrap(node.get('function'));
      const path = callee && callee.type === 'scoped_identifier' ? callee.get('path') : null;
      const last = path && (path.type === 'scoped_identifier' ? path.get('name') : path);
      return last && /^[A-Z]/.test(last.text) ? writtenType(path) : null;
    }
    case 'await_expression': case 'try_expression': case 'parenthesized_expression': case 'reference_expression':
      return typeOf(node.namedNodes[node.namedNodes.length - 1], unwrap);
    default: return null;
  }
}

/**
 * Whether a let or a parameter binds its value to a pattern of names rather than one name, like
 * `let Order { id, status } = order` or `let (a, b) = pair`.
 * @param {object} node
 * @returns {boolean}
 */
function unpacks(node) {
  const pattern = node.get('pattern');
  return Boolean(pattern) && pattern.type !== 'identifier';
}

/**
 * The value a declaring node gives its names: a let's, const's or static's value, an assignment's right side, or the
 * node itself. A let that unpacks into several names gives no one of them the whole value.
 * @param {object} node
 * @returns {object|null}
 */
function valueOf(node) {
  if (node.type === 'let_declaration') return unpacks(node) ? null : node.get('value');
  if (node.type === 'const_item' || node.type === 'static_item') return node.get('value');
  if (node.type === 'assignment_expression') return node.get('right');
  return node;
}

/**
 * The fields a struct expression sets, with the plain string value of each field that has one. `..base` is left out.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').LiteralShape|null}
 */
function literalShape(node, unwrap) {
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr || expr.type !== 'struct_expression') return null;
  const body = expr.get('body');
  const shape = { fields: [], values: {} };
  for (const field of body ? body.namedNodes : []) {
    if (field.type === 'shorthand_field_initializer') shape.fields.push(field.text);
    if (field.type !== 'field_initializer' || !field.get('field')) continue;
    const name = field.get('field').text;
    shape.fields.push(name);
    const parts = stringParts(field.get('value'), unwrap);
    if (parts && parts.length === 1 && 'text' in parts[0] && field.get('value').type !== 'macro_invocation') shape.values[name] = parts[0].text;
  }
  return shape;
}

/**
 * The parts of a format! string: its text, and each {} placeholder as the argument it takes, or the name written in
 * it.
 * @param {object} macro
 * @returns {import('../core').StringPart[]|null}
 */
function formatParts(macro) {
  const args = macroArguments(macro);
  const template = args.length && args[0].node && args[0].node.type === 'string_literal' ? args[0].node.namedNodes.map((child) => child.text).join('') : null;
  if (template === null) return null;
  const parts = [];
  let next = 1;
  let at = 0;
  const argument = (index) => {
    if (!args[index]) return { expr: '' };
    return args[index].node ? holeOf(args[index].node) : { expr: args[index].text };
  };
  for (const match of template.matchAll(/\{\{|\}\}|\{([^{}]*)\}/g)) {
    parts.push({ text: template.slice(at, match.index) });
    at = match.index + match[0].length;
    if (match[0] === '{{' || match[0] === '}}') {
      parts.push({ text: match[0][0] });
      continue;
    }
    const spec = match[1].split(':')[0].trim();
    if (!spec) parts.push(argument(next++));
    else if (/^\d+$/.test(spec)) parts.push(argument(Number(spec) + 1));
    else parts.push({ name: spec });
  }
  parts.push({ text: template.slice(at) });
  return mergeParts(parts);
}

/**
 * The parts of a string: its text, or for format!, its text and each value put into it.
 * @param {object|null} node a value or a declaring node
 * @param {Function} unwrap
 * @returns {import('../core').StringPart[]|null}
 */
function stringParts(node, unwrap) {
  const value = node && valueOf(node);
  const expr = value && unwrap(value);
  if (!expr) return null;
  if (expr.type === 'string_literal' || expr.type === 'raw_string_literal') return mergeParts(expr.namedNodes.filter((child) => ['string_content', 'escape_sequence'].includes(child.type)).map((child) => ({ text: child.text })));
  return expr.type === 'macro_invocation' && lastName(expr.get('macro')) === 'format' ? formatParts(expr) : null;
}

/**
 * The attributes written in front of a node inside a list, like those on a struct field.
 * @param {object} node
 * @returns {string[]}
 */
function leadingAttributes(node) {
  const siblings = node.parent ? node.parent.namedNodes : [];
  const found = [];
  for (let i = siblings.indexOf(node) - 1; i >= 0 && siblings[i].type === 'attribute_item'; i -= 1) found.unshift(siblings[i].text);
  return found;
}

/**
 * The fields of a struct, named or by position, or the variants of an enum.
 * @param {object} node
 * @returns {{name: string, type: string|null, marks: string[]}[]}
 */
function declaredFields(node) {
  const body = node.get('body');
  if (!body) return [];
  if (body.type === 'ordered_field_declaration_list') return body.namedNodes.filter((child) => child.field === 'type').map((child, index) => ({ name: String(index), type: child.text, marks: [] }));
  if (body.type === 'enum_variant_list') return body.namedNodes.filter((child) => child.type === 'enum_variant').map((variant) => ({ name: (variant.get('name') || variant).text, type: variant.get('body') ? variant.get('body').text : null, marks: leadingAttributes(variant) }));
  return body.namedNodes.filter((child) => child.type === 'field_declaration' && child.get('name')).map((field) => ({ name: field.get('name').text, type: writtenType(field.get('type')), marks: leadingAttributes(field) }));
}

/**
 * The methods an impl block without a trait defines: its functions that take self.
 * @param {object} impl
 * @returns {string[]}
 */
function implMethods(impl) {
  const body = impl.get('body');
  const takesSelf = (fn) => Boolean(fn.get('parameters')) && fn.get('parameters').namedNodes.some((param) => param.type === 'self_parameter');
  return (body ? body.namedNodes : []).filter((child) => child.type === 'function_item' && child.get('name') && takesSelf(child)).map((child) => child.get('name').text);
}

/**
 * The string values the consts of an impl block are set to, by name.
 * @param {object} impl
 * @param {Function} unwrap
 * @returns {Object<string, import('../core').StringPart[]>}
 */
function implConstants(impl, unwrap) {
  const constants = {};
  const body = impl.get('body');
  for (const item of (body ? body.namedNodes : []).filter((child) => child.type === 'const_item' && child.get('name'))) {
    const parts = stringParts(item, unwrap);
    if (parts) constants[item.get('name').text] = parts;
  }
  return constants;
}

/**
 * Every struct and enum in a file, outside test code, with its attributes, fields, the traits impl blocks in the
 * same file implement for it, the methods impl blocks without a trait in the same file give it, the string values
 * the consts of its impl blocks in the same file are set to, and whether it is an enum whose variants carry no data.
 * @param {object} root
 * @param {Function} unwrap
 * @returns {import('../core').Declaration[]}
 */
function declarations(root, unwrap) {
  if (isTestFile(root)) return [];
  const items = [];
  const traits = new Map();
  const methods = new Map();
  const constants = new Map();
  const visit = (node) => {
    if (isTestItem(node)) return;
    if ((node.type === 'struct_item' || node.type === 'enum_item') && node.get('name')) items.push(node);
    if (node.type === 'impl_item' && node.get('type')) {
      const type = node.get('type').text.replace(/<.*$/, '');
      if (node.get('trait')) traits.set(type, [...(traits.get(type) || []), node.get('trait').text]);
      else methods.set(type, [...(methods.get(type) || []), ...implMethods(node)]);
      constants.set(type, { ...constants.get(type), ...implConstants(node, unwrap) });
    }
    node.nodes.forEach(visit);
  };
  visit(root);
  return items.map((node) => {
    const name = node.get('name').text;
    const fields = declaredFields(node);
    const valued = node.type === 'enum_item' && fields.every((field) => field.type === null);
    return { name, fields, bases: traits.get(name) || [], marks: attributesOf(node), methods: methods.get(name) || [], constants: constants.get(name) || {}, enum: valued, start: node.start };
  });
}

/**
 * The paths a use tree brings in, each with the name it binds, like reqwest::Client as Client or sqlx::query as q for
 * `use sqlx::query as q`. A glob binds no name of its own and is left out.
 * @param {object} node part of a use_declaration's argument
 * @param {string} prefix the path written before it
 * @returns {{name: string, path: string}[]}
 */
function usePaths(node, prefix) {
  const join = (text) => (prefix ? `${prefix}::${text}` : text);
  if (node.type === 'self') return prefix ? [{ name: prefix.split('::').pop(), path: prefix }] : [];
  if (node.type === 'use_as_clause') return [{ name: node.get('alias').text, path: join(node.get('path').text) }];
  if (node.type === 'scoped_use_list') return usePaths(node.get('list'), node.get('path') ? join(node.get('path').text) : prefix);
  if (node.type === 'use_list') return node.namedNodes.flatMap((child) => usePaths(child, prefix));
  if (node.type === 'scoped_identifier') return [{ name: node.get('name').text, path: join(node.text) }];
  return ['identifier', 'crate', 'super'].includes(node.type) ? [{ name: node.text, path: join(node.text) }] : [];
}

/**
 * The module path other files use a file's top-level names from, read from its crate's src folder, so src/db.rs and
 * src/db/mod.rs are crate::db and src/lib.rs is crate; null for a file outside a src folder.
 * @param {string} file repo-relative path
 * @returns {string|null}
 */
function moduleOf(file) {
  const inside = file.replace(/\.rs$/, '').match(/(?:^|\/)src\/(.+)$/);
  if (!inside) return null;
  const segments = inside[1].split('/').filter((segment) => segment !== 'mod');
  return ['crate', ...(['lib', 'main'].includes(segments.join('/')) ? [] : segments)].join('::');
}

/**
 * The file of the codebase a module path names, read from a file of the same crate: crate::a::b from the crate's src
 * folder, as src/a/b.rs or src/a/b/mod.rs, crate alone as src/lib.rs or src/main.rs, self:: and super:: from the
 * file's own module, and any other path from the file's own module, as a module the file declares with mod; null for
 * a path no file is, like one into another crate.
 * @param {string} fromFile repo-relative path of the file the path is written in
 * @param {string} module
 * @param {Set<string>} files
 * @returns {string|null}
 */
function resolveModule(fromFile, module, files) {
  const own = moduleOf(fromFile);
  const root = fromFile.match(/^(.*?\/)?src\//);
  if (!own || !root) return null;
  const segments = module.split('::');
  const ownParts = own.split('::').slice(1);
  const supers = segments.filter((segment) => segment === 'super').length;
  let parts;
  if (segments[0] === 'crate') parts = segments.slice(1);
  else if (segments[0] === 'self') parts = [...ownParts, ...segments.slice(1)];
  else if (segments[0] === 'super') parts = [...ownParts.slice(0, ownParts.length - supers), ...segments.slice(supers)];
  else parts = [...ownParts, ...segments];
  if (supers > ownParts.length) return null;
  const base = `${root[1] || ''}src/`;
  const ends = parts.length ? [`${parts.join('/')}.rs`, `${parts.join('/')}/mod.rs`] : ['lib.rs', 'main.rs'];
  return ends.map((end) => base + end).find((file) => files.has(file)) || null;
}

/**
 * The modules a file declares at its top level with mod, outside test code.
 * @param {object} root
 * @returns {import('../core').ModuleFacts}
 */
function imports(root) {
  return { mods: root.namedNodes.filter((node) => node.type === 'mod_item' && node.get('name') && !isTestItem(node)).map((node) => node.get('name').text) };
}

/**
 * The names a file binds at its top level: each name a use declaration brings in, with the module path before it and
 * the name used from it, and each function, static, const, struct, enum and module the file declares, with neither,
 * and with the parts of the string a static or const is set to.
 * @param {object} root
 * @param {string} file repo-relative path
 * @param {Function} unwrap
 * @returns {import('../core').Binding[]}
 */
function bindings(root, file, unwrap) {
  const found = [];
  for (const node of root.namedNodes) {
    if (node.type === 'use_declaration' && node.get('argument')) {
      for (const { name, path } of usePaths(node.get('argument'), '')) {
        const segments = path.split('::');
        found.push({ name, module: segments.length > 1 ? segments.slice(0, -1).join('::') : path, member: segments.length > 1 ? segments[segments.length - 1] : null });
      }
    } else if (['function_item', 'static_item', 'const_item', 'struct_item', 'enum_item', 'mod_item'].includes(node.type) && node.get('name') && !isTestItem(node)) {
      const binding = { name: node.get('name').text, module: null, member: null };
      const parts = node.type === 'static_item' || node.type === 'const_item' ? stringParts(node, unwrap) : null;
      if (parts) binding.parts = parts;
      found.push(binding);
    }
  }
  return found;
}

/**
 * The call a field expression names the method of, looking through a turbofish, like the call of
 * `.json::<Vec<Order>>()`; null when the field is read rather than called.
 * @param {object} field a field_expression
 * @returns {object|null}
 */
function methodCallOf(field) {
  let outer = holder(field, WRAPPERS);
  if (outer.parent && outer.parent.type === 'generic_function' && outer.child.field === 'function') outer = holder(outer.parent, WRAPPERS);
  return outer.parent && outer.parent.type === 'call_expression' && outer.child.field === 'function' ? outer.parent : null;
}

/**
 * How a call's result is used: as for a read of a variable, except that a result a turbofish method is called on,
 * like the one `.json::<Vec<Order>>()` is called on, is that call's receiver rather than a field read. useKind keeps
 * reading it as a field read, since the duplication check's fingerprints are built from it.
 * @param {object} node the call with the nodes around it that its result passes through
 * @param {Function} unwrap
 * @returns {string}
 */
function resultUseKind(node, unwrap) {
  const { parent, child } = holder(node, WRAPPERS);
  const call = parent && parent.type === 'field_expression' && child.field === 'value' ? methodCallOf(parent) : null;
  return call ? `receiver:${calleeName(parent)}` : useKind(node, unwrap);
}

/**
 * The field a read of a variable reads or writes, or the call it is the receiver or an argument of. A dereference,
 * like the one in `&mut *tx`, is looked through.
 * @param {object} node
 * @param {Function} unwrap
 * @returns {{field?: string, call?: object}}
 */
function describeUse(node, unwrap) {
  let target = node;
  let up = holder(target, WRAPPERS).parent;
  while (up && up.type === 'unary_expression' && up.nodes.some((token) => !token.named && token.type === '*')) {
    target = up;
    up = holder(target, WRAPPERS).parent;
  }
  const { parent, child } = holder(target, WRAPPERS);
  if (parent && parent.type === 'field_expression' && child.field === 'value') {
    const call = methodCallOf(parent);
    if (call) return { call: { ...describeCall(call, unwrap), argIndex: -1 } };
    return { field: (parent.get('field') || parent).text };
  }
  const call = argumentCall((found) => describeCall(found, unwrap), argumentOf(target));
  return call ? { call } : {};
}

/**
 * How a single node leaves the code around it: return, break, continue, or a panic as 'throw'.
 * @param {object} node
 * @returns {string|null}
 */
function exitOf(node) {
  if (node.type === 'macro_invocation') return PANICS.has(lastName(node.get('macro') || node)) ? 'throw' : null;
  return EXITS[node.type] || null;
}

/**
 * What the code that handles an Err does with it: 'rethrow' when it ends by giving back an Err, as the value of the
 * arm or block or through return, like `Err(e) => { error!(..); return Err(e.into()) }`, since the failure goes on to
 * the caller; otherwise what catchKind tells.
 * @param {object|null} handler
 * @returns {string}
 */
function errorArmKind(handler) {
  let last = handler;
  while (last && ['block', 'expression_statement', 'return_expression'].includes(last.type)) {
    const inner = last.namedNodes.filter((child) => !child.type.endsWith('comment'));
    last = inner[inner.length - 1];
  }
  const called = last && last.type === 'call_expression' ? last.get('function') : null;
  if (called && lastName(called) === 'Err') return 'rethrow';
  return handler ? catchKind(handler, exitOf) : 'other';
}

/**
 * The value a function returns by its last expression, when node is that expression.
 * @param {object} node
 * @returns {object|null}
 */
function tailOf(node) {
  const block = node.parent;
  if (!block || block.type !== 'block' || block.field !== 'body' || !block.parent || !FUNCTIONS.has(block.parent.type)) return null;
  const inner = block.namedNodes.filter((child) => !child.type.endsWith('comment'));
  if (inner[inner.length - 1] !== node) return null;
  if (node.type === 'expression_statement') return node.nodes.some((child) => child.type === ';') ? null : node.namedNodes[0] || null;
  return /(_statement|_declaration|_item)$/.test(node.type) ? null : node;
}

/**
 * The parameters a function declares, as written, with self kept apart as the receiver.
 * @param {object} fn
 * @returns {{params: import('../core').FlowFacts['params'], receiver: import('../core').FlowFacts['receiver']}}
 */
function paramsOf(fn) {
  const list = fn.get('parameters');
  const all = (list ? list.namedNodes : []).filter((param) => !param.type.endsWith('comment') && param.type !== 'attribute_item');
  const self = all.find((param) => param.type === 'self_parameter' || (param.type === 'parameter' && (param.get('pattern') || {}).type === 'self'));
  const params = all.filter((param) => param !== self).map((param) => {
    const pattern = param.type === 'parameter' ? param.get('pattern') : param;
    const bound = targets(pattern);
    return { name: bound.length ? bound[0].text : (pattern || param).text, type: param.get('type') ? param.get('type').text : null, attrs: [], default: null, optional: false, variadic: false };
  });
  return { params, receiver: self ? { name: 'self', type: self.get('type') ? self.get('type').text : self.text } : null };
}

/**
 * The attributes written in front of an item.
 * @param {object} fn
 * @returns {string[]}
 */
function attributesOf(fn) {
  const siblings = fn.parent ? fn.parent.nodes : [];
  const found = [];
  for (let i = siblings.indexOf(fn) - 1; i >= 0; i -= 1) {
    if (siblings[i].type.endsWith('comment')) continue;
    if (siblings[i].type !== 'attribute_item') break;
    found.unshift(siblings[i].text);
  }
  return found;
}

/**
 * Whether a pattern matches the Err variant.
 * @param {object|null} pattern
 * @returns {boolean}
 */
function isErrPattern(pattern) {
  return Boolean(pattern) && /^Err\s*\(/.test(pattern.text);
}

/**
 * How a guarded branch leaves: as branchExit tells, or 'return' when its value is an error built with Err(...), like
 * None => Err(AppError::NotFound) in a match that is returned. A branch taken for an Err pattern that only builds
 * another Err converts the error rather than guarding, so it does not count that way.
 * @param {object|null} branch
 * @param {boolean} onErr whether the branch is taken for an Err pattern
 * @returns {string|null}
 */
function guardExit(branch, onErr) {
  const exit = branchExit(branch, exitOf);
  if (exit || onErr || !branch) return exit;
  let last = branch;
  while (last && ['block', 'expression_statement'].includes(last.type)) {
    const inner = last.namedNodes.filter((child) => !child.type.endsWith('comment'));
    last = inner[inner.length - 1];
  }
  const called = last && last.type === 'call_expression' ? last.get('function') : null;
  return called && called.text === 'Err' ? 'return' : null;
}

/**
 * The block an if expression's else runs, or null when it has none or goes on with another if.
 * @param {object} node the if_expression
 * @returns {object|null}
 */
function elseBranch(node) {
  const clause = node.get('alternative');
  const inner = clause ? clause.namedNodes.find((child) => !child.type.endsWith('comment')) : null;
  return inner && inner.type === 'block' ? inner : null;
}

/**
 * What a guard tests from the pattern its branch is taken for: {kind: 'null'} for None or Some(...), or a tuple of
 * them like (Some(name), Some(email)), {kind: 'value'} for any other pattern but Err(...), whose test kind the
 * condition decides.
 * @param {object|null} pattern
 * @returns {{kind?: string}}
 */
function patternKind(pattern) {
  if (!pattern || isErrPattern(pattern)) return {};
  const parts = pattern.type === 'tuple_pattern' ? pattern.namedNodes.filter((item) => !item.type.endsWith('comment')) : [pattern];
  return { kind: parts.length && parts.every((part) => /^(None|Some\s*\()/.test(part.text)) ? 'null' : 'value' };
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function callable(node) {
  return FUNCTIONS.has(node.type) && Boolean(node.get('body')) && !insideTest(node);
}

/**
 * The rules callFact reads a call with.
 * @param {Function} unwrap
 * @returns {object}
 */
function callReader(unwrap) {
  return {
    describeCall: (call) => describeCall(call, unwrap),
    useKind: (node) => resultUseKind(node, unwrap),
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
 * The fact of a call or macro invocation: what it is, what its arguments are and where its result goes; null for any
 * other node.
 * @param {object} node
 * @param {Function} unwrap
 * @param {object} [reader] the rules from callReader, when they are already built
 * @returns {import('../core').CallFact|null}
 */
function callFactOf(node, unwrap, reader = null) {
  if (node.type !== 'call_expression' && node.type !== 'macro_invocation') return null;
  return callFact(node, callArguments(node, unwrap), resultNode(node, WRAPPERS, RESULT_PASSES), reader || callReader(unwrap));
}

/**
 * The site a node is, if the syntax alone shows what is done to a value there.
 * @param {object} node
 * @returns {import('../core').FlowSite|null}
 */
function siteOf(node) {
  const { parent, child } = holder(node, WRAPPERS);
  const first = node.namedNodes.find((item) => !item.type.endsWith('comment'));
  switch (node.type) {
    case 'struct_expression': return { kind: 'object', start: node.start, end: node.end };
    case 'base_field_initializer': return first ? { kind: 'spread', start: first.start, end: first.end } : null;
    case 'index_expression': {
      const [value, index] = node.namedNodes.filter((item) => !item.type.endsWith('comment'));
      return value && index && index.type === 'range_expression' ? { kind: 'slice', start: value.start, end: value.end, at: index.start } : null;
    }
    case 'try_expression': return first ? { kind: 'propagate', start: first.start, end: first.end } : null;
    case 'let_declaration': {
      const pattern = node.get('pattern');
      const value = node.get('value');
      return pattern && value && pattern.text === '_' ? { kind: 'swallow', start: value.start, end: value.end } : null;
    }
    case 'assignment_expression': {
      const left = node.get('left');
      const right = node.get('right');
      return left && right && left.type === 'field_expression' ? { kind: 'write', target: left.text, start: right.start, end: right.end } : null;
    }
    case 'field_expression': {
      const value = node.get('value');
      const called = Boolean(methodCallOf(node));
      const assigned = parent && ['assignment_expression', 'compound_assignment_expr'].includes(parent.type) && child.field === 'left';
      const name = node.get('field');
      if (value && value.type === 'self' && !called && !assigned) return { kind: 'member', target: node.text, start: node.start, end: node.end };
      return value && name && isCallResult(value) && !called && !assigned ? { kind: 'field', target: name.text, start: node.start, end: node.end } : null;
    }
    default: return null;
  }
}

/**
 * Whether an expression is the result of a call, awaited, passed on with ? or not, like fetch_one(&pool) in
 * query.fetch_one(&pool).await?.id.
 * @param {object} node
 * @returns {boolean}
 */
function isCallResult(node) {
  let inner = node;
  while (inner && ['parenthesized_expression', 'await_expression', 'try_expression'].includes(inner.type)) inner = inner.namedNodes.find((item) => !item.type.endsWith('comment'));
  return Boolean(inner) && inner.type === 'call_expression';
}

/**
 * The value a match or an if let tests, or, when it tests a name a let statement before it in the same block binds, like
 * r in `let r = call.await; match r { Err(e) => .. }`, that let's value, so its arms handle what the call gives back.
 * @param {object} node the match or if expression
 * @param {object|null} value
 * @returns {object|null}
 */
function testedValue(node, value) {
  if (!value || value.type !== 'identifier') return value;
  let statement = node;
  while (statement.parent && statement.parent.type !== 'block') statement = statement.parent;
  const block = statement.parent;
  const bound = block ? block.namedNodes.filter((child) => child.type === 'let_declaration' && child.end <= statement.start && child.get('pattern') && child.get('pattern').text.replace(/^mut\s+/, '') === value.text).pop() : null;
  return bound && bound.get('value') ? bound.get('value') : value;
}

/**
 * The guards, Err handlers, transaction scopes, returns, sites, parameters and attributes of a function.
 * @param {object} fn
 * @param {Function} unwrap
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn, unwrap) {
  const reader = callReader(unwrap);
  return collectFacts(fn, {
    identifiers: FLOW_IDENTIFIERS,
    isRead,
    callable,
    params: paramsOf,
    attachments: attributesOf,
    registration: () => argumentCall((call) => describeCall(call, unwrap), argumentOf(fn)),
    guardOf: (node) => {
      if (node.type === 'if_expression') {
        const condition = node.get('condition');
        const pattern = condition && condition.type === 'let_condition';
        const onErr = pattern && isErrPattern(condition.get('pattern'));
        const test = pattern ? condition.get('value') : condition;
        const exits = guardExit(node.get('consequence'), onErr);
        if (exits || onErr || (pattern && /^Ok\s*\(/.test(condition.get('pattern').text))) return { test, exits, runsWhen: pattern ? null : true, binds: pattern };
        const otherwise = guardExit(elseBranch(node), false);
        return otherwise ? { test, exits: otherwise, runsWhen: pattern ? null : false, binds: pattern, ...(pattern ? patternKind(condition.get('pattern')) : {}) } : { test, exits, runsWhen: pattern ? null : true, binds: pattern };
      }
      if (node.type === 'let_declaration' && node.get('alternative') && node.get('value')) {
        return { test: node.get('value'), exits: guardExit(node.get('alternative'), false), runsWhen: null, binds: true, ...patternKind(node.get('pattern')) };
      }
      const match = node.type === 'match_arm' && node.parent && node.parent.parent;
      const pattern = node.get('pattern');
      const exits = match && match.type === 'match_expression' ? guardExit(node.get('value'), isErrPattern(pattern)) : null;
      return exits ? { test: match.get('value'), exits, runsWhen: null, binds: true, ...patternKind(pattern) } : null;
    },
    subject: (test) => paramTest(test, unwrap),
    tests: TESTS,
    siteOf,
    tryOf: (node) => {
      if (node.type === 'match_expression') {
        const value = node.get('value');
        const arms = (node.get('body') || { namedNodes: [] }).namedNodes.filter((item) => item.type === 'match_arm' && isErrPattern(item.get('pattern')));
        return arms.length && value ? tryFact(node, testedValue(node, value), arms.map((arm) => ({ type: arm.get('pattern').text, kind: errorArmKind(arm.get('value')) }))) : null;
      }
      const condition = node.type === 'if_expression' ? node.get('condition') : null;
      if (!condition || condition.type !== 'let_condition' || !isErrPattern(condition.get('pattern'))) return null;
      return tryFact(node, testedValue(node, condition.get('value')), [{ type: condition.get('pattern').text, kind: errorArmKind(node.get('consequence')) }]);
    },
    scopeOf: (node) => {
      let value = node.type === 'let_declaration' ? node.get('value') : null;
      while (value && ['try_expression', 'await_expression'].includes(value.type)) value = value.namedNodes[0];
      const described = value && value.type === 'call_expression' ? describeCall(value, unwrap) : null;
      return described && TRANSACTION_CALL.test(described.name) ? { start: node.start, end: blockEnd(node), kind: 'transaction', call: described } : null;
    },
    returnOf: (node) => {
      if (node.type === 'return_expression') return node.namedNodes[0] || node;
      if (node.field === 'body' && node.parent && node.parent.type === 'closure_expression' && node.type !== 'block') return node;
      return tailOf(node);
    },
    valueKind: reader.valueKind,
    callOf: (node) => callFactOf(node, unwrap, reader),
  });
}

/**
 * Whether a literal value, like a number, string or a list of them.
 * @param {object} node
 * @returns {boolean}
 */
function isLiteral(node) {
  if (['string_literal', 'raw_string_literal', 'char_literal', 'integer_literal', 'float_literal', 'boolean_literal', 'negative_literal'].includes(node.type)) return true;
  if (['array_expression', 'tuple_expression', 'unary_expression', 'parenthesized_expression'].includes(node.type)) return node.namedNodes.filter((child) => !STRINGS.has(child.type) || !child.type.endsWith('comment')).every(isLiteral);
  return false;
}

/**
 * Items that only declare data, which look alike by design: const and static items with literal values, and
 * struct, enum, type and trait declarations without bodies.
 * @param {object} node
 * @returns {boolean}
 */
function isDeclaration(node) {
  if (['const_item', 'static_item'].includes(node.type)) {
    const value = node.get('value');
    return !value || isLiteral(value);
  }
  return ['struct_item', 'enum_item', 'type_item', 'union_item', 'mod_item', 'function_signature_item', 'associated_type', 'macro_definition'].includes(node.type)
    && !(node.type === 'mod_item' && node.get('body'));
}

/**
 * The one expression a body consists of, or null when it has statements: `{ x }`, `{ x; }` or a bare closure body.
 * @param {object|null} body
 * @returns {object|null}
 */
function soleExpression(body) {
  if (!body) return null;
  if (body.type !== 'block') return body;
  const statements = body.namedNodes.filter((child) => !isNoise(child));
  if (statements.length !== 1) return null;
  const only = statements[0];
  if (only.type === 'expression_statement') return only.namedNodes[0] || null;
  return /_(declaration|item)$/.test(only.type) ? null : only;
}

/**
 * Whether an argument just passes along something the function already has: a name, self, a field, a path or a
 * literal, possibly borrowed.
 * @param {object} node
 * @returns {boolean}
 */
function isPlainArgument(node) {
  if (['reference_expression', 'parenthesized_expression', 'unary_expression'].includes(node.type)) return node.namedNodes.length === 1 && isPlainArgument(node.namedNodes[0]);
  if (node.type === 'field_expression') return isPlainArgument(node.get('value'));
  return ['identifier', 'self', 'scoped_identifier'].includes(node.type) || isLiteral(node) || node.type.endsWith('comment');
}

/**
 * Whether an expression only hands its inputs to another function, like `gather(state, id, content, mode, false)`
 * or `Ok(self.inner.get(id)?)`. A wrapper like that is shaped by its parameter list, not by what it does.
 * @param {object} expr
 * @returns {boolean}
 */
function isForwarding(expr) {
  if (!expr) return false;
  if (expr.type === 'try_expression' || expr.type === 'await_expression') return isForwarding(expr.namedNodes[0]);
  if (expr.type !== 'call_expression') return false;
  const args = (expr.get('arguments') || { namedNodes: [] }).namedNodes;
  const callee = expr.get('function');
  if (callee && /^(Ok|Some|Err|Box::new)$/.test(callee.text) && args.length === 1) return isForwarding(args[0]) || isPlainArgument(args[0]);
  if (!callee || !['identifier', 'scoped_identifier', 'field_expression', 'generic_function'].includes(callee.type)) return false;
  if (callee.type === 'field_expression' && !isPlainArgument(callee.get('value'))) return false;
  return args.every(isPlainArgument);
}

/**
 * Whether an expression dispatches on an enum to the value each variant holds, like
 * `match self { Spatial::None(c) => c.distance(a, b), Spatial::Grid(c) => c.distance(a, b) }`. This is Rust's
 * stand-in for a virtual call, so every method of such an enum looks the same by design.
 * @param {object} expr
 * @returns {boolean}
 */
function isDispatch(expr) {
  if (!expr || expr.type !== 'match_expression') return false;
  const value = expr.get('value');
  if (!value || !/^[&*]?self$/.test(value.text.replace(/\s+/g, ''))) return false;
  const arms = (expr.get('body') || { namedNodes: [] }).namedNodes.filter((arm) => arm.type === 'match_arm');
  return arms.length > 1 && arms.every((arm) => {
    const bound = targets(arm.get('pattern'));
    const result = arm.get('value');
    return bound.length === 1 && Boolean(result) && result.text.startsWith(`${bound[0].text}.`);
  });
}

/**
 * Whether a function only builds its struct from what it was given, like `fn new(a, b) -> Self { Self { a, b } }`,
 * or is a one-line builder setter. Those look alike by design and can't be shared, so they aren't compared.
 * @param {object} node
 * @returns {boolean}
 */
function isWiring(node) {
  if (node.type !== 'function_item') return false;
  const expr = soleExpression(node.get('body'));
  if (!expr) return false;
  if (isForwarding(expr) || isDispatch(expr)) return true;
  if (expr.type !== 'struct_expression') return false;
  const fields = expr.get('body');
  return Boolean(fields) && fields.namedNodes.every((field) => {
    if (field.type === 'shorthand_field_initializer' || field.type === 'base_field_initializer') return true;
    if (field.type !== 'field_initializer') return field.type.endsWith('comment');
    const value = field.get('value');
    return Boolean(value) && (value.type === 'identifier' || isLiteral(value) || /^(Default::default|Vec::new|HashMap::new|HashSet::new|BTreeMap::new|String::new|None)\(?\)?$/.test(value.text));
  });
}

/**
 * @param {object} node
 * @returns {object[]|null}
 */
function runOf(node) {
  if (['source_file', 'block', 'declaration_list', 'match_block', 'field_initializer_list'].includes(node.type)) {
    if (node.type === 'source_file' && isTestFile(node)) return null;
    return node.namedNodes;
  }
  return null;
}

/**
 * The name a function is known by where it is defined.
 * @param {object} fn
 * @returns {string}
 */
function ownName(fn) {
  if (fn.type === 'function_item') return (fn.get('name') || fn).text;
  const { parent, child } = holder(fn, WRAPPERS);
  if (!parent) return '(closure)';
  if (parent.type === 'let_declaration') return (parent.get('pattern') || parent).text.slice(0, 40);
  if (parent.type === 'field_initializer') return (parent.get('field') || parent).text;
  if (parent.type === 'arguments' && parent.parent && parent.parent.type === 'call_expression') {
    const callee = lastName(parent.parent.get('function'));
    return `(closure in ${callee.length > 40 ? `${callee.slice(0, 37)}...` : callee})`;
  }
  return child === fn ? '(closure)' : '(closure)';
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isFunction(node) {
  if (!callable(node) || isWiring(node)) return false;
  // A closure that is one expression, like `|| InvalidAction(format!(...))`, is part of the function around it.
  // rustfmt spreads it over several lines, but on its own it is too small to share.
  return !(node.type === 'closure_expression' && soleExpression(node.get('body')));
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function insideTest(node) {
  for (let current = node; current; current = current.parent) {
    if (isTestItem(current)) return true;
    if (!current.parent && isTestFile(current)) return true;
  }
  return false;
}

/**
 * The function's name with its enclosing impls, traits, modules and functions, like "Grid::path > (closure in map)".
 * @param {object} fn
 * @returns {string}
 */
function qualifiedName(fn) {
  let name = ownName(fn);
  for (let node = fn.parent; node; node = node.parent) {
    if (node.type === 'impl_item') {
      const type = (node.get('type') || node).text.replace(/<.*$/, '');
      const trait = node.get('trait');
      name = `${trait ? `<${type} as ${trait.text.replace(/<.*$/, '')}>` : type}::${name}`;
    } else if (node.type === 'trait_item') name = `${(node.get('name') || node).text}::${name}`;
    else if (node.type === 'mod_item') name = `${(node.get('name') || node).text}::${name}`;
    else if (FUNCTIONS.has(node.type) && node.get('body')) name = `${ownName(node)} > ${name}`;
  }
  return name;
}

/**
 * Lines that hold code, leaving out blanks and comments.
 * @param {string} text
 * @returns {number}
 */
function codeLines(text) {
  return countCode(text.replace(/\/\*[\s\S]*?\*\//g, ''), ['//']);
}

const rust = adapter({
  name: 'Rust',
  pattern: /\.rs$/,
  skipped: /(^|\/)target\//,
  tests: /(^|\/)(tests?|benches|testing)\/|(^|\/)crates\/[^/]*[_-](tests?|testing)([_-][^/]*)?\/|(^|\/)[^/]*[_-]testing\/|(^|\/)(tests?|testing)\.rs$|_tests?\.rs$|(^|\/)test_?(helpers?|utils?|support|fixtures?)\.rs$/,
  grammar: 'tree-sitter-rust.wasm',
  known: KNOWN,
  identifiers: LABEL_IDENTIFIERS,
  strings: STRINGS,
  interpolations: new Set(),
  numbers: new Set(['integer_literal', 'float_literal']),
  wrappers: WRAPPERS,
  isNoise,
  stepOf,
  stepName,
  runOf,
  skippedInRow: (node) => isDeclaration(node) || isWiring(node) || isTestItem(node),
  isFunction,
  qualifiedName,
  flowEvents: (fn, unwrap, options) => collectFlow(fn, (node, record, read) => define(node, record, unwrap, read), isRead, (node) => useKind(node, unwrap), FLOW_IDENTIFIERS, (node) => describeUse(node, unwrap), options),
  flowFacts,
  describeCall,
  callFact: callFactOf,
  callable,
  typeOf,
  declarations,
  bindings,
  moduleOf,
  imports,
  resolveModule,
  scope: { kind: 'modules', separator: '::' },
  literalShape,
  stringParts,
  vocab: VOCAB,
  codeLines,
  attachments: new Set(['attribute_item']),
});

// Walk past #[cfg(test)] items and test-only files, so their functions and rows are left out.
rust.all = (node) => {
  if (!node.parent && isTestFile(node)) return [];
  return node.nodes.filter((child, index) => {
    if (child.type !== 'attribute_item') return !isTestItem(child);
    const owner = node.nodes.slice(index + 1).find((next) => next.type !== 'attribute_item' && next.type !== 'line_comment' && next.type !== 'block_comment');
    return !owner || !isTestItem(owner);
  });
};
rust.options = options;

// Count a function's lines from its body. rustfmt puts each parameter on its own line once a signature is long,
// so counting the signature makes short functions look big.
rust.lines = (node) => {
  const span = node.type === 'function_item' && node.get('body') ? node.get('body') : node;
  return node.doc.rows[span.endRow + 1] - node.doc.rows[span.startRow];
};

module.exports = rust;
