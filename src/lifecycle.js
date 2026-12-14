const path = require('path');
const ts = require('typescript');
const javascript = require('./languages/javascript');

const HTTP_VERBS = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', del: 'DELETE', head: 'HEAD' };
const REQUESTERS = /^(fetch|axios|ajax)$|request$/i;
const READ_NAMES = /^(get|list|load|fetch|search|find|query|read|count|check|lookup|retrieve|export|download)(?![a-z])/;
const STATUS_KEY = /(loading|loaded|fetching|fetched|pending|status|error|saving|saved|creating|updating|deleting|removing|mutating|submitting)/i;
const MODULE_SUFFIXES = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'];
const ALIASES = [['@/', 'src/'], ['~/', 'src/']];
const MAX_DEPTH = 8;
const STATE_FACTORY = /^(make|create|empty|blank|initial|default)\w*(state|entry|slot|item)$/i;
const RECORD_NAMES = /(^get$|^get(ById|Detail|ForEdit|ForView|One)$|ById$|Detail$|ForEdit$)/i;

/**
 * The file a module specifier points at, or null for a package.
 * @param {string} fromFile
 * @param {string} spec
 * @param {Set<string>} files
 * @returns {string|null}
 */
function resolveModule(fromFile, spec, files) {
  const alias = ALIASES.find(([prefix]) => spec.startsWith(prefix));
  let base;
  if (spec.startsWith('.')) base = path.posix.join(path.posix.dirname(fromFile), spec);
  else if (alias) base = alias[1] + spec.slice(alias[0].length);
  else return null;
  const found = MODULE_SUFFIXES.map((suffix) => base + suffix).find((candidate) => files.has(candidate));
  return found || null;
}

/**
 * The text of a URL argument, with each part that isn't literal written as {index of the function parameter it is}
 * or :p, or null when the argument isn't built from a literal.
 * @param {ts.Node} node
 * @param {string[]} params
 * @returns {string|null}
 */
function urlText(node, params) {
  const part = (expression) => {
    const index = ts.isIdentifier(expression) ? params.indexOf(expression.text) : -1;
    return index >= 0 ? `{${index}}` : ':p';
  };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => part(span.expression) + span.literal.text).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = urlText(node.left, params);
    const right = urlText(node.right, params);
    if (left === null && right === null) return null;
    return (left === null ? part(node.left) : left) + (right === null ? part(node.right) : right);
  }
  return null;
}

/**
 * The HTTP method and URL of a call that sends a request, like apiClient.get('/collections') or
 * request('/services/app/x', { method: 'POST' }), or null for any other call.
 * @param {ts.CallExpression} call
 * @param {string[]} params
 * @returns {{method: string, url: string}|null}
 */
function requestOf(call, params) {
  const callee = call.expression;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
  if (!name || call.arguments.length === 0) return null;
  const verb = ts.isPropertyAccessExpression(callee) ? HTTP_VERBS[name] : null;
  if (!verb && !REQUESTERS.test(name)) return null;
  const url = urlText(call.arguments[0], params);
  if (url === null || !/^((\{\d+\}|:p)*\/[\w:{-]|https?:)/.test(url)) return null;
  const options = call.arguments.slice(1).find((argument) => ts.isObjectLiteralExpression(argument));
  const methodProperty = options && options.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText() === 'method');
  const method = verb || (methodProperty && ts.isStringLiteralLike(methodProperty.initializer) ? methodProperty.initializer.text.toUpperCase() : 'GET');
  return { method, url };
}

/**
 * A URL with its query string cut off and every part that isn't literal written as :p.
 * @param {string} url
 * @param {(string|null)[]} [args]
 * @returns {string}
 */
function endpointPath(url, args = []) {
  const filled = url.replace(/\{(\d+)\}/g, (match, index) => (typeof args[index] === 'string' ? args[index] : ':p'));
  return filled.split('?')[0].replace(/(:p)+/g, ':p').replace(/^:p(?=\/)/, '').replace(/\/+$/, '') || '/';
}

