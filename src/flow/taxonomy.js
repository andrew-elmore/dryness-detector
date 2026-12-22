const { words } = require('./identity');

const OPS = [
  'VALIDATE', 'NULL_GUARD', 'TYPE_CHECK', 'AUTHORIZE', 'PARSE', 'SERIALIZE', 'MAP', 'FILTER', 'SORT', 'PAGINATE', 'AGGREGATE', 'MERGE', 'LOG',
  'TRANSACTION', 'HANDLE', 'PROPAGATE', 'CONVERT', 'SWALLOW', 'CRASH',
];
const ERROR_OPS = new Set(['HANDLE', 'PROPAGATE', 'CONVERT', 'SWALLOW', 'CRASH']);
const PORT_KINDS = {
  store: ['store.read', 'store.write'],
  http: ['net.in', 'net.out'],
  net: ['net.in', 'net.out'],
  file: ['file.read', 'file.write'],
  cache: ['cache.read', 'cache.write'],
  queue: ['queue.read', 'queue'],
  process: ['process.read', 'process.write'],
  custom: ['custom.read', 'custom.write'],
  unknown: ['port.read', 'port.write'],
};
const READS = [
  ['config', ['process.env', 'os.environ', 'os.getenv', 'Environment.GetEnvironmentVariable', 'std::env::var', 'env::var', 'std::env::var_os', 'env::var_os']],
  ['external.cli', ['process.argv', 'sys.argv', 'std::env::args', 'env::args', 'Environment.GetCommandLineArgs']],
];
const PART_FIELDS = { body: 'body', json: 'body', form: 'form', query: 'query', args: 'query', params: 'route', headers: 'header' };
const LOG_ROOTS = new Set(['console', 'log', 'logger', 'logging', 'tracing']);
const LOG_METHODS = new Set(['log', 'info', 'warn', 'warning', 'error', 'debug', 'trace', 'exception', 'critical', 'fatal']);
const ERROR_RESULTS = new Set(['Err']);
const VALIDATE_WORDS = new Set(['validate', 'check', 'ensure', 'assert', 'verify']);
const GUARD_WORDS = new Set(['validate', 'check', 'ensure', 'assert', 'verify', 'guard', 'against', 'throw', 'require', 'expect']);
const NULL_WORDS = new Set(['null', 'none', 'nil']);
const VALIDATE_NAMES = new Set(['safeParse', 'is_valid', 'IsValid', 'ValidateAsync', 'validate']);
const AUTHORIZE_NAMES = new Set(['hasPermission', 'has_permission', 'HasPermission', 'authorize', 'Authorize', 'AuthorizeAsync']);
const SITE_OPS = { spread: 'MERGE', slice: 'PAGINATE', propagate: 'PROPAGATE', swallow: 'SWALLOW' };

/**
 * One operation done to a value. certain ops come from the syntax, the standard library or a well-known API; heuristic
 * ones only from a name.
 * @typedef {{op: string, confidence: 'certain'|'heuristic', pos: number, by?: string, conditionalOnParam?: number}} Op
 */

/**
 * The names a call goes by in the operation tables: its dotted path, its scoped path and its name.
 * @param {import('../core').CallDescriptor} call
 * @returns {string[]}
 */
function callKeys(call) {
  return [call.path.join('.'), call.path.join('::'), call.name];
}

/**
 * Whether a call writes to a log: a method like info, warn or error, or a C# method like LogInformation, called on a
 * root named like a logger, such as console, logger, logging or _logger, or a log macro like info! or tracing::warn!.
 * @param {import('../core').CallDescriptor} call
 * @returns {boolean}
 */
function isLog(call) {
  const method = call.path[call.path.length - 1];
  const named = LOG_METHODS.has(method) || /^Log[A-Z]\w*$|^Log$/.test(method);
  if (call.macro) return LOG_METHODS.has(method) && (call.path.length === 1 || LOG_ROOTS.has(call.path[0]) || call.path[0] === 'log');
  return named && call.path.length > 1 && words(call.path[0]).some((word) => LOG_ROOTS.has(word));
}

