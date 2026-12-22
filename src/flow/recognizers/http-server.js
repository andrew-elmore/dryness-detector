const { languageName, languageOf } = require('../../extract');
const { readType, simpleName, saysAuth, words } = require('../identity');
const { attachmentCalls } = require('../boundaries');
const { callOp } = require('../taxonomy');
const { once, fromPackage, codebaseUses, callsOf, argumentCalls, definition } = require('./codebase');

const PACKAGES = ['express', 'fastify', 'koa', '@koa/router', 'koa-router', '@nestjs', '@hapi/hapi', 'hapi', 'next', 'flask', 'fastapi', 'starlette', 'django', 'rest_framework', 'quart', 'sanic', 'bottle', 'Microsoft.AspNetCore', 'axum', 'actix_web', 'rocket', 'warp', 'poem'];
const REQUEST_GLOBALS = ['flask', 'quart', 'bottle'];
const ATTRIBUTES = { FromBody: 'body', FromQuery: 'query', FromRoute: 'route', FromHeader: 'header', FromForm: 'form', FromServices: false, FromKeyedServices: false, Body: 'body', Query: 'query', Param: 'route', Headers: 'header', Res: false, Response: false };
const EXTRACTORS = { Json: 'body', Form: 'form', Query: 'query', Path: 'route', TypedHeader: 'header', HeaderMap: 'header', State: false, Extension: false, Data: false };
const DEFAULTS = { Query: 'query', Path: 'route', Body: 'body', Header: 'header', Cookie: 'header', Form: 'form', File: 'form', Depends: false, Security: false };
const REQUEST_FIELDS = { json: 'body', get_json: 'body', data: 'body', get_data: 'body', form: 'form', files: 'form', args: 'query', values: 'query', headers: 'header', cookies: 'header', view_args: 'route' };
const PREFIX_KEYWORDS = ['prefix', 'url_prefix'];
const ROUTE_WORDS = ['route', 'routes', 'router', 'routers'];
const RUST = 'Rust';
const JAVASCRIPT = 'JavaScript/TypeScript';
const KOA = ['koa', '@koa/router', 'koa-router'];
const KOA_REQUEST = { body: 'body', query: 'query', querystring: 'query', params: 'route', headers: 'header', header: 'header', files: 'form' };
const KOA_CONTEXT = { query: 'query', querystring: 'query', params: 'route', headers: 'header', header: 'header' };
const MINIMAL_API = /^Map(Get|Post|Put|Patch|Delete)$/;
const MOCKS = ['msw', 'openapi-msw', 'nock', 'miragejs'];
const OPENAPI_PATH = /^#\[\s*utoipa::path\s*\(\s*(get|post|put|patch|delete|head)\s*,[\s\S]*?\bpath\s*=\s*"([^"]+)"/i;

/**
 * Whether the codebase serves HTTP through a web framework: a file imports or uses Express, Fastify, Koa, NestJS,
 * Hapi, Next, Flask, FastAPI, Starlette, Django, Django REST framework, Quart, Sanic, Bottle, ASP.NET Core, axum,
 * actix-web, Rocket, warp or Poem.
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function detect(codebase) {
  return codebaseUses(codebase, PACKAGES);
}

/**
 * The request part a Rust extractor type takes, like query for Query<T> or false for State<T>; a validating extractor
 * takes the part of the extractor it wraps, like body for Valid<Json<T>>, or the one its name ends with, like body for
 * ValidatedJson<T>; undefined for a type that is no extractor.
 * @param {{name: string, args: string[]}|null} type
 * @returns {string|false|undefined}
 */
function extractorPart(type) {
  if (!type) return undefined;
  const name = simpleName(type.name);
  if (EXTRACTORS[name] !== undefined) return EXTRACTORS[name];
  if (!/^Valid/.test(name)) return undefined;
  const named = EXTRACTORS[name.replace(/^Valid(ated)?/, '')];
  if (named !== undefined) return named;
  return type.args.length ? extractorPart(readType(type.args[0])) : undefined;
}

/**
 * The request part an entry's parameter is bound from, as the framework's binding names say: an ASP.NET attribute
 * like [FromQuery] or [FromServices], a NestJS decorator like @Body() or @Param(), an axum or actix extractor type
 * like Query<T>, Path<T>, State<T> or a validating one like ValidatedJson<T>, or a FastAPI default like Query(20),
 * Header(None) or Depends(get_db), also written in the type as Annotated[User, Depends(get_user)]. false for a
 * parameter that carries no request data, like an injected service; null when the names say nothing.
 * @param {{name: string, type: string|null, attrs: string[], default: string|null}} param
 * @param {{file: string}} fn
 * @returns {string|false|null}
 */