/**
 * The names of a function's parameters, with null for destructured ones, and the literal defaults.
 * @param {ts.Node} fn
 * @returns {{names: (string|null)[], defaults: (string|null)[]}}
 */
function parametersOf(fn) {
  const params = fn && fn.parameters ? [...fn.parameters] : [];
  return {
    names: params.map((param) => (ts.isIdentifier(param.name) ? param.name.text : null)),
    defaults: params.map((param) => (param.initializer && ts.isStringLiteralLike(param.initializer) ? param.initializer.text : null)),
  };
}

/**
 * The function a declaration holds, looking through wrappers like memo(...) and forwardRef(...).
 * @param {ts.Node} node
 * @returns {ts.Node|null}
 */
function functionOf(node) {
  if (!node) return null;
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) return node;
  if (ts.isCallExpression(node)) return node.arguments.map(functionOf).find(Boolean) || null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return functionOf(node.expression);
  return null;
}

/**
 * Reads one file's top-level declarations, imports and exports.
 * @param {string} file
 * @param {string} text
 * @param {Set<string>} files
 * @returns {object}
 */
function readModule(file, text, files) {
  const sf = javascript.parse(file, text);
  const module = { file, sf, decls: new Map(), imports: new Map(), exports: new Map(), stars: [] };
  const exported = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
  const isDefault = (node) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default) !== 0;
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const from = resolveModule(file, statement.moduleSpecifier.text, files);
      if (!from) continue;
      const clause = statement.importClause;
      if (clause.name) module.imports.set(clause.name.text, { from, name: 'default' });
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) module.imports.set(bindings.name.text, { from, name: '*' });
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) module.imports.set(element.name.text, { from, name: (element.propertyName || element.name).text });
    } else if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier ? resolveModule(file, statement.moduleSpecifier.text, files) : null;
      if (statement.moduleSpecifier && !from) continue;
      const clause = statement.exportClause;
      if (!clause) module.stars.push(from);
      else if (ts.isNamespaceExport(clause)) module.exports.set(clause.name.text, { namespace: from });
      else for (const element of clause.elements) {
        const local = (element.propertyName || element.name).text;
        module.exports.set(element.name.text, from ? { from, name: local } : { local });
      }
    } else if (ts.isExportAssignment(statement)) {
      if (ts.isIdentifier(statement.expression)) module.exports.set('default', { local: statement.expression.text });
      else {
        module.decls.set('default', { node: statement.expression, fn: functionOf(statement.expression) });
        module.exports.set('default', { local: 'default' });
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))) {
      const name = statement.name ? statement.name.text : 'default';
      module.decls.set(name, { node: statement, fn: ts.isFunctionDeclaration(statement) ? statement : null });
      if (exported(statement)) module.exports.set(isDefault(statement) ? 'default' : name, { local: name });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const name = declaration.name.text;
        module.decls.set(name, { node: declaration, fn: functionOf(declaration.initializer) });
        if (exported(statement)) module.exports.set(name, { local: name });
      }
    }
  }
  return module;
}

/**
 * Follows imports and re-exports to the declaration a name in a file stands for.
 * @param {Map<string, object>} modules
 * @param {string} file
 * @param {string} name
 * @param {Set<string>} [seen]
 * @returns {{file: string, name: string}|{namespace: string}|null}
 */
function resolveExport(modules, file, name, seen = new Set()) {
  const module = modules.get(file);
  const key = `${file}#${name}`;
  if (!module || seen.has(key)) return null;
  seen.add(key);
  const entry = module.exports.get(name);
  if (entry && entry.namespace) return { namespace: entry.namespace };
  if (entry && entry.from) return resolveExport(modules, entry.from, entry.name, seen);
  if (entry) return resolveLocal(modules, file, entry.local, seen);
  for (const star of module.stars) {
    const found = resolveExport(modules, star, name, seen);
    if (found) return found;
  }
  return null;
}

