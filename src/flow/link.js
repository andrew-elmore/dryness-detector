const { languageOf } = require('../extract');
const { readType, typeName, simpleName } = require('./identity');
const { bindersOf, innermostOwners, placeKey } = require('./ports');
const { callOp } = require('./taxonomy');

const RECEIVERS = new Set(['this', 'self', 'Self']);
const SUPERS = new Set(['super', 'base']);
const CONSTRUCTORS = ['constructor', '__init__', 'new'];
const BUILT = ['constructor', '__init__'];
const PATH_ROOTS = new Set(['crate', 'self', 'super']);
const MAX_BASES = 4;
const RECORD_LITERAL = /^([A-Z]\w*)\s*\{/;
const OWN_VALUES = /^(literal|array|template|op:)/;

/**
 * Where a call or a reference to a function goes. A strong link follows the language's own rules: imports and
 * exports, module paths, the declared type of the object a method is called on, the class a method is written in, and
 * the one class or impl that implements an interface or trait. A weak link is the one function a plain script can
 * reach by its name and number of arguments, or the one method or function held in an object, outside test files,
 * that a method call on a value whose type cannot be told can reach by its name and number of arguments. An
 * unresolved link goes to code of the codebase whose function cannot be told: several fit, a type of the codebase
 * declares the method with no body and nothing implements it, the method is called on a value written in place,
 * like a tuple, that the codebase may implement it for, or no rule links a call that is named like a function of the
 * codebase and is made on a value not known to be outside it; never guessed. A strong link found through a type the
 * callers of a function tell, rather than one written, is weak.
 * @typedef {object} Link
 * @property {'strong'|'weak'|'unresolved'} kind
 * @property {object[]} targets the function it goes to; empty for an unresolved link
 * @property {boolean} [byName] whether it was found by the method's name and number of arguments alone
 */

/**
 * What is known of a value a method is called on. A value whose type is told and is no type of the codebase, like a
 * pool from a package or what a builder of one gives back, is outside the codebase, so its methods are not the
 * codebase's, unless the value is known to be code of the codebase, like a module of it.
 * @typedef {object} Value
 * @property {boolean} told whether its type can be told
 * @property {string|null} type the type as written, when it is told and written
 * @property {string|null} file the file the type is written in
 * @property {boolean} [inferred] whether it was told by what the callers of a function hand it, not written
 * @property {boolean} [codebase] whether it is a module, function or type of the codebase
 */

/**
 * A qualified name with a Rust trait impl written as its type, like OrderView::from for <OrderView as From>::from.
 * @param {string} name
 * @returns {string}
 */
function plainName(name) {
  return name.replace(/^<(\S+) as [^>]+>/, '$1');
}

/**
 * The class, struct or other type a function is a method of, from its qualified name, or null for a function of no
 * type or one written inside another function.
 * @param {string} name
 * @returns {string|null}
 */
function ownerOf(name) {
  if (name.includes(' > ')) return null;
  const segments = plainName(name).split(/::|\./);
  return segments.length > 1 ? segments[segments.length - 2] : null;
}

/**
 * The name a written base type stands for, without generic arguments or a namespace, like IRepository for
 * Shop.Data.IRepository<Order>.
 * @param {string} text
 * @returns {string|null}
 */
function baseName(text) {
  const read = readType(text);
  return read ? read.name.split(/::|\./).pop() : null;
}

/**
 * The type a constructor call makes: the type a Rust path names before its constructor, like ItemService for
 * ItemService::new(pool), or else the type called, without its module.
 * @param {import('../core').CallFact['call']} call
 * @returns {string}
 */
function madeType(call) {
  if (call.path.length > 1 && /^[A-Z]/.test(call.path[call.path.length - 2]) && !/^[A-Z]/.test(call.name)) return call.path[call.path.length - 2];
  return baseName(call.name) || call.name;
}

/**
 * Adds a value to the list a map keeps under a key.
 * @param {Map<string, object[]>} map
 * @param {string} key
 * @param {object} value
 */
function addTo(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/**
 * The functions of the codebase indexed for linking: by file and qualified name, by file and where they start, by
 * language, type and name for methods, a function a constructor sets on this or self, like
 * `this.submitForm = (email) => ...`, counting as a method, by language and name for those a plain script declares at
 * its top level, by language and simple name for those outside test files that a method call can reach (methods, and
 * functions written inside another function or an object), by language and simple name for those outside test files
 * other than constructors, the types of the codebase, those that declare a method or are declared, and the types each
 * interface, base class or trait is implemented by, from declarations and Rust trait impls.
 * @param {object[]} parts the consistency input of every file
 * @param {object[]} functions
 * @param {Map<string, object[]>} declarations by name
 * @returns {object}
 */
function indexOf(parts, functions, declarations) {
  const index = { qualified: new Map(), starts: new Map(), methods: new Map(), members: new Map(), named: new Map(), types: new Set(), globals: new Map(), implementers: new Map(), bases: new Map() };
  for (const fn of functions) {
    const lang = languageOf(fn.file).name;
    const tested = languageOf(fn.file).tests.test(fn.file);
    addTo(index.qualified, `${fn.file}#${fn.name}`, fn);
    if ((ownerOf(fn.name) || fn.name.includes(' > ')) && !tested) addTo(index.members, `${lang}|${simpleName(fn.name)}`, fn);
    if (!tested && !CONSTRUCTORS.includes(simpleName(fn.name))) addTo(index.named, `${lang}|${simpleName(fn.name)}`, fn);
    if (plainName(fn.name) !== fn.name) addTo(index.qualified, `${fn.file}#${plainName(fn.name)}`, fn);
    index.starts.set(`${fn.file}#${fn.start}`, fn);
    const owner = ownerOf(fn.name);
    const assigned = fn.name.match(/^([^>]+) > (?:this|self)\.([\w$]+)$/);
    if (owner) {
      addTo(index.methods, `${lang}|${owner}|${simpleName(fn.name)}`, fn);
      index.types.add(`${lang}|${owner}`);
    } else if (assigned && CONSTRUCTORS.includes(simpleName(assigned[1])) && ownerOf(assigned[1])) addTo(index.methods, `${lang}|${ownerOf(assigned[1])}|${assigned[2]}`, fn);
    const trait = fn.name.match(/^<(\S+) as ([^>]+)>::/);
    if (trait) addTo(index.implementers, `${lang}|${trait[2]}`, trait[1]);
  }
  for (const declaration of [...declarations.values()].flat()) {
    const lang = languageOf(declaration.file).name;
    index.types.add(`${lang}|${declaration.name}`);
    for (const base of declaration.bases.map(baseName).filter(Boolean)) {
      addTo(index.implementers, `${lang}|${base}`, declaration.name);
      addTo(index.bases, `${lang}|${declaration.name}`, base);
    }
  }
  for (const part of parts) {
    const lang = languageOf(part.file);
    const facts = part.module;
    if (!lang.scope.globals || !facts || facts.imports.length || facts.exports.length || facts.stars.length) continue;
    for (const decl of facts.decls.filter((item) => item.start !== undefined)) {
      const fn = index.starts.get(`${part.file}#${decl.start}`);
      if (fn) addTo(index.globals, `${lang.name}|${decl.name}`, fn);
    }
  }
  return index;
}

/**
 * Whether a function can be called with a number of arguments: no fewer than its parameters a caller must pass, those
 * neither optional nor variadic, and no more than all of them, with no upper bound when one is variadic.
 * @param {object} fn
 * @param {number|null} count null when the number is not known
 * @returns {boolean}
 */
function fits(fn, count) {
  if (count === null) return true;
  const required = fn.params.filter((param) => !param.optional && !param.variadic).length;
  return count >= required && (count <= fn.params.length || fn.params.some((param) => param.variadic));
}

/**
 * The link to the functions a name or path can go to: strong when there is one, or one that fits the number of
 * arguments, unresolved when there are several, and none when there are none.
 * @param {object[]} candidates
 * @param {number|null} count
 * @returns {Link|null}
 */
function settle(candidates, count) {
  const unique = [...new Set(candidates)];
  if (!unique.length) return null;
  const fitting = unique.length > 1 ? unique.filter((fn) => fits(fn, count)) : unique;
  return fitting.length === 1 ? { kind: 'strong', targets: fitting } : { kind: 'unresolved', targets: [] };
}

/**
 * The functions of a file with a qualified name.
 * @param {object} env
 * @param {string} file
 * @param {string} name
 * @returns {object[]}
 */
function named(env, file, name) {
  return env.index.qualified.get(`${file}#${name}`) || [];
}

/**
 * The file a module names, as the language reads it from a file, remembered.
 * @param {object} env
 * @param {object} lang
 * @param {string} file
 * @param {string} module
 * @returns {string|null}
 */
function moduleFile(env, lang, file, module) {
  const key = `${file}|${module}`;
  if (!env.modules.has(key)) env.modules.set(key, lang.resolveModule(file, module, env.files));
  return env.modules.get(key);
}

/**
 * The methods a type has with a name, its own or, when it has none, those of the types it extends, at most a few
 * levels up. Of several, those in the given files are kept when any are.
 * @param {object} env
 * @param {object} lang
 * @param {string} owner
 * @param {string} method
 * @param {Set<string>|null} [files]
 * @param {number} [depth]
 * @returns {object[]}
 */
function methodsOf(env, lang, owner, method, files = null, depth = 0) {
  const own = env.index.methods.get(`${lang.name}|${owner}|${method}`) || [];
  const kept = files && own.length > 1 ? own.filter((fn) => files.has(fn.file)) : [];
  if (own.length || depth >= MAX_BASES) return kept.length ? kept : own;
  return (env.index.bases.get(`${lang.name}|${owner}`) || []).flatMap((base) => methodsOf(env, lang, base, method, null, depth + 1));
}

/**
 * The methods a method called on a value of a type can be: the type's own method, or the methods of the types that
 * implement it when it is an interface, base class or trait. A collection or a type the codebase does not declare a
 * method of gives none.
 * @param {object} env
 * @param {object} lang
 * @param {string|null} type the type as written
 * @param {string} method
 * @returns {object[]}
 */
function typedTargets(env, lang, type, method) {
  const read = type ? typeName(type, lang.vocab) : null;
  if (!read || !read.name || read.many) return [];
  const own = methodsOf(env, lang, read.name, method);
  return own.length ? own : (env.index.implementers.get(`${lang.name}|${read.name}`) || []).flatMap((impl) => methodsOf(env, lang, impl, method));
}

/**
 * The link of a method called on a value of a type, as typedTargets finds it, or unresolved when none is found but
 * the type is one the codebase declares with that method, like an interface method no class implements.
 * @param {object} env
 * @param {object} lang
 * @param {string|null} type
 * @param {string} method
 * @param {number|null} count
 * @returns {Link|null}
 */
function typedCall(env, lang, type, method, count) {
  const link = settle(typedTargets(env, lang, type, method), count);
  const read = link || !type ? null : typeName(type, lang.vocab);
  const declared = read && read.name && !read.many ? (env.context.declarations.get(read.name) || []).filter((declaration) => languageOf(declaration.file) === lang) : [];
  return link || (declared.some((declaration) => (declaration.methods || []).includes(method)) ? { kind: 'unresolved', targets: [] } : null);
}

/**
 * The type a file's module-level variable evidently has, from its binding.
 * @param {object} env
 * @param {string} file
 * @param {string} name
 * @returns {string|null}
 */
function valueType(env, file, name) {
  const binding = (env.context.bindings.get(file) || new Map()).get(name);
  return (binding && binding.type) || null;
}

/**
 * A value of a type written in a file: told unless opaqueType leaves the type unknown.
 * @param {object} env
 * @param {object} lang
 * @param {string} type
 * @param {string} file
 * @returns {Value}
 */
function typedValue(env, lang, type, file) {
  return { told: !opaqueType(env, lang, type, file), type, file };
}

/**
 * The value a field of a type holds, as its declared type tells: the type written on its declaration, or else what
 * its constructor sets it to through this or self: an object it builds there, like orders in
 * `self.orders = OrderRepo(self.conn)`, a typed parameter, like repo in
 * `def __init__(self, repo: OrderRepo): self.repo = repo`, or an untyped parameter whose value the code that builds
 * the type tells, as paramValue tells it. Null when none of these is found.
 * @param {object} env
 * @param {object} lang
 * @param {string} owner
 * @param {string} field
 * @returns {Value|null}
 */
function fieldType(env, lang, owner, field) {
  for (const declaration of (env.context.declarations.get(owner) || []).filter((item) => languageOf(item.file) === lang)) {
    const declared = declaration.fields.find((item) => item.name === field);
    if (declared && declared.type) return typedValue(env, lang, declared.type, declaration.file);
  }
  for (const ctor of CONSTRUCTORS.flatMap((name) => env.index.methods.get(`${lang.name}|${owner}|${name}`) || [])) {
    const site = ctor.facts.sites.find((item) => item.kind === 'write' && /^(this|self)\./.test(item.target) && item.target.replace(/^(this|self)\./, '') === field);
    if (!site) continue;
    const made = ctor.calls.find((fact) => fact.call.construct && fact.top[0] === site.start && fact.top[1] === site.end);
    if (made) return typedValue(env, lang, madeType(made.call), ctor.file);
    const read = (item) => (ctor.events.get(item.name) || []).some((event) => event.kind === 'use' && event.pos >= site.start && event.pos < site.end);
    const param = ctor.params.find((item) => item.type && read(item));
    if (param) return typedValue(env, lang, param.type, ctor.file);
    const untyped = ctor.params.findIndex((item) => !item.type && read(item));
    const handed = untyped >= 0 ? paramValue(env, lang, ctor, untyped) : null;
    if (handed && handed.told) return handed;
  }
  return null;
}

/**
 * The value a path of fields read from a value holds, like the repository in _uow.Orders or uow.orders: each field
 * read from the type the value before it holds. A field of a value whose type cannot be told cannot be told either; a
 * field of a value outside the codebase is outside it too; a field of a type of the codebase whose type cannot be
 * found cannot be told. A field of a value whose type callers told is told by them too.
 * @param {object} env
 * @param {object} lang
 * @param {Value} value
 * @param {string[]} fields
 * @returns {Value}
 */
function memberType(env, lang, value, fields) {
  let current = value;
  for (const field of fields) {
    if (!current.told || !current.type) return { ...current, type: null };
    const read = typeName(current.type, lang.vocab);
    if (!read || !read.name || read.many || !env.context.declarations.has(read.name)) return { ...current, type: null };
    const next = fieldType(env, lang, read.name, field) || { told: false, type: null, file: current.file };
    current = current.inferred ? { ...next, inferred: true } : next;
  }
  return current;
}

/**
 * The type a function written around a name gives it: a definition's evident type, like Arc<dyn OrderRepo> for the
 * repo a Rust State(repo): State<Arc<dyn OrderRepo>> parameter binds, a parameter's annotation, the type a
 * constructor call it is set from makes, or the return type of the function a call it is set from links to, like
 * UserInDB for `user = await users.get_user(name)`.
 * @param {object} env
 * @param {object} binder
 * @param {string} name
 * @returns {string|null}
 */
function localType(env, binder, name) {
  const defs = (binder.events.get(name) || []).filter((event) => event.kind === 'def');
  const typed = defs.find((event) => event.type);
  if (typed) return typed.type;
  const param = binder.params.find((item) => item.name === name);
  if (param) return param.type;
  for (const def of defs.filter((event) => event.span)) {
    const fact = binder.calls.find((item) => item.top[0] === def.span[0] && item.top[1] === def.span[1]);
    if (fact && fact.call.construct) return madeType(fact.call);
    const link = fact ? env.callLink(binder, fact) : null;
    if (link && link.targets.length && link.targets[0].returnType) return link.targets[0].returnType;
  }
  return null;
}

/**
 * The call whose result a method call is made on, like ItemService::new(pool) in ItemService::new(pool).add(body).
 * @param {object} fn the function both calls are written in
 * @param {import('../core').CallFact} fact
 * @returns {import('../core').CallFact|null}
 */
function innerCall(fn, fact) {
  return fn.calls.find((item) => item.into && item.into.argIndex === -1 && item.into.pos === fact.call.pos && item.into.end === fact.call.end) || null;
}

/**
 * What is known of the value a call gives back: the type a constructor call makes; the return type of the one
 * function the call links to, with Self read as that function's type; nothing told for a macro or for a call whose
 * link has no one function or no return type; outside the codebase for any other call that goes outside it, a
 * function of a package or a method of a value outside the codebase, like route in Router::new().route(...), and
 * not told for a method of a value whose type cannot be told, like fetch_one on what a query macro gives.
 * @param {object} env
 * @param {object} lang
 * @param {object} fn the function the call is written in
 * @param {import('../core').CallFact} fact
 * @returns {Value}
 */
function resultOf(env, lang, fn, fact) {
  if (fact.call.construct) return typedValue(env, lang, madeType(fact.call), fn.file);
  if (fact.call.macro) return { told: false, type: null, file: fn.file };
  const link = env.callLink(fn, fact);
  if (link) {
    const target = link.targets.length === 1 ? link.targets[0] : null;
    const read = target && target.returnType ? typeName(target.returnType, lang.vocab) : null;
    const type = read && read.name === 'Self' ? ownerOf(target.name) : target && target.returnType;
    return type ? typedValue(env, lang, type, target.file) : { told: false, type: null, file: fn.file };
  }
  if (fact.call.receiver === null) return { told: true, type: null, file: fn.file };
  return { told: receiverTold(env, lang, fn, fact), type: null, file: fn.file };
}

/**
 * Whether the type of the value a method call is made on can be told: plain names as pathValue tells, the result
 * of another call as resultOf tells, and a value written in place with no call, like a tuple or a literal, whose type
 * is the language's own.
 * @param {object} env
 * @param {object} lang
 * @param {object} fn
 * @param {import('../core').CallFact} fact
 * @returns {boolean}
 */
function receiverTold(env, lang, fn, fact) {
  if (fact.call.path.length > 1) return pathValue(env, lang, fact.call.path.slice(0, -1), fn).told;
  const inner = innerCall(fn, fact);
  return inner ? resultOf(env, lang, fn, inner).told : true;
}

/**
 * The names a function can see bound by itself and the functions it is written inside, remembered.
 * @param {object} env
 * @param {object} fn
 * @returns {Map<string, object>}
 */
function bindersFor(env, fn) {
  if (!env.binders.has(fn)) env.binders.set(fn, bindersOf(fn, env.parts.get(fn.file).functions));
  return env.binders.get(fn);
}

/**
 * The function a plain name calls when a function it is written inside declares one of that name, innermost first.
 * @param {object} env
 * @param {object} fn
 * @param {string} name
 * @returns {object[]}
 */
function nestedFunction(env, fn, name) {
  const outers = env.parts.get(fn.file).functions.filter((outer) => outer.startLine <= fn.startLine && outer.endLine >= fn.endLine);
  outers.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine));
  for (const outer of outers) {
    const found = named(env, fn.file, `${outer.name} > ${name}`);
    if (found.length) return found;
  }
  return [];
}