function classifyParam(param, fn) {
  for (const call of param.attrs.flatMap(attachmentCalls)) {
    const told = ATTRIBUTES[simpleName(call.name)];
    if (told !== undefined) return told;
  }
  const extractor = languageName(fn.file) === RUST && param.type ? extractorPart(readType(param.type)) : undefined;
  if (extractor !== undefined) return extractor;
  const annotated = param.type && /^Annotated\s*\[/.test(param.type) ? [...param.type.matchAll(/([\w.]+)\s*\(/g)].map((made) => DEFAULTS[simpleName(made[1])]).find((part) => part !== undefined) : undefined;
  if (annotated !== undefined) return annotated;
  const made = param.default ? param.default.match(/^([\w.]+)\s*\(/) : null;
  const given = made ? DEFAULTS[simpleName(made[1])] : undefined;
  return given === undefined ? null : given;
}

/**
 * The request part a read of a module-level request object gives, like body for request.get_json() or query for
 * request.args in Flask, Quart or Bottle; null for any other read.
 * @param {string[]} names the read as plain names, like ['request', 'args'] or ['request', 'get_json']
 * @param {{file: string}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {string|null}
 */
function requestRead(names, fn, codebase) {
  if (names.length < 2) return null;
  const binding = (codebase.bindings.get(fn.file) || new Map()).get(names[0]);
  if (!binding || binding.member !== 'request' || !fromPackage(binding.module, REQUEST_GLOBALS)) return null;
  return REQUEST_FIELDS[names[1]] || null;
}

/**
 * The Koa context of a function: its first parameter, in a JavaScript or TypeScript file of a codebase that uses Koa;
 * null otherwise.
 * @param {{file: string, params: {name: string}[]}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {string|null}
 */
function koaContext(fn, codebase) {
  if (languageName(fn.file) !== JAVASCRIPT || !fn.params.length || !once(codebase, 'http-server:koa', () => codebaseUses(codebase, KOA))) return null;
  return fn.params[0].name;
}

/**
 * The fields of the Koa context that a middleware of the codebase sets from the request, like input in
 * `ctx.input = { ...schema.parse(ctx.request) }`, each with the name of the call that validates the request on the way,
 * or null when none does.
 * @param {import('./codebase').Codebase} codebase
 * @returns {Map<string, string|null>}
 */
function requestFields(codebase) {
  return once(codebase, 'http-server:koa-fields', () => {
    const found = new Map();
    for (const part of codebase.parts.filter((item) => languageName(item.file) === JAVASCRIPT)) {
      for (const fn of part.functions.filter((item) => item.params.length)) {
        const ctx = fn.params[0].name;
        for (const site of fn.facts.sites.filter((item) => item.kind === 'write' && item.target && item.target.startsWith(`${ctx}.`))) {
          const field = site.target.slice(ctx.length + 1);
          const inside = fn.calls.filter((fact) => fact.call.pos >= site.start && fact.call.end <= site.end);
          if (!/^\w+$/.test(field) || !inside.some((fact) => fact.args.some((arg) => arg.ref === `${ctx}.request`))) continue;
          const check = inside.find((fact) => (callOp(fact.call, languageOf(part.file).vocab, {}) || {}).op === 'VALIDATE');
          if (!found.get(field)) found.set(field, check ? check.call.name : null);
        }
      }
    }
    return found;
  });
}

/**
 * The request part a read of a field of a Koa entry's context gives, and of the field read from it: body, query,
 * files or headers under ctx.request, the query, params and headers Koa and its router put on the context itself, or
 * a part under a field a middleware of the codebase sets from the request, like body in ctx.input.body, with the name
 * of the call that validates it there, as requestFields tells; null for any other read.
 * @param {string[]} names the field read and the field read from it, like ['request', 'body']
 * @param {{name: string}} param
 * @param {{file: string, params: {name: string}[]}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {{part: string, by?: string}|null}
 */
function requestField(names, param, fn, codebase) {
  if (koaContext(fn, codebase) !== param.name) return null;
  const [field, inner] = names;
  if (field === 'request') return KOA_REQUEST[inner] ? { part: KOA_REQUEST[inner] } : null;
  if (KOA_CONTEXT[field]) return { part: KOA_CONTEXT[field] };
  const set = requestFields(codebase);
  if (!set.has(field) || !KOA_REQUEST[inner]) return null;
  return set.get(field) ? { part: KOA_REQUEST[inner], by: set.get(field) } : { part: KOA_REQUEST[inner] };
}

/**
 * Whether a value a Koa entry writes into a field of its context is its response: ctx.body or ctx.response.body.
 * Null for any other write, so other recognizers can tell.
 * @param {string} target the field written, as written
 * @param {{file: string, params: {name: string}[]}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {true|null}
 */
function respondsWrite(target, fn, codebase) {
  const ctx = koaContext(fn, codebase);
  return ctx && (target === `${ctx}.body` || target === `${ctx}.response.body`) ? true : null;
}

/**
 * A route with the ASP.NET tokens written out: [controller] as the controller's name without Controller, and
 * [action] as the action's name, both lowercased.
 * @param {string} route
 * @param {string|null} owner the class the action belongs to
 * @param {string} action
 * @returns {string}
 */
function routeText(route, owner, action) {
  return route
    .replace(/\[controller\]/gi, owner ? owner.replace(/Controller$/, '').toLowerCase() : '[controller]')
    .replace(/\[action\]/gi, action.toLowerCase());
}

/**
 * The route prefix a call gives the routes it makes or mounts, by the framework's names: a prefix keyword like
 * APIRouter(prefix="/api") or include_router(router, prefix="/api") in FastAPI, url_prefix for a Flask Blueprint or
 * register_blueprint, or a prefix option like fastify.register(orders, { prefix: '/api' }); null for any other call.
 * @param {import('../../core').CallFact} fact
 * @returns {string|null}
 */
function routePrefix(fact) {
  const named = fact.call.literals.find((item) => item.kind === 'string' && PREFIX_KEYWORDS.includes(item.keyword));
  if (named) return named.value;
  const option = fact.args.map((arg) => arg.shape && arg.shape.values.prefix).find((value) => typeof value === 'string');
  return option || null;
}

/**
 * The route a call binds the handlers it is handed to when it carries no route literal: the route of the group it is
 * made on, written as an empty path, for an ASP.NET minimal API call like groupBuilder.MapGet(GetTodos); null for any
 * other call.
 * @param {import('../../core').CallFact} fact
 * @param {string} file the file the call is written in
 * @returns {string|null}
 */
function boundRoute(fact, file) {
  if (languageName(file) !== 'C#' || !MINIMAL_API.test(fact.call.name) || fact.call.path.length < 2) return null;
  return fact.call.literals.some((item) => item.kind === 'string') ? null : '';
}

/**
 * The route a Rust handler declares in its utoipa OpenAPI attribute, like GET /api/v1/crates for
 * `#[utoipa::path(get, path = "/api/v1/crates")]`, which utoipa-axum binds it to through routes!(...); null for a
 * function with none.
 * @param {{file: string, attachments: string[]}} fn
 * @returns {{verb: string, path: string}|null}
 */
function markedRoute(fn) {
  if (languageName(fn.file) !== RUST) return null;
  const found = fn.attachments.map((text) => OPENAPI_PATH.exec(text)).find(Boolean);
  return found ? { verb: found[1].toUpperCase(), path: found[2] } : null;
}

/**
 * Whether a call that binds a handler to a route only mocks an HTTP API for tests: one made on a value imported from a
 * mocking library, MSW, openapi-msw, nock or Mirage, or on a value set from a call such a library gives, like http in
 * `export const http = createOpenApiHttp()`. Null for any other call.
 * @param {import('../../core').CallDescriptor} call the registering call
 * @param {string} file the file the call is written in
 * @param {import('./codebase').Codebase} codebase
 * @returns {true|null}
 */
function mocksRoute(call, file, codebase) {
  if (languageName(file) !== JAVASCRIPT || call.path.length < 2) return null;
  const found = definition(codebase, file, call.path[0]);
  const home = found ? found.file : file;
  const binding = found ? found.binding : (codebase.bindings.get(file) || new Map()).get(call.path[0]);
  if (!binding) return null;
  const maker = binding.from ? (codebase.bindings.get(home) || new Map()).get(binding.from) : null;
  return fromPackage(binding.module, MOCKS) || (maker && fromPackage(maker.module, MOCKS)) ? true : null;
}

/**
 * Whether a call or what it is handed says it checks who may call, by its names: a plain name argument, or a call
 * handed to it, like passport.authenticate('jwt') or from_fn(require_auth).
 * @param {import('../../core').CallFact[]} calls
 * @param {import('../../core').CallFact} fact
 * @returns {boolean}
 */
function handsAuth(calls, fact) {
  const inner = argumentCalls(calls, fact);
  return fact.args.some((arg) => arg.ref && saysAuth(arg.ref)) || inner.some((item) => saysAuth(item.call.path.join('.') || item.call.name) || item.args.some((arg) => arg.ref && saysAuth(arg.ref)));
}

/**
 * Whether a NestJS global guard checks who may call, by the name of the guard it is handed with Guard taken off, like
 * JwtAuthGuard or RolesGuard, and not ThrottlerGuard.
 * @param {import('../../core').CallFact[]} calls
 * @param {import('../../core').CallFact} fact
 * @returns {boolean}
 */
function checksCaller(calls, fact) {
  const named = (name) => saysAuth(simpleName(name).replace(/Guards?$/, ''));
  return fact.args.some((arg) => arg.ref && named(arg.ref)) || argumentCalls(calls, fact).some((item) => named(item.call.name));
}

/**
 * Whether a use() call mounts a router of routes rather than a middleware, by the name it is handed, like authRoutes or
 * authRouter.
 * @param {import('../../core').CallFact} fact
 * @returns {boolean}
 */
function mountsRoutes(fact) {
  return fact.args.some((arg) => arg.ref && words(simpleName(arg.ref)).some((word) => ROUTE_WORDS.includes(word)));
}

/**
 * Whether a file sets the ASP.NET fallback authorization policy to one that requires something of the caller, like
 * `o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build()` inside AddAuthorization,
 * or SetFallbackPolicy(...) handed such a policy.
 * @param {object} part
 * @param {import('../../core').CallFact[]} calls the calls of the file
 * @returns {boolean}
 */
function setsFallbackPolicy(part, calls) {
  const requires = (start, end) => calls.some((item) => /^Require/.test(simpleName(item.call.name)) && item.call.pos >= start && item.call.end <= end);
  const written = part.functions.some((fn) => fn.facts.sites.some((site) => site.kind === 'write' && simpleName(site.target) === 'FallbackPolicy' && requires(site.start, site.end)));
  return written || calls.some((fact) => simpleName(fact.call.name) === 'SetFallbackPolicy' && fact.args.some((arg) => arg.span && requires(arg.span[0], arg.span[1])));
}

/**
 * The steps the startup code of a web framework does for every request, so a flow that leaves them out does them out
 * of view: AUTHORIZE for an ASP.NET AuthorizeFilter, RequireAuthorization() on MapControllers(), or UseAuthorization()
 * with a fallback policy that requires something of the caller, a NestJS
 * useGlobalGuards handed a guard that checks the caller, as checksCaller tells, a FastAPI app or included router given
 * dependencies that
 * check the user, an Express or Koa use() on an app or router with no route given a middleware that checks the user
 * and no router of routes, as mountsRoutes tells, or an axum layer() that does; VALIDATE for FluentValidation's automatic validation
 * or a NestJS global ValidationPipe. Each is assumed for every source of outside input.
 * @param {import('./codebase').Codebase} codebase
 * @returns {Object<string, string[]>}
 */
function assumed(codebase) {
  const found = new Set();
  let fallback = false;
  let authorizes = false;
  for (const part of codebase.parts) {
    const calls = callsOf(part);
    fallback = fallback || setsFallbackPolicy(part, calls);
    authorizes = authorizes || calls.some((fact) => simpleName(fact.call.name) === 'UseAuthorization');
    for (const fact of calls) {
      const name = simpleName(fact.call.name);
      const inner = argumentCalls(calls, fact);
      if ((fact.call.construct && name === 'AuthorizeFilter') || (name === 'RequireAuthorization' && /\bMapControllers\b/.test(fact.call.receiver || ''))) found.add('AUTHORIZE');
      if (name === 'useGlobalGuards' && checksCaller(calls, fact)) found.add('AUTHORIZE');
      if (['AddFluentValidationAutoValidation', 'AddFluentValidation'].includes(name)) found.add('VALIDATE');
      if (name === 'useGlobalPipes' && inner.some((item) => simpleName(item.call.name) === 'ValidationPipe')) found.add('VALIDATE');
      if (name === 'use' && fact.call.path.length > 1 && !fact.call.literals.some((item) => item.kind === 'string') && !mountsRoutes(fact) && handsAuth(calls, fact)) found.add('AUTHORIZE');
      if (['layer', 'route_layer'].includes(name) && languageName(part.file) === RUST && handsAuth(calls, fact)) found.add('AUTHORIZE');
      const dependencies = ['FastAPI', 'include_router'].includes(name) ? fact.args.find((arg) => arg.keyword === 'dependencies' && arg.span) : null;
      if (dependencies && calls.some((item) => ['Depends', 'Security'].includes(simpleName(item.call.name)) && item.call.pos >= dependencies.span[0] && item.call.end <= dependencies.span[1] && item.args.some((arg) => arg.ref && saysAuth(arg.ref)))) found.add('AUTHORIZE');
    }
  }
  if (fallback && authorizes) found.add('AUTHORIZE');
  return Object.fromEntries([...found].sort().map((op) => [op, ['external']]));
}

module.exports = { name: 'http-server', detect, classifyParam, requestRead, requestField, respondsWrite, routeText, routePrefix, boundRoute, mocksRoute, markedRoute, assumed };