/**
 * The declaration a name used at the top level of a file stands for.
 * @param {Map<string, object>} modules
 * @param {string} file
 * @param {string} name
 * @param {Set<string>} [seen]
 * @returns {{file: string, name: string}|{namespace: string}|null}
 */
function resolveLocal(modules, file, name, seen = new Set()) {
  const module = modules.get(file);
  if (module.decls.has(name)) return { file, name };
  const imported = module.imports.get(name);
  if (!imported) return null;
  if (imported.name === '*') return { namespace: imported.from };
  return resolveExport(modules, imported.from, imported.name, seen);
}

/**
 * Builds a unit for every top-level declaration, and for every function in a top-level object literal, like the
 * members of export const api = { list() {...} }.
 * @param {Map<string, object>} modules
 * @returns {Map<string, object>}
 */
function buildUnits(modules) {
  const units = new Map();
  for (const module of modules.values()) {
    for (const [name, decl] of module.decls) {
      const line = (node) => module.sf.getLineAndCharacterOfPosition(node.getStart(module.sf)).line + 1;
      units.set(`${module.file}#${name}`, { id: `${module.file}#${name}`, file: module.file, line: line(decl.node), name, node: decl.node, fn: decl.fn, edges: [], requests: [], jsx: false, storeReads: new Set() });
      const init = decl.node.initializer;
      if (!init || !ts.isObjectLiteralExpression(init)) continue;
      for (const property of init.properties) {
        const fn = ts.isMethodDeclaration(property) ? property : ts.isPropertyAssignment(property) ? functionOf(property.initializer) : null;
        if (!fn || !property.name) continue;
        const id = `${module.file}#${name}.${property.name.getText()}`;
        units.set(id, { id, file: module.file, line: line(property), name: `${name}.${property.name.getText()}`, node: property, fn, edges: [], requests: [], jsx: false, storeReads: new Set(), member: true });
      }
    }
  }
  return units;
}

/**
 * The parameter of a selector function like (state) => state.collections.items, and the slice names it reads.
 * @param {ts.Node} fn
 * @returns {string[]}
 */
function slicesRead(fn) {
  if (!fn || !fn.parameters || fn.parameters.length === 0 || !ts.isIdentifier(fn.parameters[0].name)) return [];
  const state = fn.parameters[0].name.text;
  const found = [];
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === state) found.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

/**
 * Fills in each unit's requests, the units it uses, whether it renders JSX, and the store slices it reads.
 * @param {Map<string, object>} modules
 * @param {Map<string, object>} units
 */
function linkUnits(modules, units) {
  for (const unit of units.values()) {
    if (!unit.member && unit.node.initializer && ts.isObjectLiteralExpression(unit.node.initializer)) continue;
    const { names } = parametersOf(unit.fn);
    const target = (node) => {
      if (ts.isIdentifier(node)) {
        const found = resolveLocal(modules, unit.file, node.text);
        return found && found.file ? `${found.file}#${found.name}` : null;
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const found = resolveLocal(modules, unit.file, node.expression.text);
        if (found && found.namespace) {
          const inner = resolveExport(modules, found.namespace, node.name.text);
          return inner && inner.file ? `${inner.file}#${inner.name}` : null;
        }
        if (found && found.file && units.has(`${found.file}#${found.name}.${node.name.text}`)) return `${found.file}#${found.name}.${node.name.text}`;
      }
      return null;
    };
    const visit = (node, parent) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) unit.jsx = true;
      if (ts.isCallExpression(node)) {
        const request = requestOf(node, names);
        if (request) unit.requests.push(request);
        const callee = node.expression;
        const calleeName = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
        if (/^use\w*Selector$/.test(calleeName) && node.arguments[0]) for (const slice of slicesRead(functionOf(node.arguments[0]))) unit.storeReads.add(slice);
        const to = target(callee);
        if (to && units.has(to) && to !== unit.id) {
          unit.edges.push({ to, args: node.arguments.map((argument) => (ts.isStringLiteralLike(argument) ? argument.text : null)) });
          for (const argument of node.arguments) visit(argument, node);
          return;
        }
      }
      if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && !(parent && ts.isPropertyAccessExpression(parent) && parent.name === node)) {
        const to = target(node);
        if (to && units.has(to) && to !== unit.id) {
          unit.edges.push({ to, args: null });
          if (ts.isPropertyAccessExpression(node)) return;
        }
      }
      ts.forEachChild(node, (child) => visit(child, node));
    };
    visit(unit.node, null);
  }
}