/**
 * The functions a JavaScript name stands for once followed through imports and exports, with the members read from
 * it: a function declared at the top level of a file, a function a top-level object holds, also through another
 * top-level object it holds by name, like Articles.get in export default { Articles }, a static method of a class, a
 * method of the type a module-level variable or an exported value evidently has, like place in service.place for
 * `const service = new OrderService(repo)` or save in orderRepo.save for `module.exports = new OrderRepo()`, or the
 * default export of a module called or read as a whole.
 * @param {object} env
 * @param {object} lang
 * @param {{file: string, name: string}|{namespace: string}|null} found
 * @param {string[]} rest the members read from it, in order
 * @returns {object[]}
 */
function exportTargets(env, lang, found, rest) {
  if (!found) return [];
  if (found.namespace) {
    const inner = rest.length ? lang.resolveExport(env.tables, found.namespace, rest[0]) : null;
    if (inner) return exportTargets(env, lang, inner, rest.slice(1));
    const fallback = lang.resolveExport(env.tables, found.namespace, 'default');
    return fallback && !fallback.namespace ? exportTargets(env, lang, fallback, rest) : [];
  }
  const decl = env.tables.get(found.file).decls.get(found.name);
  if (!rest.length) return decl && decl.start !== undefined ? [env.index.starts.get(`${found.file}#${decl.start}`)].filter(Boolean) : [];
  const member = (env.parts.get(found.file).module.members || []).find((item) => item.owner === found.name && item.name === rest[0]);
  if (member && member.local) return exportTargets(env, lang, lang.resolveLocal(env.tables, found.file, member.local), rest.slice(1));
  if (rest.length > 1) return [];
  if (member) return [env.index.starts.get(`${found.file}#${member.start}`)].filter(Boolean);
  const own = named(env, found.file, `${found.name}.${rest[0]}`);
  return own.length ? own : typedTargets(env, lang, (decl && decl.type) || valueType(env, found.file, found.name), rest[0]);
}

