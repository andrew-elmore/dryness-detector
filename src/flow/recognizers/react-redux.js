const { languageName } = require('../../extract');
const { simpleName } = require('../identity');
const { once, fileUses, definition, callsOf } = require('./codebase');

const PACKAGES = ['react', 'react-redux', 'redux', '@reduxjs/toolkit'];
const STATE_FACTORY = /^(make|create|empty|blank|initial|default)\w*(state|entry|slot|item)$/i;
const SELECTOR = /^use\w*Selector$/;
const DISPATCH = /^use\w*Dispatch$/;
const LOCAL_STATE = new Set(['useState', 'useReducer']);
const JS = 'JavaScript/TypeScript';

/**
 * Whether the codebase has React or Redux code: a JavaScript or TypeScript file that imports react, react-redux,
 * redux or @reduxjs/toolkit, or puts values into markup.
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function detect(codebase) {
  return codebase.parts.some((part) => languageName(part.file) === JS && (fileUses(part, PACKAGES) || part.functions.some((fn) => fn.facts.sites.some((site) => site.kind === 'ui'))));
}

/**
 * The store slice each reducer file feeds: from combineReducers({...}) and configureStore({ reducer: {...} }), the key
 * each reducer imported from another file is put under, and, for a file no such call names, the name its
 * createSlice({ name }) gives.
 * @param {import('./codebase').Codebase} codebase
 * @returns {Map<string, string>} slice name by file
 */
function slicesOf(codebase) {
  return once(codebase, 'react-redux:slices', () => {
    const slices = new Map();
    const named = new Map();
    for (const part of codebase.parts.filter((each) => languageName(each.file) === JS)) {
      for (const fact of callsOf(part)) {
        const name = simpleName(fact.call.name);
        const shape = fact.args[0] && fact.args[0].shape;
        if (!shape) continue;
        const object = name === 'combineReducers' ? shape : name === 'configureStore' && shape.nested ? shape.nested.reducer : null;
        for (const [key, ref] of Object.entries((object && object.refs) || {})) {
          const found = definition(codebase, part.file, ref);
          if (found && found.file !== part.file) slices.set(found.file, key);
        }
        if (name === 'createSlice' && shape.values.name) named.set(part.file, shape.values.name);
      }
    }
    for (const [file, name] of named) if (!slices.has(file)) slices.set(file, name);
    return slices;
  });
}

/**
 * The slice a selector function reads, like orders for (state) => state.orders.items: the first field read from its
 * first parameter. The selector is a function written in place, or one the codebase defines under the name given.
 * @param {import('./codebase').Codebase} codebase
 * @param {import('../../core').ArgumentFact|undefined} arg
 * @param {object} fn the function the selector is given in
 * @returns {string|null}
 */
function sliceRead(codebase, arg, fn) {
  if (!arg) return null;
  const part = codebase.files.get(fn.file);
  let selector = null;
  if (arg.kind === 'function' && arg.span) selector = part.functions.find((other) => other.start === arg.span[0]);
  else if (arg.ref) {
    const found = definition(codebase, fn.file, arg.ref.split('.')[0]);
    const home = codebase.files.get(found ? found.file : fn.file);
    selector = home ? home.functions.find((other) => simpleName(other.name) === simpleName(arg.ref)) : null;
  }
  const state = selector && selector.params[0] ? selector.params[0].name : null;
  const reads = state ? (selector.events.get(state) || []).filter((event) => event.kind === 'use' && event.what === 'read-field' && event.field).sort((a, b) => a.pos - b.pos) : [];
  return reads.length ? reads[0].field : null;
}

/**
 * The slice the action handed to dispatch belongs to: the slice of the file the call that makes the action comes
 * from, like orders for dispatch(loadOrders(page)) with loadOrders imported from the orders slice.
 * @param {import('./codebase').Codebase} codebase
 * @param {{fact: import('../../core').CallFact, fn: object}|null} site
 * @returns {string|null}
 */
function sliceDispatched(codebase, site) {
  if (!site) return null;
  const { call } = site.fact;
  const action = site.fn.calls.find((item) => item.into && item.into.argIndex === 0 && item.into.pos === call.pos && item.into.end === call.end);
  if (!action || !action.call.path.length) return null;
  const found = definition(codebase, site.fn.file, action.call.path[0]);
  return found ? slicesOf(codebase).get(found.file) || null : null;
}