/**
 * The store slice each reducer file feeds, from combineReducers({...}) and configureStore({ reducer: {...} }), and
 * createSlice({ name }) for slices not combined anywhere.
 * @param {Map<string, object>} modules
 * @returns {Map<string, string>} file to slice name
 */
function storeSlices(modules) {
  const slices = new Map();
  const named = new Map();
  for (const module of modules.values()) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText(module.sf);
        let object = null;
        if (/combineReducers$/.test(name)) object = node.arguments[0];
        if (/configureStore$/.test(name) && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
          const reducer = node.arguments[0].properties.find((property) => property.name && property.name.getText() === 'reducer');
          if (reducer && ts.isPropertyAssignment(reducer)) object = reducer.initializer;
        }
        if (object && ts.isObjectLiteralExpression(object)) {
          for (const property of object.properties) {
            const value = ts.isShorthandPropertyAssignment(property) ? property.name : ts.isPropertyAssignment(property) ? property.initializer : null;
            if (!value || !ts.isIdentifier(value)) continue;
            const found = resolveLocal(modules, module.file, value.text);
            if (found && found.file && found.file !== module.file) slices.set(found.file, property.name.getText());
          }
        }
        if (/createSlice$/.test(name) && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
          const property = node.arguments[0].properties.find((p) => p.name && p.name.getText() === 'name');
          if (property && ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer)) named.set(module.file, property.initializer.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(module.sf);
  }
  for (const [file, name] of named) if (!slices.has(file)) slices.set(file, name);
  return slices;
}

/**
 * What a unit is in the data's lifecycle: a store action, a hook, a component, or a plain function.
 * @param {object} unit
 * @param {Map<string, string>} slices
 * @returns {string}
 */
function roleOf(unit, slices) {
  const base = unit.name.split('.').pop();
  if (/^use[A-Z0-9]/.test(base)) return 'hook';
  if (/^[A-Z]/.test(unit.name) && unit.jsx) return 'component';
  if (unit.name === 'default' && unit.jsx) return 'component';
  if (slices.has(unit.file)) return 'store';
  return 'function';
}

/**
 * How one component reaches one request: through the store, a hook, or by calling it itself.
 * @param {object[]} chain
 * @param {Map<string, string>} slices
 * @returns {{style: string, slice: string|null}}
 */
function styleOf(chain, slices) {
  const store = chain.find((unit) => unit.role === 'store');
  if (store) return { style: 'store', slice: slices.get(store.file) };
  if (chain.some((unit) => unit.role === 'hook')) return { style: 'hook', slice: null };
  return { style: 'direct', slice: null };
}

/**
 * Whether a request reads data rather than changing it.
 * @param {string} method
 * @param {string} url
 * @param {string} unitName
 * @returns {boolean}
 */
function isRead(method, url, unitName) {
  if (method === 'GET' || method === 'HEAD') return true;
  const last = url.split('/').filter((part) => part && part !== ':p').pop() || '';
  const camel = (word) => word.charAt(0).toLowerCase() + word.slice(1);
  return method === 'POST' && (READ_NAMES.test(camel(last)) || READ_NAMES.test(camel(unitName.split('.').pop())));
}

/**
 * Every way each component reaches each request, following the functions, hooks and store actions it uses.
 * @param {Map<string, object>} units
 * @param {Map<string, string>} slices
 * @returns {object[]}
 */