/**
 * The link of a path in a language whose files reach each other through what they export: a name the file declares
 * or imports, followed to the declaration, with the members read from it; or, for a plain script that binds no such
 * name, the one top-level function of a script by name and number of arguments, as a weak link.
 * @param {object} env
 * @param {object} lang
 * @param {string[]} segments
 * @param {string} file
 * @param {number|null} count
 * @returns {Link|null}
 */
function exportsPath(env, lang, segments, file, count) {
  const found = lang.resolveLocal(env.tables, file, segments[0]);
  if (found) return settle(exportTargets(env, lang, found, segments.slice(1)), count);
  const facts = env.parts.get(file).module;
  const script = facts && !facts.imports.length && !facts.exports.length && !facts.stars.length;
  if (segments.length > 1 || !script || !lang.scope.globals) return null;
  const fitting = (env.index.globals.get(`${lang.name}|${segments[0]}`) || []).filter((fn) => fits(fn, count));
  if (fitting.length === 1) return { kind: 'weak', targets: fitting };
  return (env.index.globals.get(`${lang.name}|${segments[0]}`) || []).length ? { kind: 'unresolved', targets: [] } : null;
}

/**
 * The functions a full module path names: the longest start of it that is a file of the codebase, and the rest as a
 * qualified name in that file, or as a type and its method anywhere in the codebase when the file has no such name,
 * like a Rust impl written in another file than its struct, or as a module-level variable of that file and a method
 * of the type it evidently has.
 * @param {object} env
 * @param {object} lang
 * @param {string} file the file the path is written in
 * @param {string[]} full
 * @returns {object[]}
 */