/**
 * The operation a name alone says a call does, as a heuristic: NULL_GUARD for a name about null, none or nil in a path
 * that says it guards, checks or throws, like Guard.Against.Null or assert_not_none; VALIDATE for names that start with validate, check,
 * ensure, assert or verify, like validateOrder or ensure_valid, for safeParse, is_valid or ValidateAsync, or for parse
 * on a receiver named like a schema; AUTHORIZE for authorize, hasPermission and names that start with can, like
 * canEdit.
 * @param {import('../core').CallDescriptor} call
 * @returns {string|null}
 */
function namedOp(call) {
  const method = call.path[call.path.length - 1];
  const list = words(method);
  const said = call.path.flatMap(words);
  if (list.some((word) => NULL_WORDS.has(word)) && said.some((word) => GUARD_WORDS.has(word))) return 'NULL_GUARD';
  if (VALIDATE_NAMES.has(method) || VALIDATE_WORDS.has(list[0])) return 'VALIDATE';
  if (method === 'parse' && call.receiver && words(call.receiver).includes('schema')) return 'VALIDATE';
  if (AUTHORIZE_NAMES.has(method) || (list[0] === 'can' && list.length > 1)) return 'AUTHORIZE';
  return null;
}

/**
 * The names a call goes by for configured globs: its name and every dotted or scoped tail of its path, like Add,
 * Orders.Add and _db.Orders.Add for _db.Orders.Add(order).
 * @param {import('../core').CallDescriptor} call
 * @returns {string[]}
 */
function tailNames(call) {
  const names = [call.name];
  for (let start = call.path.length - 1; start >= 0; start -= 1) names.push(call.path.slice(start).join('.'), call.path.slice(start).join('::'));
  return names;
}

/**
 * Whether one of some names matches one of the configured globs, where * stands for any run of characters, like
 * MyDb.Fetch* or Guard.Against*.
 * @param {string[]} patterns
 * @param {string[]} names
 * @returns {boolean}
 */
function globMatch(patterns, names) {
  return patterns.some((pattern) => {
    const test = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return names.some((name) => test.test(name));
  });
}

/**
 * The operation the configuration says a call does: the first operation whose receiver.name globs match the call's
 * name or a tail of its path.
 * @param {import('../core').CallDescriptor} call
 * @param {Object<string, string[]>} ops configured globs by operation
 * @returns {string|null}
 */
function configuredOp(call, ops) {
  const names = tailNames(call);
  const found = Object.entries(ops).find(([, patterns]) => globMatch(patterns, names));
  return found ? found[0] : null;
}

/**
 * The operation a call does to the data it is given or called on: one the configuration names for it, a
 * standard-library or well-known API name from the language's table, or writing to a log, as certain; else what its
 * name says, as a heuristic; else null.
 * @param {import('../core').CallDescriptor} call
 * @param {import('../core').TypeVocabulary} vocab
 * @param {Object<string, string[]>} [ops] configured globs by operation
 * @returns {Op|null}
 */
function callOp(call, vocab, ops = {}) {
  const configured = configuredOp(call, ops);
  if (configured) return { op: configured, confidence: 'certain', pos: call.pos };
  const known = callKeys(call).map((key) => vocab.opNames.get(key)).find(Boolean);
  if (known) return { op: known, confidence: 'certain', pos: call.pos };
  if (isLog(call)) return { op: 'LOG', confidence: 'certain', pos: call.pos };
  const named = namedOp(call);
  return named ? { op: named, confidence: 'heuristic', pos: call.pos } : null;
}

/**
 * Whether an operation is a way of treating an error.
 * @param {string} op
 * @returns {boolean}
 */
function isErrorOp(op) {
  return ERROR_OPS.has(op);
}

/**
 * Whether a call builds an error result from what it is given, like Err(e) in Rust.
 * @param {import('../core').CallDescriptor} call
 * @returns {boolean}
 */
