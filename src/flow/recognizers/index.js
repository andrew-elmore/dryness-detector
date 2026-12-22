const { codebaseOf } = require('./codebase');
const reactRedux = require('./react-redux');
const httpServer = require('./http-server');
const dataAccess = require('./data-access');
const schemas = require('./schemas');
const messaging = require('./messaging');

const RECOGNIZERS = [reactRedux, httpServer, dataAccess, schemas, messaging];
const NAMES = RECOGNIZERS.map((recognizer) => recognizer.name);

/**
 * What the recognizers that are on tell the core, each question answered by the first recognizer that has an answer.
 * A recognizer only adds confidence or names things; it never adds a rule. With none on, every answer is the plain one.
 * @typedef {object} Recognized
 * @property {string[]} names the recognizers that are on
 * @property {(origin: {name: string, fact: object, fn: object}, site: {fact: object, fn: object}|null) =>
 *   string|null} holderName the name of the holder data is kept in, for a holder obtained from a call like useState
 * @property {(param: object, fn: object) => string|false|null} requestPart the request part an entry's parameter is
 *   bound from, false for one that carries no request data
 * @property {(names: string[], fn: object) => string|null} requestRead the request part a read of a module-level
 *   request object gives
 * @property {(names: string[], param: object, fn: object) => {part: string, by?: string}|null} requestField the
 *   request part a read of a field of an entry's parameter, and of the field read from it, gives, like body for
 *   ctx.request.body, with the name of the validation done to it before the entry runs, if any
 * @property {(target: string, fn: object) => boolean} respondsWrite whether a value an entry writes into a field is
 *   its response, like ctx.body = view in Koa
 * @property {(chain: object[], root: object, fn: object) => object|null} classifyCall what a chain of calls on a port
 *   is, as a data-access library says
 * @property {(param: object, fn: object, declaration: object) => boolean} declaredValidation whether the framework
 *   validates the record an entry's parameter is bound to before the entry runs
 * @property {(declaration: object) => string[]} hiddenFields the fields of a record never sent when it is serialized
 * @property {(fn: object) => boolean} mapsResponse whether an entry declares the shape of its response
 * @property {(route: string, owner: string|null, action: string) => string} routeText a route with framework tokens
 *   written out
 * @property {(fact: object) => string|null} routePrefix the route prefix a call gives the routes it makes or mounts,
 *   by a framework's keyword or option names
 * @property {(fact: object, fn: object) => {arg: number, method: string, bases: string[]}|null} messageHandler for a
 *   call that sends a value to its handler in process, which argument is sent, and the method and base types of the
 *   class that handles a value of its type
 * @property {(fact: object, file: string) => string|null} boundRoute the route a call binds the handlers it is handed
 *   to when it carries no route literal, like the group's own route for MapGet(GetTodos) in an ASP.NET minimal API
 * @property {(call: object, file: string) => boolean} mocksRoute whether a call that binds a handler to a route only
 *   mocks an HTTP API for tests, like http.get(path, handler) from MSW, so the handler serves no route
 * @property {(fn: object) => {verb: string, path: string}|null} markedRoute the route a function's attribute declares
 *   in a form the core does not read, like #[utoipa::path(get, path = "/api/v1/crates")]
 * @property {(fn: object) => string|null} label what a function is, for the wording of explanations
 * @property {{name: string, file: string, line: number, fields: string[], role: string}[]} records data records the
 *   recognizers find besides the declared ones, each with its role
 * @property {Object<string, Object<string, string[]>>} ideas more names for an idea of field-vocabulary, by record role
 *   and idea
 * @property {Object<string, string[]>} assumed steps the startup code does for every request, by operation, with the
 *   source kinds they cover
 */

/**
 * The recognizers that are on for a codebase: those the configuration names, or, when it names none, each one whose
 * signals the codebase shows; an empty list turns them all off.
 * @param {{parts: object[], bindings: Map<string, Map<string, object>>, declarations: Map<string, object[]>,
 *   moduleOf: (file: string) => string|null, resolveModule: (file: string, spec: string) => string|null}} read what the
 *   core read of the codebase: the consistency input of every file, the names each file binds at its top level, the
 *   declarations by name, the module of each file and the file a module written in a file names
 * @param {string[]|undefined} configured the recognizer names the configuration gives
 * @returns {Recognized}
 */
function recognize(read, configured) {
  const codebase = codebaseOf(read);
  const on = configured ? RECOGNIZERS.filter((recognizer) => configured.includes(recognizer.name)) : RECOGNIZERS.filter((recognizer) => recognizer.detect(codebase));
  const first = (hook, fallback) => (...args) => {
    for (const recognizer of on) {
      if (!recognizer[hook]) continue;
      const answer = recognizer[hook](...args, codebase);
      if (answer !== null && answer !== undefined) return answer;
    }
    return fallback;
  };
  const merged = (key) => {
    const out = {};
    for (const recognizer of on.filter((item) => item[key])) {
      const value = typeof recognizer[key] === 'function' ? recognizer[key](codebase) : recognizer[key];
      for (const [name, entry] of Object.entries(value)) {
        out[name] = Array.isArray(entry) ? [...new Set([...(out[name] || []), ...entry])] : { ...(out[name] || {}), ...entry };
      }
    }
    return out;
  };
  return {
    names: on.map((recognizer) => recognizer.name),
    holderName: first('holderName', null),
    requestPart: first('classifyParam', null),
    requestRead: first('requestRead', null),
    requestField: first('requestField', null),
    respondsWrite: first('respondsWrite', false),
    classifyCall: first('classifyCall', null),
    declaredValidation: first('declaredValidation', false),
    hiddenFields: first('hiddenFields', []),
    mapsResponse: first('mapsResponse', false),
    routeText: (route, owner, action) => on.reduce((text, recognizer) => (recognizer.routeText ? recognizer.routeText(text, owner, action, codebase) : text), route),
    routePrefix: first('routePrefix', null),
    boundRoute: first('boundRoute', null),
    mocksRoute: first('mocksRoute', false),
    markedRoute: first('markedRoute', null),
    label: first('label', null),
    messageHandler: first('messageHandler', null),
    records: on.flatMap((recognizer) => (recognizer.records ? recognizer.records(codebase) : [])),
    ideas: merged('ideas'),
    assumed: merged('assumed'),
  };
}

module.exports = { recognize, NAMES };