function inModules(env, lang, file, full) {
  const { separator } = lang.scope;
  for (let length = full.length - 1; length >= 1; length -= 1) {
    const target = moduleFile(env, lang, file, full.slice(0, length).join(separator));
    if (!target) continue;
    const rest = full.slice(length);
    const own = named(env, target, rest.join(separator));
    if (own.length || rest.length !== 2) return own;
    const methods = methodsOf(env, lang, rest[0], rest[1]);
    return methods.length ? methods : typedTargets(env, lang, valueType(env, target, rest[0]), rest[1]);
  }
  return [];
}

/**
 * The link of a path in a language whose files reach each other through module paths, like Python and Rust: a name
 * the file imports, with its module path in front; a function, or a type's method, or a function of a module written
 * inline, that the file declares; a method of the type a module-level variable of the file evidently has; a module
 * the file declares with mod, or crate, self or super; or a type's method declared anywhere, like OrderView::from.
 * @param {object} env
 * @param {object} lang
 * @param {string[]} segments
 * @param {string} file
 * @param {number|null} count
 * @returns {Link|null}
 */
function modulesPath(env, lang, segments, file, count) {
  const { separator } = lang.scope;
  const [head] = segments;
  const binding = (env.context.bindings.get(file) || new Map()).get(head);
  const mods = (env.parts.get(file).module || {}).mods || [];
  if (binding && binding.module) return settle(inModules(env, lang, file, [...binding.module.split(separator), ...(binding.member ? [binding.member] : []), ...segments.slice(1)]), count);
  const own = named(env, file, segments.join(separator));
  if (own.length) return settle(own, count);
  if (binding && binding.type && segments.length === 2) return typedCall(env, lang, binding.type, segments[1], count);
  if (mods.includes(head) || PATH_ROOTS.has(head)) return settle(inModules(env, lang, file, segments), count);
  return segments.length === 2 ? settle(methodsOf(env, lang, head, segments[1]), count) : null;
}

/**
 * The files whose namespaces a C# file can see a type in: those that declare it in the file's own namespace or one
 * around it, or in a namespace the file brings in with using; null when no declaration of it is seen that way.
 * @param {object} env
 * @param {object} lang
 * @param {string} type
 * @param {string} file
 * @returns {Set<string>|null}
 */
function visibleFiles(env, lang, type, file) {
  const facts = env.parts.get(file).module || {};
  const scopes = new Set(facts.usings || []);
  for (const space of facts.namespaces || []) space.split('.').forEach((_, index, parts) => scopes.add(parts.slice(0, index + 1).join('.')));
  const files = (env.context.declarations.get(type) || []).map((declaration) => declaration.file).filter((other) => languageOf(other) === lang);
  const seen = files.filter((other) => {
    const spaces = (env.parts.get(other).module || {}).namespaces || [];
    return !spaces.length || spaces.some((space) => scopes.has(space));
  });
  return seen.length ? new Set(seen) : null;
}

/**
 * The link of a path in a language whose types are reached through namespaces, like C#: a plain name is a method of
 * the function's own class or one it extends, or of a class a using static brings in; a qualified name is a static
 * method of the type named before the method, as the file's namespaces and usings see it, or, written with its
 * namespace, like App.Legacy.TeamView.Make, the type declaredAt finds when it finds one.
 * @param {object} env
 * @param {object} lang
 * @param {string[]} segments
 * @param {object|null} fn
 * @param {string} file
 * @param {number|null} count
 * @returns {Link|null}
 */
function namespacesPath(env, lang, segments, fn, file, count) {
  const method = segments[segments.length - 1];
  if (segments.length > 1) {
    const type = segments[segments.length - 2];
    const written = segments.length > 2 ? declaredAt(env, lang, file, segments.slice(0, -1)) : [];
    const files = written.length ? new Set(written.map((declaration) => declaration.file)) : visibleFiles(env, lang, type, file);
    return settle(methodsOf(env, lang, type, method, files), count);
  }
  const owner = fn ? ownerOf(fn.name.split(' > ')[0]) : null;
  const own = owner ? methodsOf(env, lang, owner, method) : [];
  if (own.length) return settle(own, count);
  return settle(((env.parts.get(file).module || {}).statics || []).flatMap((type) => methodsOf(env, lang, type.split('.').pop(), method)), count);
}

/**
 * The link of a path written in a function: a function declared inside one it is written in; a method of a type the
 * function's own type extends, called through super or base where paths are written with dots (with ::, as in Rust,
 * super names a module); a method through this, self or the receiver, of the function's own type or, through a path
 * of fields, of the last field's type, like _uow.Orders.Save; a method of a variable's or parameter's declared type,
 * or of a field's when the language reads fields by bare name, also through a path of fields read from it, like
 * uow.orders.add_order; and otherwise what the file's language reaches the name through. A name bound to a value in
 * the function or one around it is no function. A link through a type the callers of a function tell is weak.
 * @param {object} env
 * @param {string[]} segments the path as written, the called or referenced name last
 * @param {object|null} fn the function it is written in, or null at the top level of a file
 * @param {string} file
 * @param {number|null} count the number of arguments, when it is a call
 * @returns {Link|null}
 */
function linkPath(env, segments, fn, file, count) {
  const lang = languageOf(file);
  if (!lang || !lang.scope) return null;
  const [head] = segments;
  const method = segments[segments.length - 1];
  const fields = segments.slice(1, -1);
  const binders = fn ? bindersFor(env, fn) : new Map();
  const owner = fn ? ownerOf(fn.name.split(' > ')[0]) : null;
  const typed = (value) => {
    const link = value.type ? typedCall(env, lang, value.type, method, count) : null;
    return link && value.inferred && link.kind === 'strong' ? { ...link, kind: 'weak' } : link;
  };
  if (fn && segments.length === 1) {
    const nested = nestedFunction(env, fn, head);
    if (nested.length) return settle(nested, count);
  }
  if (fn && SUPERS.has(head) && lang.scope.separator === '.' && !binders.has(head)) {
    return owner && segments.length === 2 ? settle((env.index.bases.get(`${lang.name}|${owner}`) || []).flatMap((base) => methodsOf(env, lang, base, method)), count) : null;
  }
  if (fn && (RECEIVERS.has(head) || (fn.facts.receiver && fn.facts.receiver.name === head))) {
    if (!owner) return null;
    return segments.length === 2 ? settle(methodsOf(env, lang, owner, method), count) : typed(memberType(env, lang, { told: true, type: owner, file: fn.file }, fields));
  }
  if (binders.has(head)) return segments.length > 1 ? typed(memberType(env, lang, localValue(env, lang, binders.get(head), head), fields)) : null;
  const field = fn && segments.length > 1 && lang.vocab.bareFields && owner ? fieldType(env, lang, owner, head) : null;
  if (field) return typed(memberType(env, lang, field, fields));
  if (lang.scope.kind === 'exports') return exportsPath(env, lang, segments, file, count);
  if (lang.scope.kind === 'modules') return modulesPath(env, lang, segments, file, count);
  return namespacesPath(env, lang, segments, fn, file, count);
}

/**
 * Whether a type a value is written with leaves its methods unknown: a type the codebase does not declare and that
 * no name the file binds stands for, like the generic parameter S in `struct Service<S: Store> { store: S }`, in a
 * language whose files bind the types they use from elsewhere. A primitive, a collection, a declared type, a bound
 * type, and any type in a language whose types are reached through namespaces are known.
 * @param {object} env
 * @param {object} lang
 * @param {string} type
 * @param {string} file the file the type is written in
 * @returns {boolean}
 */