function traceLifecycles(units, slices) {
  const paths = [];
  for (const component of units.values()) {
    if (component.role !== 'component') continue;
    const walk = (unit, chain, args) => {
      for (const request of unit.requests) {
        const { defaults } = parametersOf(unit.fn);
        const filled = defaults.map((fallback, index) => (args && typeof args[index] === 'string' ? args[index] : fallback));
        const endpoint = `${request.method} ${endpointPath(request.url, filled)}`;
        paths.push({ component, chain: [...chain], endpoint, method: request.method, read: isRead(request.method, endpointPath(request.url, filled), unit.name), ...styleOf(chain, slices) });
      }
      if (chain.length >= MAX_DEPTH) return;
      for (const edge of unit.edges) {
        const next = units.get(edge.to);
        if (next.role === 'component' || chain.includes(next)) continue;
        walk(next, [...chain, next], edge.args);
      }
    };
    walk(component, [], null);
  }
  const unique = new Map();
  for (const entry of paths) {
    const key = `${entry.component.id}|${entry.endpoint}|${entry.style}`;
    const kept = unique.get(key);
    if (!kept || entry.chain.length < kept.chain.length) unique.set(key, entry);
  }
  return [...unique.values()];
}

/**
 * The object literal a function returns, like () => ({ isLoading: false }).
 * @param {ts.Node} fn
 * @returns {ts.ObjectLiteralExpression|null}
 */
function returnedObject(fn) {
  let body = fn.body;
  while (body && ts.isParenthesizedExpression(body)) body = body.expression;
  if (body && ts.isObjectLiteralExpression(body)) return body;
  const statement = body && ts.isBlock(body) ? body.statements.find((child) => ts.isReturnStatement(child)) : null;
  return statement && statement.expression ? returnedObject({ body: statement.expression }) : null;
}

/**
 * The initial state of each store slice, as paths to its keys like list.isLoading.
 * @param {Map<string, object>} modules
 * @param {Map<string, string>} slices
 * @returns {object[]}
 */
function stateShapes(modules, slices) {
  const shapes = [];
  const keysOf = (object, prefix, out) => {
    for (const property of object.properties) {
      if (!property.name) continue;
      const key = `${prefix}${property.name.getText()}`;
      out.push(key);
      if (ts.isPropertyAssignment(property) && ts.isObjectLiteralExpression(property.initializer)) keysOf(property.initializer, `${key}.`, out);
    }
    return out;
  };
  for (const [file, slice] of slices) {
    const module = modules.get(file);
    const decl = [...module.decls.entries()].find(([name, entry]) => /initialstate/i.test(name) && entry.node.initializer && ts.isObjectLiteralExpression(entry.node.initializer));
    if (!decl) continue;
    const keys = keysOf(decl[1].node.initializer, '', []);
    for (const [name, entry] of module.decls) {
      const returned = STATE_FACTORY.test(name) && entry.fn ? returnedObject(entry.fn) : null;
      if (returned) keysOf(returned, `${name}().`, keys);
    }
    const line = module.sf.getLineAndCharacterOfPosition(decl[1].node.getStart()).line + 1;
    shapes.push({ slice, file, line, keys, status: keys.map((key) => key.split('.').pop()).filter((key) => STATUS_KEY.test(key)) });
  }
  return shapes;
}

/**
 * Groups the traced lifecycles into findings: data loaded or changed more than one way, data handled in a style few
 * others use, and store slices that track loading and errors under different names from the rest.
 * @param {object[]} lifecycles
 * @param {object[]} shapes
 * @returns {object}
 */