function buildsError(call) {
  return ERROR_RESULTS.has(call.name);
}

/**
 * The operation a guard does to the values its condition reads, when the guarded branch leaves by throwing or
 * returning: NULL_GUARD for a test for null, TYPE_CHECK for a type test, VALIDATE for any other test. A guard whose
 * branch goes on is no operation.
 * @param {{pos: number, kind: string, exits: string|null}} guard
 * @returns {Op|null}
 */
function guardOp(guard) {
  if (guard.exits !== 'throw' && guard.exits !== 'return') return null;
  const op = { null: 'NULL_GUARD', type: 'TYPE_CHECK' }[guard.kind] || 'VALIDATE';
  return { op, confidence: 'certain', pos: guard.pos };
}

/**
 * The operations a site does to the value written there: MERGE for a spread, PAGINATE for a slice, PROPAGATE for an
 * error handed on with ?, SWALLOW for a result dropped on purpose, and FILTER
 * and MAP for a comprehension with an if clause or one that yields more than its loop variable. Each is placed where
 * the site's operation is written, which for a slice is after the value.
 * @param {import('../core').FlowSite} site
 * @returns {Op[]}
 */
function siteOps(site) {
  const at = (op) => ({ op, confidence: 'certain', pos: site.at === undefined ? site.start : site.at });
  if (SITE_OPS[site.kind]) return [at(SITE_OPS[site.kind])];
  if (site.kind !== 'comprehension') return [];
  return [...(site.filter ? [at('FILTER')] : []), ...(site.map ? [at('MAP')] : [])];
}

/**
 * The error policy a try around a call shows: SWALLOW for an empty handler, PROPAGATE for one that throws, HANDLE for
 * one that returns or does anything else; null for a try with no handler.
 * @param {{start: number, catchKind: string}} handled
 * @returns {Op|null}
 */
function tryOp(handled) {
  const op = { empty: 'SWALLOW', rethrow: 'PROPAGATE', return: 'HANDLE', other: 'HANDLE', mixed: 'HANDLE' }[handled.catchKind];
  return op ? { op, confidence: 'certain', pos: handled.start } : null;
}

/**
 * The source or sink kind a port call is: store.read, or store.write.<verb> for a store write whose verb class is
 * known and store.write otherwise, net.in or net.out for HTTP and sockets, file.read or file.write, cache.read or
 * cache.write, queue.read or queue, and so on by port class; null for a call whose direction is not known.
 * @param {{class: string, direction: string|null, verb: string|null}} call
 * @returns {string|null}
 */
function portKind(call) {
  const [read, write] = PORT_KINDS[call.class] || PORT_KINDS.unknown;
  if (call.direction === 'read') return read;
  if (call.direction !== 'write') return null;
  return call.class === 'store' && call.verb ? `${write}.${call.verb}` : write;
}

/**
 * The source a read of the process environment or the command line is, from the path it reads, like process.env.PORT,
 * os.environ, os.getenv("X"), std::env::var("X") or sys.argv: config or external.cli; null for any other path.
 * @param {string[]} path
 * @returns {string|null}
 */
function readKind(path) {
  const texts = [path.join('.'), path.join('::')];
  const found = READS.find(([, prefixes]) => prefixes.some((prefix) => texts.some((text) => text === prefix || text.startsWith(`${prefix}.`) || text.startsWith(`${prefix}::`))));
  return found ? found[0] : null;
}

/**
 * The part of a request a field or method of a request object holds: body for body and json, form, query for query
 * and args, route for params, header for headers; null for any other name.
 * @param {string|null|undefined} name
 * @returns {string|null}
 */
function requestPart(name) {
  return (name && Object.prototype.hasOwnProperty.call(PART_FIELDS, name) && PART_FIELDS[name]) || null;
}

module.exports = { OPS, callOp, tailNames, globMatch, isErrorOp, buildsError, guardOp, siteOps, tryOp, portKind, readKind, requestPart };
