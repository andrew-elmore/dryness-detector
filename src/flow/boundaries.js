const { words } = require('./identity');

const HTTP_VERBS = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', del: 'DELETE', head: 'HEAD' };
const LOCATOR = /^((\{\d+\}|:p)*\/[\w:{-]|https?:)/;
const SQL = /^\s*(select\b[\s\S]*\bfrom\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b|merge\s+into\b|with\s+\w+(\s*\([^)]*\))?\s+as\s*\()/i;
const SQL_TABLE = /\b(from|into|update|join)\s+([`"[]?\w+[`"\]]?(\s*\.\s*[`"[]?\w+[`"\]]?)?)(?![\w?.])/gi;
const NOT_TABLES = new Set(['set', 'select', 'where', 'values', 'lateral', 'only', 'table', 'unnest']);
const PLACEHOLDER = /\{[^{}]*\}|<[^<>]*>|:[A-Za-z_]\w*/g;
const ATTACHMENT_CALL = /([A-Za-z_][\w.:]*)\s*(?:\(\s*(?:([A-Za-z_]\w*)\s*[:=]\s*)?[rRbBuUfF@$]*(["'`])((?:\\.|(?!\3)[^\\])*)\3)?/g;
const CTE_NAME = /(?:\bwith\s+(?:recursive\s+)?|,\s*)(\w+)(?:\s*\([^)]*\))?\s+as\s*\(/gi;
const SQL_PAGE = /\b(limit|offset)\s+[\w$:?@{(%]|\bfetch\s+(first|next)\b|\bselect\s+(distinct\s+)?top\b/i;

/**
 * The HTTP verb a name says, from its first or last word, like GET for get, MapGet, HttpGet or GetAsync.
 * @param {string|null} name
 * @returns {string|null}
 */
function verbOf(name) {
  if (!name) return null;
  const list = words(String(name).split(/::|\./).pop());
  return HTTP_VERBS[list[0]] || HTTP_VERBS[list[list.length - 1]] || null;
}

/**
 * The text of a URL or route built from string parts, with each value put into it written as {i} when it is
 * parameter i of the function and :p otherwise, so a caller's argument can fill it in later. Null when no part is
 * text or a parameter.
 * @param {import('../core').StringPart[]|null} parts
 * @param {string[]} [params] the function's parameter names
 * @returns {string|null}
 */
function locatorText(parts, params = []) {
  if (!parts || !parts.some((part) => ('text' in part && part.text) || ('name' in part && params.includes(part.name)))) return null;
  return parts.map((part) => {
    if ('text' in part) return part.text;
    const index = 'name' in part ? params.indexOf(part.name) : -1;
    return index >= 0 ? `{${index}}` : ':p';
  }).join('');
}

/**
 * Whether a text is a URL: it starts with a path, perhaps after values put in front, or with http: or https:, and
 * has no whitespace in it, so a message like '/orders loaded' is not one.
 * @param {string|null} text
 * @returns {boolean}
 */
function isLocator(text) {
  return typeof text === 'string' && LOCATOR.test(text) && !/\s/.test(text);
}

/**
 * A URL or route in one form: {i} filled from the caller's string arguments, the query string cut off, every
 * placeholder (:p, {id}, <int:id>, :id) written as :p, values put in front of the path and trailing slashes dropped.
 * '/orders/{id}', '/orders/<int:id>' and '/orders/:id' are all '/orders/:p'.
 * @param {string} url
 * @param {(string|null)[]} [args] the caller's arguments, by parameter index
 * @returns {string}
 */
function endpointPath(url, args = []) {
  const filled = url.replace(/\{(\d+)\}/g, (match, index) => (typeof args[index] === 'string' ? args[index] : ':p'));
  return filled.split('?')[0].replace(PLACEHOLDER, ':p').replace(/(:p)+/g, ':p').replace(/^:p(?=\/)/, '').replace(/\/+$/, '') || '/';
}

/**
 * The strings a caller hands a function, by parameter index, for filling in {i} in a URL: the caller's string literal
 * argument, or else the parameter's default when that is a plain string literal.
 * @param {{default: string|null}[]} params the called function's parameters
 * @param {{index: number, kind: string, value: string}[]} literals the caller's literal arguments
 * @returns {(string|null)[]}
 */
function fillArguments(params, literals) {
  return params.map((param, index) => {
    const given = literals.find((literal) => literal.index === index);
    if (given) return given.kind === 'string' ? given.value : null;
    const written = param.default && param.default.match(/^[rRbBuU@]?(["'`])([^"'`]*)\1$/);
    return written && !written[2].includes('${') ? written[2] : null;
  });
}

/**
 * Whether a URL template puts a parameter right after text in its path, like path in `/api${path}`, so the caller's
 * value goes on with the path rather than being one value in it, like id in `/orders/${id}`.
 * @param {string} template
 * @returns {boolean}
 */
function continuesPath(template) {
  return /[^/]\{\d+\}/.test(template.split('?')[0]);
}

/**
 * The URL a call carries: the first string argument that is a URL, or that holds a parameter a caller can fill in,
 * whatever the call is named. path is the normalized URL, or null until a caller fills it in, as it is when the
 * caller's value goes on with the path, as continuesPath tells. Whether the call is one that only builds or prints
 * text, or binds a route, is for the caller to tell.
 * @param {import('../core').CallFact} fact
 * @param {string[]} params the function's parameter names
 * @returns {{template: string, path: string|null}|null}
 */
function locatorOf(fact, params) {
  for (const arg of fact.args) {
    const template = locatorText(arg.parts || null, params);
    if (isLocator(template)) return { template, path: continuesPath(template) ? null : endpointPath(template) };
    if (template && /\{\d+\}/.test(template) && !/\s/.test(template)) return { template, path: null };
  }
  return null;
}

/**
 * The statement verb and the tables of a SQL text, or null when the text is not SQL. A statement that starts with
 * WITH takes the verb of the first INSERT, UPDATE, DELETE or MERGE in it, or SELECT, and the names its WITH clause
 * defines are not tables. A name with a value put right after it, written ?, like orders_? for orders_${year}, is not a
 * table either, since the value is part of the name. paged says whether the statement returns one page of its rows,
 * through LIMIT, OFFSET, FETCH FIRST or NEXT, or SELECT TOP.
 * @param {string|null} text
 * @returns {{verb: 'select'|'insert'|'update'|'delete'|'merge', tables: string[], paged: boolean}|null}
 */
function sqlOf(text) {
  if (typeof text !== 'string' || !SQL.test(text)) return null;
  const first = text.trim().split(/\s+/)[0].toLowerCase();
  const change = text.match(/\b(insert|update|delete|merge)\b/i);
  const verb = first === 'with' ? (change ? change[1].toLowerCase() : 'select') : first;
  const defined = new Set(first === 'with' ? [...text.matchAll(CTE_NAME)].map((match) => match[1].toLowerCase()) : []);
  const tables = [];
  for (const match of text.matchAll(SQL_TABLE)) {
    const table = match[2].split('.').pop().replace(/[`"[\]\s]/g, '').toLowerCase();
    if (!NOT_TABLES.has(table) && !defined.has(table) && !tables.includes(table)) tables.push(table);
  }
  return { verb, tables, paged: SQL_PAGE.test(text) };
}

/**
 * The calls written in a decorator or attribute list, each with the first string literal it is given and whether that
 * literal is passed by name, like [{name: 'HttpGet', literal: '{id}', named: false}, {name: 'Authorize', literal: null,
 * named: false}] for [HttpGet("{id}"), Authorize].
 * @param {string} text
 * @returns {{name: string, literal: string|null, named: boolean}[]}
 */
function attachmentCalls(text) {
  return [...String(text).replace(/^\s*(@|#!?\[|\[)/, '').matchAll(ATTACHMENT_CALL)].map((match) => ({ name: match[1], literal: match[4] === undefined ? null : match[4], named: Boolean(match[2]) }));
}

/**
 * Whether a literal reads as a route: a path with a slash in it, or, beside an HTTP verb, a single path segment or
 * placeholder like '{id}', ':id' or ''.
 * @param {string|null} literal
 * @param {string|null} verb
 * @returns {boolean}
 */
function isRoute(literal, verb) {
  if (typeof literal !== 'string' || /\s/.test(literal) || /^[a-z]+:/i.test(literal)) return false;
  if (literal.includes('/')) return true;
  return Boolean(verb) && /^([\w.~-]|\{[^}]*\}|<[^>]*>|:\w+|\[\w+\])*$/.test(literal);
}

/**
 * Whether a string given to a call binds a route: a route that starts with /, a path that ends with / or holds a
 * placeholder, like 'orders/<int:pk>/', or any route when the call's name is an HTTP verb. A literal like
 * 'orders/load' given to a call with no verb in its name is not taken as a route.
 * @param {string|null} literal
 * @param {string|null} verb the HTTP verb the call's name says
 * @returns {boolean}
 */
function isBoundRoute(literal, verb) {
  if (!isRoute(literal, verb)) return false;
  return literal.startsWith('/') || Boolean(verb) || (literal.includes('/') && /\/$|\{[^}]*\}|<[^>]*>|:\w+/.test(literal));
}

/**
 * The verb and route a set of decorators or attributes gives: the first HTTP verb any of them names, and the first
 * route literal any of them carries.
 * @param {string[]} marks
 * @returns {{verb: string|null, path: string|null}}
 */
function marksRoute(marks) {
  let verb = null;
  let path = null;
  for (const call of marks.flatMap(attachmentCalls)) {
    const named = verbOf(call.name);
    if (path === null && isRoute(call.literal, named)) path = call.literal;
    verb = verb || named;
  }
  return { verb, path };
}

/**
 * The route prefix the decorators or attributes of a class give the routes of its methods: the first literal with a
 * slash, or else the first one passed by position that reads as a single path segment, like "articles" in
 * [Route("articles")]. Only asked for once a method is already bound to a route.
 * @param {string[]} marks
 * @returns {string|null}
 */
function marksPrefix(marks) {
  const calls = marks.flatMap(attachmentCalls).filter((call) => isRoute(call.literal, 'prefix'));
  const slashed = calls.find((call) => call.literal.includes('/'));
  const positional = calls.find((call) => !call.named);
  return (slashed || positional || { literal: null }).literal;
}

/**
 * A route under a prefix: a route that starts with / or ~/ stands alone, any other is put after the prefix.
 * @param {string|null} prefix
 * @param {string|null} route
 * @returns {string}
 */
function joinRoute(prefix, route) {
  if (route && /^~?\//.test(route)) return route.replace(/^~/, '');
  const parts = [prefix, route].filter((part) => part).map((part) => part.replace(/^\/+|\/+$/g, ''));
  return `/${parts.join('/')}`;
}

/**
 * The HTTP route a function serves, when a string binds it to one: a decorator or attribute on it that carries a
 * route or names a verb, or a call it is passed to along with a route literal. A route on the class it belongs to is
 * put in front, and framework tokens in it are written out by rewrite, as a recognizer tells. The path is normalized
 * by endpointPath.
 * @param {{name: string, attachments: string[], facts: {registration: object|null}}} fn
 * @param {import('../core').Declaration[]} [declarations] the declarations of the function's file
 * @param {(route: string, owner: string|null, action: string) => string} [rewrite] the route with framework tokens
 *   written out, given the class the function belongs to and the function's name
 * @returns {{verb: string|null, path: string}|null}
 */
function routeOf(fn, declarations = [], rewrite = (route) => route) {
  let { verb, path } = marksRoute(fn.attachments);
  const registration = fn.facts.registration;
  if (verb === null && path === null && registration) {
    const named = verbOf(registration.name);
    const literal = registration.literals.find((item) => item.kind === 'string' && item.index !== registration.argIndex && isBoundRoute(item.value, named));
    if (literal) {
      verb = named;
      path = literal.value;
    }
  }
  if (verb === null && path === null) return null;
  const segments = fn.name.split(' > ')[0].split(/::|\./);
  const ownerName = segments.length > 1 ? segments[segments.length - 2] : null;
  const owner = ownerName && declarations.find((declaration) => declaration.name === ownerName);
  const prefix = owner ? marksPrefix(owner.marks) : null;
  if (path === null && prefix === null) return null;
  const route = rewrite(joinRoute(prefix, path), ownerName, segments[segments.length - 1]);
  return { verb, path: endpointPath(route) };
}

/**
 * The route literal a call carries, if any.
 * @param {import('../core').CallFact} fact
 * @returns {{index: number, kind: string, value: string}|undefined}
 */
function routeLiteral(fact) {
  const verb = verbOf(fact.call.name);
  return fact.call.literals.find((item) => item.kind === 'string' && isBoundRoute(item.value, verb));
}

/**
 * The handlers bound by name to the route of a call that carries a route literal, through the verb-named calls made
 * on its result, like getX and createX in app.route('/x').get(getX).post(createX). A call in the chain with a route
 * of its own ends it.
 * @param {import('../core').CallFact} host
 * @param {(fact: import('../core').CallFact) => import('../core').CallFact|null} outer the call a call's result goes
 *   into
 * @param {(arg: import('../core').ArgumentFact) => boolean} handler whether an argument names a handler
 * @returns {{verb: string, target: string}[]}
 */
function chainedHandlers(host, outer, handler) {
  const found = [];
  for (let step = host; step.into && step.into.argIndex === -1;) {
    step = outer(step);
    if (!step || routeLiteral(step)) break;
    const verb = verbOf(step.call.name);
    if (verb) for (const arg of step.args) if (handler(arg)) found.push({ verb, target: arg.ref });
  }
  return found;
}

/**
 * The handlers a function, or the top level of a file, binds to routes by name: in a call that carries a route
 * literal, each plain name or path passed to it, to a verb-named call nested in its arguments, like
 * get(list_orders).post(create_order) inside .route("/orders", ...), or to a call made there on the result of a
 * verb-named call given nothing, like to(home) in web::get().to(home), or to a verb-named call made on its result, like
 * app.route('/x').get(getX). Names and paths that hold data, like the function's parameters, the values of a function
 * it is written inside or the fields of its class, are not handlers and are left out. Targets are names as written,
 * for call linking to resolve; at is where the registering call is.
 * @param {import('../core').CallFact[]} calls the calls of one function, or those outside any function in a file
 * @param {(ref: string) => boolean} holds whether a name or path holds data; none does at the top level
 * @param {(fact: import('../core').CallFact) => string|null} [bound] the route a call with no route literal binds its
 *   handlers to, as a recognizer tells, like the group's route for MapGet(GetTodos); null for none
 * @returns {{verb: string|null, path: string, target: string, at: {pos: number, end: number}}[]}
 */
function registrations(calls, holds, bound = () => null) {
  const byPlace = new Map(calls.map((fact) => [`${fact.call.pos}:${fact.call.end}`, fact]));
  const outer = (fact) => (fact.into ? byPlace.get(`${fact.into.pos}:${fact.into.end}`) || null : null);
  const handler = (arg) => Boolean(arg.ref) && !holds(arg.ref);
  const madeOn = (fact) => calls.find((item) => item.into && item.into.argIndex === -1 && item.into.pos === fact.call.pos && item.into.end === fact.call.end && !item.args.length) || null;
  const verbAt = (fact) => verbOf(fact.call.name) || (madeOn(fact) ? verbOf(madeOn(fact).call.name) : null);
  const found = [];
  for (const host of calls) {
    const verb = verbOf(host.call.name);
    const literal = routeLiteral(host);
    const given = literal ? null : bound(host);
    if (!literal && given === null) continue;
    const text = literal ? literal.value : given;
    const path = endpointPath(text.startsWith('/') ? text : `/${text}`);
    const at = { pos: host.call.pos, end: host.call.end };
    for (const arg of host.args) if (handler(arg) && !(literal && arg.index === literal.index)) found.push({ verb, path, target: arg.ref, at });
    for (const item of chainedHandlers(host, outer, handler)) found.push({ ...item, path, at });
    for (const inner of calls) {
      const named = verbAt(inner);
      let step = inner;
      let link = null;
      while (step && step !== host) {
        link = step.into;
        step = outer(step);
      }
      if (step !== host || inner === host || !named || link.argIndex < 0) continue;
      for (const arg of inner.args) if (handler(arg)) found.push({ verb: named, path, target: arg.ref, at });
    }
  }
  return found;
}

module.exports = { HTTP_VERBS, verbOf, locatorText, isLocator, endpointPath, fillArguments, continuesPath, locatorOf, sqlOf, attachmentCalls, isRoute, isBoundRoute, joinRoute, routeOf, routeLiteral, registrations };