function opaqueType(env, lang, type, file) {
  const read = typeName(type, lang.vocab);
  if (!read || !read.name || read.many || lang.scope.kind === 'namespaces' || env.context.declarations.has(read.name)) return false;
  return !(env.context.bindings.get(file) || new Map()).has(read.name);
}

/**
 * What is known of the value a variable or parameter a function binds holds: its type, as localType finds it, told
 * unless opaqueType leaves it unknown; for a parameter with no type, what the function's callers hand it, as
 * paramValue tells; or, with no type, told only when a definition of it holds the result of a call
 * whose value resultOf tells, like conn in `conn = sqlite3.connect()`, which is outside the codebase, and not told for
 * one that holds what a macro, or a method of a value whose type cannot be told, gives back. A variable asked for again
 * while its own value is worked out, like x in `x = x.next()`, counts as told, so the question ends.
 * @param {object} env
 * @param {object} lang
 * @param {object} binder the function that binds it
 * @param {string} name
 * @returns {Value}
 */
function localValue(env, lang, binder, name) {
  const type = localType(env, binder, name);
  if (type) return typedValue(env, lang, type, binder.file);
  const index = binder.params.findIndex((item) => item.name === name);
  if (index >= 0) return paramValue(env, lang, binder, index);
  const key = `${binder.key}|${name}`;
  if (env.valuing.has(key)) return { told: true, type: null, file: binder.file };
  env.valuing.add(key);
  const told = (binder.events.get(name) || []).filter((event) => event.kind === 'def' && event.span).some((def) => {
    const fact = binder.calls.find((item) => item.top[0] === def.span[0] && item.top[1] === def.span[1]);
    return Boolean(fact) && resultOf(env, lang, binder, fact).told;
  });
  env.valuing.delete(key);
  return { told, type: null, file: binder.file };
}

/**
 * Whether a file binds a name to an import that reaches no file of the codebase, like a package.
 * @param {object} env
 * @param {object} lang
 * @param {string} file
 * @param {string} name
 * @returns {boolean}
 */
function fromPackage(env, lang, file, name) {
  const binding = (env.context.bindings.get(file) || new Map()).get(name);
  if (!binding || !binding.module) return false;
  if (lang.scope.kind === 'exports') return !lang.resolveLocal(env.tables, file, name);
  const member = binding.member ? moduleFile(env, lang, file, `${binding.module}${lang.scope.separator}${binding.member}`) : null;
  return !moduleFile(env, lang, file, binding.module) && !member;
}

/**
 * The module-level variable a name a file defines or imports from a file of the codebase stands for: the file that
 * defines it, its name there, the type it evidently has, and whether it is set from a call of a name imported from a
 * package, like superagent in `const superagent = superagentPromise(agent)`. Null for a function, a type, a module, a
 * name imported from a package and a name the file does not bind.
 * @param {object} env
 * @param {object} lang
 * @param {string} head
 * @param {string} file
 * @returns {{file: string, name: string, type: string|null, packaged: boolean}|null}
 */
function variableOf(env, lang, head, file) {
  const binding = (env.context.bindings.get(file) || new Map()).get(head);
  if (!binding) return null;
  let target = binding.module ? moduleFile(env, lang, file, binding.module) : file;
  let name = binding.module ? binding.member : head;
  let declared = null;
  if (lang.scope.kind === 'exports') {
    const found = lang.resolveLocal(env.tables, file, head);
    const table = found && found.file ? env.tables.get(found.file) : null;
    const decl = table ? table.decls.get(found.name) : null;
    if (!decl || decl.start !== undefined) return null;
    [target, name, declared] = [found.file, found.name, decl.type || null];
  }
  if (!target || !name || named(env, target, name).length || env.context.declarations.has(name)) return null;
  const defined = (env.context.bindings.get(target) || new Map()).get(name);
  const packaged = Boolean(defined && defined.from && fromPackage(env, lang, target, defined.from));
  return { file: target, name, type: declared || valueType(env, target, name), packaged };
}

/**
 * Whether a module-level variable a file defines or imports from a file of the codebase holds a value whose type
 * cannot be told, like service in `const service = makeService(repo)`. A function, a type, a module, a name imported
 * from a package, and a variable set from a call of a name imported from a package are no such value.
 * @param {object} env
 * @param {object} lang
 * @param {string} head
 * @param {string} file
 * @returns {boolean}
 */
function opaqueBinding(env, lang, head, file) {
  const variable = variableOf(env, lang, head, file);
  return Boolean(variable) && !variable.packaged && (!variable.type || opaqueType(env, lang, variable.type, variable.file));
}

/**
 * Whether a type is one of the codebase: a type it declares, or one it writes a method of, and no collection.
 * @param {object} env
 * @param {object} lang
 * @param {string|null} type the type as written
 * @returns {boolean}
 */
function codebaseType(env, lang, type) {
  const read = type ? typeName(type, lang.vocab) : null;
  return Boolean(read && read.name && !read.many && env.index.types.has(`${lang.name}|${read.name}`));
}

/**
 * Whether a value is known to be outside the codebase: its type is told and is no type of the codebase, and it is no
 * module, function or type of the codebase.
 * @param {object} env
 * @param {object} lang
 * @param {Value} value
 * @returns {boolean}
 */
function outside(env, lang, value) {
  return value.told && !value.codebase && !codebaseType(env, lang, value.type);
}

/**
 * The calls of the codebase that go to a function, each with the function it is written in: the calls linked to it,
 * or, for a constructor, the calls that build its type, like OrderService(repo), new OrderService(repo) or
 * Service::new(store).
 * @param {object} env
 * @param {object} lang
 * @param {object} target
 * @returns {{fn: object, fact: import('../core').CallFact}[]}
 */
function callersOf(env, lang, target) {
  const owner = ownerOf(target.name);
  if (owner && CONSTRUCTORS.includes(simpleName(target.name))) return env.constructions.get(`${lang.name}|${owner}`) || [];
  return (env.calls.get(`${lang.name}|${simpleName(target.name)}`) || []).filter(({ fn, fact }) => (env.callLink(fn, fact) || { targets: [] }).targets.includes(target));
}

/**
 * What is known of the value a call hands over as an argument: its evident type; a value the language makes itself,
 * like a string, a number, a list or a template, which is outside the codebase; what a call written there gives
 * back, as resultOf tells; or what the plain names it is written as hold, as pathValue tells.
 * @param {object} env
 * @param {object} lang
 * @param {object} fn the function the call is written in
 * @param {import('../core').ArgumentFact} arg
 * @returns {Value}
 */
function argValue(env, lang, fn, arg) {
  if (arg.type) return typedValue(env, lang, arg.type, fn.file);
  if (OWN_VALUES.test(arg.kind)) return { told: true, type: null, file: fn.file };
  const fact = arg.span ? fn.calls.find((item) => item.top[0] === arg.span[0] && item.top[1] === arg.span[1]) : null;
  if (fact) return resultOf(env, lang, fn, fact);
  return arg.ref ? pathValue(env, lang, arg.ref.split(/::|\./), fn) : { told: false, type: null, file: fn.file };
}