function findDiscrepancies(lifecycles, shapes) {
  const byEndpoint = new Map();
  for (const entry of lifecycles) {
    if (!byEndpoint.has(entry.endpoint)) byEndpoint.set(entry.endpoint, []);
    byEndpoint.get(entry.endpoint).push(entry);
  }
  const endpoints = [...byEndpoint.entries()].map(([endpoint, entries]) => {
    const styles = new Map();
    for (const entry of entries) styles.set(entry.style, (styles.get(entry.style) || 0) + 1);
    const main = [...styles.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const path = endpoint.split(' ')[1];
    const last = path.split('/').pop();
    return { endpoint, read: entries[0].read, kind: /:p$/.test(path) || RECORD_NAMES.test(last) ? 'record' : 'list', styles: [...styles.keys()], main, entries };
  });
  const mixed = endpoints.filter((group) => group.styles.length > 1);
  const tallies = {};
  const minority = [];
  for (const read of [true, false]) {
    for (const kind of ['list', 'record']) {
      const groups = endpoints.filter((group) => group.read === read && group.kind === kind);
      const counts = {};
      for (const group of groups) counts[group.main] = (counts[group.main] || 0) + 1;
      tallies[`${read ? 'loads' : 'changes'} of ${kind === 'list' ? 'lists' : 'single records'}`] = counts;
      const total = groups.length;
      const odd = new Map();
      for (const group of groups) {
        if (total < 4 || counts[group.main] / total >= 0.25) continue;
        const key = `${group.main}|${group.endpoint.replace(/\/[^/]*$/, '')}`;
        if (!odd.has(key)) odd.set(key, { read, kind, main: group.main, share: counts[group.main], total, groups: [] });
        odd.get(key).groups.push(group);
      }
      minority.push(...odd.values());
    }
  }
  const vocabulary = (shape) => [...new Set(shape.status)].sort().join(', ');
  const vocabularies = new Map();
  for (const shape of shapes) {
    const key = vocabulary(shape);
    if (!vocabularies.has(key)) vocabularies.set(key, []);
    vocabularies.get(key).push(shape);
  }
  const shapeGroups = [...vocabularies.entries()].map(([status, members]) => ({ status, members })).sort((a, b) => b.members.length - a.members.length);
  const words = new Map();
  for (const shape of shapes) for (const key of new Set(shape.status)) words.set(key, (words.get(key) || 0) + 1);
  const loadingWords = [...words.entries()].filter(([key]) => /load|fetch|pending/i.test(key)).sort((a, b) => b[1] - a[1]);
  const errorWords = [...words.entries()].filter(([key]) => /error/i.test(key)).sort((a, b) => b[1] - a[1]);
  const usual = { loading: loadingWords.length ? loadingWords[0][0] : null, error: errorWords.length ? errorWords[0][0] : null };
  const offShape = shapes.map((shape) => ({
    ...shape,
    missing: Object.entries(usual).filter(([, word]) => word && !shape.status.includes(word)).map(([, word]) => word),
  })).filter((shape) => shape.missing.length > 0);
  return { endpoints, mixed, tallies, minority, shapeGroups, usual, offShape };
}

/**
 * Traces how a codebase's JavaScript and TypeScript load, keep and show each piece of server data, and finds the
 * places that do it differently from the rest.
 * @param {{file: string, text: string}[]} sources
 * @returns {object}
 */
function analyzeLifecycles(sources) {
  const files = new Set(sources.map((source) => source.file));
  const modules = new Map(sources.map((source) => [source.file, readModule(source.file, source.text, files)]));
  const units = buildUnits(modules);
  linkUnits(modules, units);
  const slices = storeSlices(modules);
  for (const unit of units.values()) unit.role = roleOf(unit, slices);
  const lifecycles = traceLifecycles(units, slices);
  const shown = new Map();
  for (const unit of units.values()) {
    if (unit.role !== 'component') continue;
    for (const slice of unit.storeReads) {
      if (!shown.has(slice)) shown.set(slice, []);
      shown.get(slice).push(unit);
    }
  }
  const requests = [...units.values()].reduce((total, unit) => total + unit.requests.length, 0);
  const reached = new Set(lifecycles.map((entry) => entry.endpoint));
  const shapes = stateShapes(modules, slices);
  return { counts: { files: files.size, requests, endpoints: reached.size, components: [...units.values()].filter((unit) => unit.role === 'component').length, slices: slices.size }, slices, shown, shapes, ...findDiscrepancies(lifecycles, shapes) };
}

module.exports = { analyzeLifecycles };
