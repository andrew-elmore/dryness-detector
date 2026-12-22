const { simpleName } = require('../identity');
const { moduleIndex, definitionOf } = require('../ports');

const MAX_BASES = 4;

/**
 * What the recognizers read about a codebase, built once per run: its files by name, the names each file binds at
 * its top level and its declarations by name, as the core reads them, the module each file's names are imported from,
 * and a place for each recognizer to keep what it works out once.
 * @typedef {object} Codebase
 * @property {object[]} parts the consistency input of every file
 * @property {Map<string, object>} files the consistency input of each file, by file
 * @property {Map<string, Map<string, import('../../core').Binding>>} bindings by file and name
 * @property {Map<string, object[]>} declarations by name
 * @property {(file: string) => string|null} moduleOf the module other files import a file's top-level names from
 * @property {(file: string, spec: string) => string|null} resolveModule the file of the codebase a module written in a
 *   file names, as the file's language reads it
 * @property {Map<string, *>} memo what a recognizer worked out once, by a key it picks
 */

/**
 * The codebase as the recognizers read it, from what the core already read of it.
 * @param {{parts: object[], bindings: Map<string, Map<string, import('../../core').Binding>>,
 *   declarations: Map<string, object[]>, moduleOf: (file: string) => string|null,
 *   resolveModule: (file: string, spec: string) => string|null}} read
 * @returns {Codebase}
 */
function codebaseOf(read) {
  return { ...read, files: new Map(read.parts.map((part) => [part.file, part])), memo: new Map() };
}

/**
 * Something a recognizer works out once per codebase, kept for the rest of the run.
 * @param {Codebase} codebase
 * @param {string} key
 * @param {() => *} work
 * @returns {*}
 */
function once(codebase, key, work) {
  if (!codebase.memo.has(key)) codebase.memo.set(key, work());
  return codebase.memo.get(key);
}

/**
 * Whether a module is one of some packages or inside one of them, like Microsoft.AspNetCore.Mvc for
 * Microsoft.AspNetCore, @nestjs/common for @nestjs or firebase/database for firebase.
 * @param {string|null|undefined} module
 * @param {string[]} packages
 * @returns {boolean}
 */
function fromPackage(module, packages) {
  return Boolean(module) && packages.some((name) => module === name || [`${name}/`, `${name}.`, `${name}::`].some((prefix) => module.startsWith(prefix)));
}

/**
 * The modules a file brings in: those its imports name, and the namespaces its using directives bring in.
 * @param {object} part
 * @returns {string[]}
 */
function modulesOf(part) {
  return [...part.bindings.map((binding) => binding.module).filter(Boolean), ...((part.module && part.module.usings) || [])];
}

/**
 * Whether a file brings in a module of some packages, or calls one by its path, like diesel::insert_into(...) in a
 * Rust file whose glob import binds no name.
 * @param {object|undefined} part
 * @param {string[]} packages
 * @returns {boolean}
 */
function fileUses(part, packages) {
  if (!part) return false;
  return modulesOf(part).some((module) => fromPackage(module, packages)) || callsOf(part).some((fact) => fact.call.path.length > 1 && packages.includes(fact.call.path[0]));
}

/**
 * Whether any file of the codebase brings in a module of some packages.
 * @param {Codebase} codebase
 * @param {string[]} packages
 * @returns {boolean}
 */
function codebaseUses(codebase, packages) {
  return codebase.parts.some((part) => fileUses(part, packages));
}

/**
 * Where a name a file uses at its top level is defined, as the core follows imports for ports: the file and its
 * binding there, as definitionOf finds it with the codebase's module index, built once.
 * @param {Codebase} codebase
 * @param {string} file
 * @param {string} name
 * @returns {{file: string, binding: import('../../core').Binding}|null}
 */
function definition(codebase, file, name) {
  return definitionOf(file, name, null, codebase, once(codebase, 'modules', () => moduleIndex(codebase)));
}

/**
 * Every call of a file, those at its top level and those of its functions, once each.
 * @param {object} part
 * @returns {import('../../core').CallFact[]}
 */
function callsOf(part) {
  const seen = new Map();
  for (const fact of [...part.calls, ...part.functions.flatMap((fn) => fn.calls)]) seen.set(`${fact.call.pos}:${fact.call.end}`, fact);
  return [...seen.values()];
}

/**
 * The calls handed to a call as its arguments, like Depends(get_user) in FastAPI(dependencies=[Depends(get_user)]).
 * @param {import('../../core').CallFact[]} calls the calls of the same function or file
 * @param {import('../../core').CallFact} fact
 * @returns {import('../../core').CallFact[]}
 */
function argumentCalls(calls, fact) {
  return calls.filter((item) => item.into && item.into.argIndex >= 0 && item.into.pos === fact.call.pos && item.into.end === fact.call.end);
}

/**
 * Whether a declared type, or a type it extends, passes a test, looking through at most four levels of bases.
 * @param {Codebase} codebase
 * @param {string} name
 * @param {(declaration: object) => boolean} test
 * @param {number} [depth]
 * @returns {boolean}
 */
function declaredAs(codebase, name, test, depth = 0) {
  if (depth > MAX_BASES) return false;
  return (codebase.declarations.get(name) || []).some((declaration) => test(declaration) || declaration.bases.some((base) => declaredAs(codebase, simpleName(base.replace(/<.*$/, '')), test, depth + 1)));
}

/**
 * Whether a declared type, or a type it extends, names one of some bases, like a model that extends models.Model or
 * a context that extends DbContext.
 * @param {Codebase} codebase
 * @param {string} name
 * @param {string[]} bases plain names of the bases
 * @returns {boolean}
 */
function extendsAny(codebase, name, bases) {
  return declaredAs(codebase, name, (declaration) => declaration.bases.some((base) => bases.includes(simpleName(base.replace(/<.*$/, '').replace(/\(.*$/, '')))));
}

/**
 * The declarations of the class a function belongs to.
 * @param {Codebase} codebase
 * @param {{name: string}} fn
 * @returns {object[]}
 */
function ownerOf(codebase, fn) {
  const segments = fn.name.split(' > ')[0].split(/::|\./);
  return segments.length > 1 ? codebase.declarations.get(segments[segments.length - 2]) || [] : [];
}

module.exports = { codebaseOf, once, fromPackage, fileUses, codebaseUses, definition, callsOf, argumentCalls, extendsAny, ownerOf };