/**
 * What is known of the value a parameter with no type holds, from what the function's callers hand it, by keyword or
 * by place, remembered: of one type of the codebase when every caller whose value can be told hands that type, like
 * repo in `def place(repo, data)` when the only caller hands it a module-level `repo = OrderRepo()`; outside the
 * codebase when every such caller hands a value outside it, like a dict; and not told when callers differ, none can
 * be told, or there are none. A told value is marked inferred.
 * @param {object} env
 * @param {object} lang
 * @param {object} binder the function the parameter is a parameter of
 * @param {number} index
 * @returns {Value}
 */
function paramValue(env, lang, binder, index) {
  const key = `${binder.key}#${index}`;
  if (env.handed.has(key)) return env.handed.get(key);
  env.handed.set(key, { told: false, type: null, file: binder.file });
  const { name } = binder.params[index];
  const told = callersOf(env, lang, binder).map(({ fn, fact }) => {
    const arg = fact.args.find((item) => item.keyword === name) || fact.args.find((item) => !item.keyword && item.index === index);
    return arg ? argValue(env, lang, fn, arg) : null;
  }).filter((value) => value && value.told);
  const kinds = new Set(told.map((value) => (codebaseType(env, lang, value.type) ? typeName(value.type, lang.vocab).name : value.codebase ? '' : null)));
  const value = told.length && kinds.size === 1 ? { ...told[0], inferred: true } : { told: false, type: null, file: binder.file };
  env.handed.set(key, value);
  return value;
}

/**
 * What is known of a name a file binds at its top level, as the first of a path of plain names: a module-level
 * variable whose type cannot be told, as opaqueBinding tells, is not told; one whose type is evident is of that type;
 * a module, function or type of the codebase, a name imported from a file of the codebase, and crate, self, super or
 * a module the file declares with mod, are code of the codebase; a name imported from a package, a variable set from
 * a call of one, and a name the file does not bind at all, like a global, are outside the codebase.
 * @param {object} env
 * @param {object} lang
 * @param {string[]} names the path as written
 * @param {string} file
 * @returns {Value}
 */
function bindingValue(env, lang, names, file) {
  const [head] = names;
  if (names.length === 1 && opaqueBinding(env, lang, head, file)) return { told: false, type: null, file };
  const binding = (env.context.bindings.get(file) || new Map()).get(head);
  if (names.length === 1 && binding && binding.type && !binding.module) return typedValue(env, lang, binding.type, file);
  const mods = (env.parts.get(file).module || {}).mods || [];
  const variable = binding ? variableOf(env, lang, head, file) : null;
  const codebase = PATH_ROOTS.has(head) || mods.includes(head) || Boolean(binding && !fromPackage(env, lang, file, head) && !(variable && variable.packaged));
  return { told: true, type: null, file, codebase };
}

/**
 * What is known of the value a path of plain names holds, like repo, self.repo, _uow.Orders or services: super or base
 * is known; this or self is known, and a path of fields read from it is of the type its fields tell; a variable or
 * parameter is as localValue tells, and a path of fields read from it as memberType tells; a path of fields read from
 * a field read by its bare name likewise; and any other name as bindingValue tells.
 * @param {object} env
 * @param {object} lang
 * @param {string[]} names the path as written, with no method after it
 * @param {object} fn the function the path is written in
 * @returns {Value}
 */
function pathValue(env, lang, names, fn) {
  const [head] = names;
  const fields = names.slice(1);
  const owner = ownerOf(fn.name.split(' > ')[0]);
  const binders = bindersFor(env, fn);
  const known = { told: true, type: null, file: fn.file };
  if (SUPERS.has(head)) return known;
  if (RECEIVERS.has(head) || (fn.facts.receiver && fn.facts.receiver.name === head)) return fields.length && owner ? memberType(env, lang, { told: true, type: owner, file: fn.file }, fields) : known;
  if (binders.has(head)) return memberType(env, lang, localValue(env, lang, binders.get(head), head), fields);
  const field = lang.vocab.bareFields && owner ? fieldType(env, lang, owner, head) : null;
  if (field) return memberType(env, lang, field, fields);
  return bindingValue(env, lang, names, fn.file);
}

/**
 * What is known of the object a call is made on: for a plain call, the name called; for a method of a path of plain
 * names, that path, as pathValue tells; for a method of what another call gives back, that value, as resultOf tells;
 * for a method of a record written in place, its type; for a method of super() or any other value written in place,
 * a known value.
 * @param {object} env
 * @param {object} lang
 * @param {object} fn
 * @param {import('../core').CallFact} fact
 * @returns {Value}
 */
function receiverValue(env, lang, fn, fact) {
  const { call } = fact;
  if (call.receiver === null) return pathValue(env, lang, call.path.length > 1 ? call.path.slice(0, -1) : call.path, fn);
  if (call.receiver !== 'super()' && call.path.length > 1) return pathValue(env, lang, call.path.slice(0, -1), fn);
  const inner = innerCall(fn, fact);
  if (inner) return resultOf(env, lang, fn, inner);
  const record = call.receiver.match(RECORD_LITERAL);
  return record ? typedValue(env, lang, record[1], fn.file) : { told: true, type: null, file: fn.file };
}

/**
 * The link of a method call no rule of the language links, found by the method's name and number of arguments, when
 * the object it is called on holds a value whose type cannot be told, as Python duck typing, a JavaScript object
 * built by a factory, a Rust generic parameter or what a query macro gives back leave it: weak to the one method, or
 * function written inside another function or an object, outside test files and other than the calling function
 * itself, that fits; unresolved when several fit, or when the object is a value written in place with no call, like
 * a tuple, which the codebase may implement the method for. A call whose name the language knows as a standard
 * operation is not linked this way, and neither is a method of the language's built-in values, like get, add or
 * insert, unless the object's type is written and is a generic parameter: in a language whose files bring in every
 * type they name, a written type the codebase does not declare and the file does not bring in is one, like S in
 * `struct Service<S: Store> { store: S }`.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @param {boolean} inPlace whether the object is a value written in place with no call
 * @param {boolean} [generic] whether the object's type is written but cannot be told
 * @returns {Link|null}
 */
function nameLink(env, fact, fn, inPlace, generic = false) {
  const lang = languageOf(fn.file);
  const method = fact.call.name;
  const op = callOp(fact.call, lang.vocab);
  const builtin = lang.vocab.builtinMethods.has(method) && !(generic && lang.scope.kind === 'modules');
  if (builtin || (op && op.confidence === 'certain')) return null;
  const found = (env.index.members.get(`${lang.name}|${method}`) || []).filter((target) => target !== fn && fits(target, fact.args.length));
  if (!found.length) return null;
  return found.length === 1 && !inPlace ? { kind: 'weak', targets: found, byName: true } : { kind: 'unresolved', targets: [], byName: true };
}

/**
 * The link of a call no rule links but that is named like a function of the codebase other than the calling function,
 * with a number of arguments that fits it, and made on an object not known to be outside the codebase, as
 * receiverValue and outside tell: unresolved and found by name, so a flow that passes into it is not resolved and it
 * counts in the share of linked calls. A call on a package object, a value the language makes, or a global, like
 * pool.query(sql) or len(rows), is outside.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @returns {Link|null}
 */
function unlinkedCall(env, fact, fn) {
  const lang = languageOf(fn.file);
  const fitting = (env.index.named.get(`${lang.name}|${fact.call.name}`) || []).some((target) => target !== fn && fits(target, fact.args.length));
  return fitting && !outside(env, lang, receiverValue(env, lang, fn, fact)) ? { kind: 'unresolved', targets: [], byName: true } : null;
}