/**
 * The holder React and Redux keep data in, named the way they are known: component state for the setter of useState
 * or useReducer, and the Redux store, with its slice when the code shows it, for what useSelector reads and what the
 * dispatch of useDispatch is handed, so reading and writing a slice is one holder.
 * @param {{name: string, fact: import('../../core').CallFact, fn: object}} origin the call the holder comes from
 * @param {{fact: import('../../core').CallFact, fn: object}|null} site the call that hands data to the holder, if any
 * @param {import('./codebase').Codebase} codebase
 * @returns {string|null}
 */
function holderName(origin, site, codebase) {
  if (languageName(origin.fn.file) !== JS) return null;
  if (LOCAL_STATE.has(origin.name)) return 'component state';
  const slice = SELECTOR.test(origin.name) ? sliceRead(codebase, origin.fact.args[0], origin.fn) : DISPATCH.test(origin.name) ? sliceDispatched(codebase, site) : undefined;
  if (slice === undefined) return null;
  return slice ? `redux store ${slice}` : 'redux store';
}

/**
 * The field names of a literal object at every depth, once each, like items, list, isLoading and error for
 * { items: [], list: { isLoading: false, error: null } }.
 * @param {import('../../core').LiteralShape|null|undefined} shape
 * @returns {string[]}
 */
function allFields(shape) {
  if (!shape) return [];
  return [...new Set([...shape.fields, ...Object.values(shape.nested || {}).flatMap(allFields)])];
}

/**
 * The fields the functions of a slice file that make a piece of initial state return, like makeEntryState().
 * @param {object} part
 * @returns {string[]}
 */
function factoryFields(part) {
  return part.functions.filter((fn) => STATE_FACTORY.test(simpleName(fn.name))).flatMap((fn) => fn.facts.returns.flatMap((item) => allFields(item.shape)));
}

/**
 * The initial state of each store slice as a data record of role slice, so field-vocabulary compares how slices name
 * their loading flags and errors: the initialState a createSlice call is given, written in place or as a variable,
 * and, for a reducer file a combineReducers call names, its variable named like initialState; with the fields of the
 * functions of that file that make a piece of initial state.
 * @param {import('./codebase').Codebase} codebase
 * @returns {{name: string, file: string, line: number, fields: string[], role: string}[]}
 */
function records(codebase) {
  const slices = slicesOf(codebase);
  const found = [];
  for (const part of codebase.parts.filter((each) => languageName(each.file) === JS)) {
    const made = callsOf(part).filter((fact) => simpleName(fact.call.name) === 'createSlice' && fact.args[0] && fact.args[0].shape);
    for (const fact of made) {
      const { shape } = fact.args[0];
      const ref = shape.refs && shape.refs.initialState;
      const held = ref ? definition(codebase, part.file, ref) : null;
      const initial = (shape.nested && shape.nested.initialState) || (held && held.binding.shape) || null;
      if (initial) found.push({ name: `${shape.values.name || slices.get(part.file) || simpleName(part.file)} slice`, file: part.file, line: part.lineAt(fact.call.pos), fields: [...new Set([...allFields(initial), ...factoryFields(part)])], role: 'slice' });
    }
    if (made.length || !slices.has(part.file)) continue;
    const initial = part.bindings.find((binding) => /initialstate/i.test(binding.name) && binding.shape);
    const reducer = initial ? part.functions.find((fn) => fn.params.some((param) => param.default === initial.name)) : null;
    if (initial) found.push({ name: `${slices.get(part.file)} slice`, file: part.file, line: reducer ? reducer.startLine : 1, fields: [...new Set([...allFields(initial.shape), ...factoryFields(part)])], role: 'slice' });
  }
  return found;
}

/**
 * What a function is in React, for the wording of explanations, read from the top-level function it is written in,
 * so a callback inside a component is worded as part of it: a hook for a function named use..., a component for one
 * named with a capital that puts values into markup.
 * @param {{name: string, file: string}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {string|null}
 */
function label(fn, codebase) {
  if (languageName(fn.file) !== JS) return null;
  const top = fn.name.split(' > ')[0];
  const name = simpleName(top);
  if (/^use[A-Z0-9]/.test(name)) return 'hook';
  const owner = codebase.files.get(fn.file).functions.find((other) => other.name === top);
  return /^[A-Z]/.test(name) && owner && owner.facts.sites.some((site) => site.kind === 'ui') ? 'component' : null;
}

module.exports = {
  name: 'react-redux',
  detect,
  holderName,
  records,
  label,
  ideas: { slice: { 'loading flag': ['loaded', 'fetched', 'status', 'creating', 'updating', 'deleting', 'removing', 'mutating', 'saved'] } },
};
