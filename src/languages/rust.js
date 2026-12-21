const { adapter, collectFlow, collectFacts, defDetails, literalArgs, argumentCall, branchExit, catchKind, tryFact, paramTest, blockEnd, countCode, holder, pathOf } = require('./treesitter');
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
    case 'for_expression': return bind(targets(node.get('pattern')), 'element', () => defDetails(node, node.get('value'), null));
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
 * The arguments of a macro: the tokens between the commas at the top of its token tree, kept only where one token
 * makes up the whole argument.
 * @param {object} macro
 * @returns {{node: object, index: number}[]}
 */
function macroArguments(macro) {
  const tree = macro.namedNodes.find((child) => child.type === 'token_tree');
  const groups = [[]];
  for (const token of tree ? tree.nodes.slice(1, -1) : []) {
    if (token.type === ',') groups.push([]);
    else if (!token.type.endsWith('comment')) groups[groups.length - 1].push(token);
  }
  return groups.map((tokens, index) => ({ node: tokens.length === 1 ? tokens[0] : null, index }));
}

/**
 * What a call or macro invocation is: its name, receiver, path, literal arguments, and whether it is awaited.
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
    return { name, receiver: null, path: pathOf(macro.text, name), literals: literalArgs(macroArguments(call), LITERALS), awaited, macro: true };
  }
  const callee = unwrap(call.get('function'));
  const target = callee && callee.type === 'generic_function' ? callee.get('function') : callee;
  const list = call.get('arguments');
  const args = (list ? list.namedNodes.filter((item) => !item.type.endsWith('comment')) : []).map((arg, index) => ({ node: unwrap(arg), index }));
  const name = lastName(callee);
  return {
    name,
    receiver: target && target.type === 'field_expression' ? target.get('value').text : null,
    path: target ? pathOf(target.text, name) : [name],
    literals: literalArgs(args, LITERALS),
    awaited,
    macro: false,
  };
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
    const outer = holder(parent, WRAPPERS);
    if (outer.parent && outer.parent.type === 'call_expression' && outer.child.field === 'function') return { call: { ...describeCall(outer.parent, unwrap), argIndex: -1 } };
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
    return { name: bound.length ? bound[0].text : (pattern || param).text, type: param.get('type') ? param.get('type').text : null, attrs: [], default: null };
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
 * @param {object} node
 * @returns {boolean}
 */
function callable(node) {
  return FUNCTIONS.has(node.type) && Boolean(node.get('body')) && !insideTest(node);
}

/**
 * The guards, Err handlers, transaction scopes, returns, parameters and attributes of a function.
 * @param {object} fn
 * @param {Function} unwrap
 * @returns {import('../core').FlowFacts}
 */
function flowFacts(fn, unwrap) {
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
        return { test: pattern ? condition.get('value') : condition, exits: branchExit(node.get('consequence'), exitOf), runsWhen: pattern ? null : true };
      }
      const match = node.type === 'match_arm' && node.parent && node.parent.parent;
      const exits = match && match.type === 'match_expression' ? branchExit(node.get('value'), exitOf) : null;
      return exits ? { test: match.get('value'), exits, runsWhen: null } : null;
    },
    subject: (test) => paramTest(test, unwrap),
    tryOf: (node) => {
      if (node.type === 'match_expression') {
        const value = node.get('value');
        const arms = (node.get('body') || { namedNodes: [] }).namedNodes.filter((item) => item.type === 'match_arm' && isErrPattern(item.get('pattern')));
        return arms.length && value ? tryFact(node, value, arms.map((arm) => ({ type: arm.get('pattern').text, kind: catchKind(arm.get('value'), exitOf) }))) : null;
      }
      const condition = node.type === 'if_expression' ? node.get('condition') : null;
      if (!condition || condition.type !== 'let_condition' || !isErrPattern(condition.get('pattern'))) return null;
      return tryFact(node, condition.get('value'), [{ type: condition.get('pattern').text, kind: catchKind(node.get('consequence'), exitOf) }]);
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
  tests: /(^|\/)(tests?|benches)\/|(^|\/)tests?\.rs$|_tests?\.rs$|(^|\/)test_?(helpers?|utils?|support|fixtures?)\.rs$/,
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
  flowEvents: (fn, unwrap, options) => collectFlow(fn, (node, record) => define(node, record, unwrap), isRead, (node) => useKind(node, unwrap), FLOW_IDENTIFIERS, (node) => describeUse(node, unwrap), options),
  flowFacts,
  describeCall,
  callable,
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