/**
 * The link of a method called on the value another call gives back, like ItemService::new(pool).add(body),
 * getService().create(body) or fetch_one(&db).await?.into_article(): a method of the value's type when resultOf
 * tells it, or else one found by its name, as nameLink finds it. A method of a value outside the codebase goes to no
 * function. A method of a record written in place, like AuthUser { user_id }.to_jwt(&ctx), is a method of the
 * record's type; one of any other value written in place with no call, like a tuple, is linked by name only as
 * unresolved.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @returns {Link|null}
 */
function chainedCall(env, fact, fn) {
  const lang = languageOf(fn.file);
  const inner = innerCall(fn, fact);
  const record = inner ? null : fact.call.receiver.match(RECORD_LITERAL);
  if (record) return typedCall(env, lang, record[1], fact.call.name, fact.args.length);
  if (!inner) return nameLink(env, fact, fn, true);
  const value = resultOf(env, lang, fn, inner);
  const link = value.type ? typedCall(env, lang, value.type, fact.call.name, fact.args.length) : null;
  return link || (value.told ? null : nameLink(env, fact, fn, false));
}

/**
 * The link of a call written as a path of plain names: as linkPath finds it, or, for a method no rule of the language
 * links, by its name, as nameLink finds it, when the object it is called on holds a value whose type cannot be told.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @param {string[]} segments the path as written, the called name last
 * @returns {Link|null}
 */
function pathCall(env, fact, fn, segments) {
  const link = linkPath(env, segments, fn, fn.file, fact.args.length);
  if (link || fact.call.receiver === null) return link;
  const value = pathValue(env, languageOf(fn.file), segments.slice(0, -1), fn);
  return value.told ? null : nameLink(env, fact, fn, false, Boolean(value.type));
}

/**
 * The link of a call that sends a value to its handler in process, when a recognizer that is on says it does: the
 * method that handles values of the type of the argument sent, of a class that declares one of the handler bases with
 * that type as its first type argument, like Handle of QueryHandler : IRequestHandler<Query, Envelope>. A type written
 * inside another, like Details.Query, is handled by a class written inside that one. Unresolved when the type sent
 * cannot be told or several handle it; null for a call no recognizer reads so.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @returns {Link|null}
 */
function messageLink(env, fact, fn) {
  const dispatch = env.context.recognized ? env.context.recognized.messageHandler(fact, fn) : null;
  if (!dispatch) return null;
  const lang = languageOf(fn.file);
  const arg = fact.args.find((item) => item.index === dispatch.arg);
  const binder = arg && arg.ref ? bindersFor(env, fn).get(arg.ref) : null;
  const type = arg && (arg.type || (binder ? localType(env, binder, arg.ref) : null));
  const read = type ? readType(type) : null;
  if (!read) return { kind: 'unresolved', targets: [] };
  const segments = read.name.split('.');
  const sent = segments.pop();
  const outer = segments.length && env.context.declarations.has(segments[segments.length - 1]) ? segments.pop() : null;
  const handles = (declaration) => languageOf(declaration.file) === lang && declaration.bases.some((base) => {
    const handled = readType(base);
    return handled && dispatch.bases.includes(baseName(base)) && handled.args.length > 0 && baseName(handled.args[0]) === sent;
  });
  const handlers = [...env.context.declarations.values()].flat().filter(handles);
  const targets = [...new Set(handlers.flatMap((declaration) => (env.index.methods.get(`${lang.name}|${declaration.name}|${dispatch.method}`) || [])
    .filter((target) => target.file === declaration.file && (!outer || target.name.split('.').includes(outer)))))];
  const seen = targets.length > 1 && lang.scope.kind === 'namespaces' ? visibleFiles(env, lang, outer || sent, fn.file) : null;
  const narrowed = seen ? targets.filter((target) => seen.has(target.file)) : [];
  return settle(narrowed.length ? narrowed : targets, null) || { kind: 'unresolved', targets: [] };
}

/**
 * The link of a call made in a function. A call that sends a value to its handler in process is linked as
 * messageLink finds it. A constructor call or a macro goes to no function. A path is linked as
 * pathCall finds it, and a method called on the value another call gives back, or on a value written in place, as
 * chainedCall finds it. A call neither links but that is named like a function of the codebase is unresolved, as
 * unlinkedCall tells.
 * @param {object} env
 * @param {import('../core').CallFact} fact
 * @param {object} fn
 * @returns {Link|null}
 */
function linkCall(env, fact, fn) {
  const { call } = fact;
  const segments = call.receiver === 'super()' ? ['super', call.name] : call.path;
  if (call.construct || call.macro) return null;
  const sent = messageLink(env, fact, fn);
  if (sent) return sent;
  const link = call.receiver !== null && segments.length < 2 ? chainedCall(env, fact, fn) : pathCall(env, fact, fn, segments);
  return link || unlinkedCall(env, fact, fn);
}

/**
 * The declarations of a name written in one file.
 * @param {object} env
 * @param {string} file
 * @param {string} name
 * @returns {object[]}
 */
function declaredIn(env, file, name) {
  return (env.context.declarations.get(name) || []).filter((declaration) => declaration.file === file);
}

/**
 * The declarations a type written as a path of names in a file stands for, by the language's own rules: followed
 * through imports and exports where files reach each other through what they export; through the module path a
 * name is imported from, or a module path written out, and on through a module that imports it again, where files
 * reach each other through module paths; and, where types are reached through namespaces, the type a using alias
 * names, like ValidationException in `using ValidationException = App.Exceptions.ValidationException;`; for a name
 * written with its namespace, like App.Legacy.TeamView, the type declared in that namespace, read from the root or
 * from a namespace the file is in, or else the type written inside the type the qualifier names, like Details.Query;
 * or else among the declarations the file's namespaces and usings see. A type declared in the file itself is that one. Empty
 * when the type is not one the codebase declares or cannot be told, never guessed by its name alone.
 * @param {object} env
 * @param {object} lang
 * @param {string} file
 * @param {string[]} segments
 * @param {number} [depth]
 * @returns {object[]}
 */
function declaredAt(env, lang, file, segments, depth = 0) {
  const name = segments[segments.length - 1];
  if (lang.scope.kind === 'exports') {
    let found = lang.resolveLocal(env.tables, file, segments[0]);
    for (const part of segments.slice(1)) found = found && found.namespace ? lang.resolveExport(env.tables, found.namespace, part) : null;
    return found && found.file ? declaredIn(env, found.file, found.name) : [];
  }
  const binding = (env.context.bindings.get(file) || new Map()).get(segments[0]);
  if (lang.scope.kind === 'namespaces' && binding && binding.module) {
    const full = [...binding.module.split('.'), ...segments.slice(1)];
    const space = full.slice(0, -1).join('.');
    return (env.context.declarations.get(full[full.length - 1]) || []).filter((declaration) => languageOf(declaration.file) === lang && ((env.parts.get(declaration.file).module || {}).namespaces || []).includes(space));
  }
  if (lang.scope.kind === 'namespaces' && segments.length > 1) {
    const written = segments.slice(0, -1).join('.');
    const spaces = new Set([written]);
    for (const space of (env.parts.get(file).module || {}).namespaces || []) space.split('.').forEach((_, index, parts) => spaces.add(`${parts.slice(0, index + 1).join('.')}.${written}`));
    const inSpace = (env.context.declarations.get(name) || []).filter((declaration) => languageOf(declaration.file) === lang && ((env.parts.get(declaration.file).module || {}).namespaces || []).some((space) => spaces.has(space)));
    if (inSpace.length || depth >= MAX_BASES) return inSpace;
    const outer = declaredAt(env, lang, file, segments.slice(0, -1), depth + 1);
    return outer.length === 1 ? declaredIn(env, outer[0].file, name) : [];
  }
  if (lang.scope.kind === 'namespaces') {
    const files = visibleFiles(env, lang, name, file);
    return files ? (env.context.declarations.get(name) || []).filter((declaration) => files.has(declaration.file)) : [];
  }
  const { separator } = lang.scope;
  const mods = (env.parts.get(file).module || {}).mods || [];
  const full = binding && binding.module ? [...binding.module.split(separator), ...(binding.member ? [binding.member] : []), ...segments.slice(1)]
    : mods.includes(segments[0]) || PATH_ROOTS.has(segments[0]) ? segments : null;
  if (!full) return segments.length === 1 ? declaredIn(env, file, name) : [];
  const target = full.length > 1 ? moduleFile(env, lang, file, full.slice(0, -1).join(separator)) : null;
  if (!target) return [];
  const own = declaredIn(env, target, full[full.length - 1]);
  return own.length || depth >= MAX_BASES ? own : declaredAt(env, lang, target, [full[full.length - 1]], depth + 1);
}

/**
 * The constructors of the given names a declared type runs when it is built: those it declares itself, in the file it
 * is declared in or, when the language has no other type of that name, wherever its methods are written, like a Rust
 * impl in another file; or, when it declares none, those of the first type it extends that declares any, each base
 * found as declaredAt finds it from the file of the type. A type the language writes a constructor for that sets its
 * fields from what it is given, like a Python @dataclass or a C# record with a parameter list, runs that one, not one
 * of a type it extends, and it keeps what it is given, so none are given. A base that cannot be told, like a class from
 * a package, leaves the constructors unknown, so none are given, and so does a type, or a base, whose constructor code
 * the adapter cannot read may write, like a class with a decorator; so does a type with no constructor anywhere,
 * which keeps what it is given.
 * @param {object} env
 * @param {object} lang
 * @param {object} declaration
 * @param {string[]} names the names of the constructors the call runs
 * @param {number} [depth]
 * @returns {object[]}
 */
function constructorsOf(env, lang, declaration, names, depth = 0) {
  if (declaration.constructorUnknown) return [];
  const alone = (env.context.declarations.get(declaration.name) || []).filter((item) => languageOf(item.file).name === lang.name).length === 1;
  const own = names.flatMap((name) => env.index.methods.get(`${lang.name}|${declaration.name}|${name}`) || []).filter((fn) => alone || fn.file === declaration.file);
  if (own.length || depth >= MAX_BASES || declaration.madeConstructor) return own;
  for (const base of declaration.bases) {
    const read = readType(base);
    const made = read ? declaredAt(env, lang, declaration.file, read.name.split(/::|\./)) : [];
    if (made.length !== 1 || made[0].constructorUnknown) return [];
    const inherited = constructorsOf(env, lang, made[0], names, depth + 1);
    if (inherited.length) return inherited;
  }
  return [];
}

/**
 * The constructors a constructor call written in a file runs: those of the one declared type the call makes, as
 * declaredAt finds it from the path the call is written with (the type before a Rust constructor's name, like
 * Envelope in Envelope::new(row)), as constructorsOf gives them. A call that names the function it runs, like
 * Envelope::new(row), runs that one; a call of the type by its own name runs the constructors the language runs for
 * it, like constructor or __init__, and a Rust tuple struct called so, like TeamView(row), runs none and keeps what it
 * is given. None when the call makes no declared type, or several.
 * @param {object} env
 * @param {string} file
 * @param {import('../core').CallFact['call']} call
 * @returns {object[]}
 */
function constructorsMade(env, file, call) {
  const lang = languageOf(file);
  if (!lang || !lang.scope) return [];
  const named = call.path.length > 1 && madeType(call) === call.path[call.path.length - 2];
  const made = declaredAt(env, lang, file, named ? call.path.slice(0, -1) : call.path);
  return made.length === 1 ? constructorsOf(env, lang, made[0], named ? [call.name] : BUILT) : [];
}

/**
 * The calls each function makes itself, with the function: by language and name called, and, for constructor calls,
 * by language and the type they build.
 * @param {object[]} functions
 * @param {Map<string, object>} owners the innermost function of each call, by file and place
 * @returns {{calls: Map<string, object[]>, constructions: Map<string, object[]>}}
 */
function callIndex(functions, owners) {
  const calls = new Map();
  const constructions = new Map();
  for (const fn of functions) {
    const lang = languageOf(fn.file).name;
    for (const fact of fn.calls) {
      if ((owners.get(`${fn.file}#${placeKey(fact.call)}`) || fn) !== fn) continue;
      if (fact.call.construct) addTo(constructions, `${lang}|${madeType(fact.call)}`, { fn, fact });
      else addTo(calls, `${lang}|${fact.call.name}`, { fn, fact });
    }
  }
  return { calls, constructions };
}

/**
 * The links of a codebase: every call each function makes itself, linked once, and a way to link any path, like a
 * handler a route registration names or a component a JSX tag names. A call goes to code of the codebase when it has a
 * link of any kind. A call is linked from the innermost function it is written in, when it is first asked for, since
 * the type of a variable can come from the link of the call it is set from.
 * @param {object[]} parts the consistency input of every file
 * @param {object[]} functions
 * @param {{declarations: Map<string, object[]>, bindings: Map<string, Map<string, object>>}} context
 * @returns {{at: (file: string, site: string) => Link|null, path: (segments: string[], fn: object|null,
 *   file: string) => Link|null, resolves: (fact: import('../core').CallFact, fn: object) => boolean,
 *   byName: (fact: import('../core').CallFact, fn: object) => boolean, module: (file: string, spec: string) =>
 *   string|null, constructors: (file: string, call: import('../core').CallFact['call']) => object[]}} byName tells
 *   whether a call's link was found by the method's name and number of arguments alone; module gives the file of the
 *   codebase a module written in a file names, as the file's language reads it; constructors gives the constructors
 *   that run for the one declared type a constructor call written in a file makes, as constructorsMade finds them,
 *   since such a call links to none
 */
function buildLinks(parts, functions, context) {
  const files = new Set(parts.map((part) => part.file));
  const tables = new Map(parts.filter((part) => part.module && languageOf(part.file).moduleTable).map((part) => [part.file, languageOf(part.file).moduleTable(part.file, part.module, files)]));
  const owners = innermostOwners(functions);
  const env = { files, tables, context, parts: new Map(parts.map((part) => [part.file, part])), index: indexOf(parts, functions, context.declarations), modules: new Map(), binders: new WeakMap(), valuing: new Set(), handed: new Map(), ...callIndex(functions, owners) };
  const byPlace = new Map();
  env.callLink = (fn, fact) => {
    const key = `${fn.file}#${placeKey(fact.call)}`;
    if (!byPlace.has(key)) {
      byPlace.set(key, null);
      byPlace.set(key, linkCall(env, fact, owners.get(key) || fn));
    }
    return byPlace.get(key);
  };
  for (const fn of functions) for (const fact of fn.calls) env.callLink(fn, fact);
  return {
    at: (file, site) => byPlace.get(`${file}#${site}`) || null,
    path: (segments, fn, file) => linkPath(env, segments, fn, file, null),
    resolves: (fact, fn) => Boolean(byPlace.get(`${fn.file}#${placeKey(fact.call)}`)),
    byName: (fact, fn) => Boolean((byPlace.get(`${fn.file}#${placeKey(fact.call)}`) || {}).byName),
    module: (file, spec) => moduleFile(env, languageOf(file), file, spec),
    constructors: (file, call) => constructorsMade(env, file, call),
  };
}

module.exports = { buildLinks, madeType };
