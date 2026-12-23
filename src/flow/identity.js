const ROLE_SUFFIXES = [['view', 'model'], ['dto'], ['model'], ['entity'], ['request'], ['response'], ['input'], ['payload'], ['vm'], ['view'], ['record'], ['row'], ['schema'], ['command'], ['query']];
const QUALIFIERS = new Set(['create', 'update']);
const STRONG = /^(type|store|endpoint):/;
const MIN_SHAPE_FIELDS = 3;
const MIN_SHAPE_SHARE = 0.8;
const DATA_WORDS = new Set(['guard', 'guards', 'role', 'roles', 'claims', 'principal']);
const CHECK_WORDS = new Set(['require', 'requires', 'verify', 'check', 'ensure', 'assert', 'is', 'authorize', 'authorise', 'authenticate']);
const PREPOSITIONS = new Set(['as', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'to', 'with']);
const FORM_WORDS = new Set(['async']);
const SELF_WORDS = new Set(['this', 'self', 'super', 'base']);
const AUTH_WORDS = new Set(['authorize', 'authorized', 'authorization', 'auth', 'authenticate', 'authenticated', 'login', 'permission', 'permissions', 'guard', 'guards', 'role', 'roles', 'jwt', 'claims', 'principal']);

/**
 * The words of a name, lowercased: camelCase, PascalCase, snake_case, kebab-case and acronyms are split.
 * @param {string} name
 * @returns {string[]}
 */
function words(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

/**
 * The last plain name of a qualified function name or call target, like list_orders for handlers::orders::list_orders
 * or ToListAsync for _db.Orders.ToListAsync.
 * @param {string} name
 * @returns {string}
 */
function simpleName(name) {
  return String(name).split(' > ').pop().split(/::|\./).pop();
}

/**
 * Whether a name says it checks who may call, by naming authorization, a login, a permission, a guard, a role, a
 * token, claims or the current user, like requireAuth, passport.authenticate, get_current_user, JwtAuthGuard or
 * get_current_active_superuser.
 * @param {string|null|undefined} text
 * @returns {boolean}
 */
function saysAuth(text) {
  const list = words(text || '');
  return list.some((word) => AUTH_WORDS.has(word)) || namesCurrentUser(list);
}

/**
 * Whether words name the current user: a word that ends in user comes after current, like current user, current
 * active superuser or CurrentUser.
 * @param {string[]} list
 * @returns {boolean}
 */
function namesCurrentUser(list) {
  const at = list.indexOf('current');
  return at !== -1 && list.slice(at + 1).some((word) => word.endsWith('user'));
}

/**
 * Whether a call checks who may call: the name of the function it calls starts with words of checking (require,
 * verify, check, ensure, assert, is, authorize, authenticate), and what it names as checked says authorization. What is
 * checked is the rest of the name up to a preposition, less a word of the call's form (Async), and its last word, the
 * thing the words before it describe, must be an auth word, or the rest must name the current user. When that leaves
 * nothing (the name is only words of checking, with no more than Async or a phrase after a preposition), the object it
 * is called on names what is checked, as saysAuth reads names; with no object, or only the caller's own (this, self),
 * the name stands alone. A word that names data as often as a check (a guard of
 * values, a role, claims, a principal) names nothing checked, OAuth is one word and no auth word, and a constructor
 * call checks nothing. So requireAuth(req), AuthCheck::default().check(&req, &mut conn), jwt.verify(token, key),
 * check_permission(user), _authorizationService.AuthorizeAsync(user) and authorize(user, 'update', doc) check the
 * caller, and paymentGateway.authorize(amount), mailer.authenticate(key), github.authenticateAsUser(token),
 * authorizeUrl(), isAuthEnabled(), isLoginPage(path), authService.hashPassword(pw), jwt.sign(data, key),
 * get_current_user(), OAuthClient.findAll() and Guard.Against.Null(order) do not.
 * @param {import('../core').CallDescriptor} call
 * @returns {boolean}
 */
function callChecksCaller(call) {
  if (call.construct) return false;
  const named = (text) => words(String(text || '').replace(/OAuth/g, 'Oauth')).filter((word) => !DATA_WORDS.has(word));
  const name = named(simpleName(call.name));
  if (!name.length || !CHECK_WORDS.has(name[0])) return false;
  const lead = name.findIndex((word) => !CHECK_WORDS.has(word));
  const rest = lead === -1 ? [] : name.slice(lead);
  const cut = rest.findIndex((word) => PREPOSITIONS.has(word));
  const checked = (cut === -1 ? rest : rest.slice(0, cut)).filter((word) => !FORM_WORDS.has(word));
  if (checked.length) return AUTH_WORDS.has(checked[checked.length - 1]) || namesCurrentUser(checked);
  const object = named(`${call.receiver || ''} ${call.path.slice(0, -1).join(' ')}`).filter((word) => !SELF_WORDS.has(word));
  return saysAuth((object.length ? object : name).join(' '));
}

/**
 * The singular of an English plural, like order for orders and category for categories.
 * @param {string} word
 * @returns {string}
 */
function singular(word) {
  if (/ies$/.test(word) && word.length > 4) return word.replace(/ies$/, 'y');
  if (/(s|x|z|ch|sh)es$/.test(word)) return word.replace(/es$/, '');
  if (/(ss|us|is)$/.test(word) || !/s$/.test(word)) return word;
  return word.slice(0, -1);
}

/**
 * What a name says about the data it stands for: the stem, with a role suffix like Dto, Request or Entity cut off
 * and a leading Create or Update kept as a qualifier, singular and lowercased. OrderDto, OrderEntity, orders and
 * CreateOrderRequest all have the stem "order".
 * @param {string} name
 * @returns {{stem: string, role: string|null, qualifier: string|null}}
 */
function stemOf(name) {
  const list = words(name);
  let role = null;
  let qualifier = null;
  if (list.length) list[list.length - 1] = singular(list[list.length - 1]);
  const suffix = ROLE_SUFFIXES.find((parts) => list.length > parts.length && parts.every((part, index) => list[list.length - parts.length + index] === part));
  if (suffix) {
    role = suffix.join('');
    list.splice(list.length - suffix.length);
  }
  if (list.length > 1 && QUALIFIERS.has(list[0])) qualifier = list.shift();
  if (list.length) list[list.length - 1] = singular(list[list.length - 1]);
  return { stem: list.join(''), role, qualifier };
}

/**
 * The top-level pieces of a list of types separated by commas, leaving commas inside brackets alone.
 * @param {string} text
 * @returns {string[]}
 */
function splitTop(text) {
  const pieces = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if ('<[('.includes(char)) depth += 1;
    if ('>])'.includes(char)) depth -= 1;
    if (char === ',' && depth === 0) {
      pieces.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces;
}

/**
 * A type written as text, read into its name and type arguments. References, lifetimes, mut, impl and dyn are
 * dropped; T[] and [T] read as Array<T>, T? as T, and a union of a type with null, undefined or None as the type.
 * @param {string} text
 * @returns {{name: string, args: string[]}|null} null for a tuple, a function type or a union of several types
 */
function readType(text) {
  let type = String(text).trim().replace(/^["']|["']$/g, '');
  type = type.replace(/^(&\s*('\w+\s+)?|mut\s+|impl\s+|dyn\s+|readonly\s+|ref\s+|out\s+|in\s+)+/, '').trim();
  const union = splitTop(type.replace(/\|/g, ',')).filter((part) => !/^(null|undefined|None|void)$/.test(part));
  if (type.includes('|') && union.length === 1) return readType(union[0]);
  if (type.includes('|')) return null;
  if (/\?$/.test(type)) return readType(type.slice(0, -1));
  if (/\[\]$/.test(type)) return { name: 'Array', args: [type.slice(0, -2)] };
  if (/^\[.*\]$/.test(type)) return { name: 'Array', args: [splitTop(type.slice(1, -1).replace(/;.*$/, ''))[0]] };
  if (/^\(/.test(type) || /=>/.test(type)) return null;
  const open = type.search(/[<[]/);
  if (open === -1) return /^[\w.:]+$/.test(type) ? { name: type, args: [] } : null;
  return { name: type.slice(0, open).replace(/::$/, ''), args: splitTop(type.slice(open + 1, -1)) };
}

/**
 * The record a type stands for once the wrappers around it are taken off, and whether it holds many of them.
 * Task<ActionResult<List<OrderDto>>> is OrderDto, many; Result<Option<Order>, Error> is Order, one. The name is null
 * when what is left is a primitive or cannot be read.
 * @param {string|null} text
 * @param {import('../core').TypeVocabulary} vocab
 * @returns {{name: string|null, many: boolean}|null} null when there is no type
 */
function typeName(text, vocab) {
  if (!text) return null;
  let type = readType(text);
  let many = false;
  while (type) {
    const name = type.name.split(/::|\./).pop();
    const collection = name === 'Array' || vocab.collections.has(name);
    if ((collection || vocab.wrappers.has(name)) && type.args.length) {
      many = many || collection;
      type = readType(type.args[0]);
      continue;
    }
    const plain = vocab.primitives.has(name) || vocab.collections.has(name) || !/^[A-Za-z_]\w*$/.test(name) || name === '_';
    return { name: plain ? null : name, many };
  }
  return { name: null, many };
}

/**
 * The share of names two field sets have in common: shared names over all names.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {number}
 */
function jaccard(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  const shared = [...left].filter((name) => right.has(name)).length;
  const all = new Set([...left, ...right]).size;
  return all ? shared / all : 0;
}

/**
 * The declaration a literal field set stands for: the one whose field names it shares at least 80% of, when the set
 * has at least three fields and exactly one declaration matches best.
 * @param {string[]} fields
 * @param {import('../core').Declaration[]} declarations
 * @returns {import('../core').Declaration|null}
 */
function shapeMatch(fields, declarations) {
  if (new Set(fields).size < MIN_SHAPE_FIELDS) return null;
  let best = [];
  let bestShare = MIN_SHAPE_SHARE;
  for (const declaration of declarations) {
    const share = jaccard(fields, declaration.fields.map((field) => field.name));
    if (share > bestShare) {
      best = [declaration];
      bestShare = share;
    } else if (share === bestShare) best.push(declaration);
  }
  return best.length === 1 ? best[0] : null;
}

/**
 * The strong keys that name the same data, joined with union-find: declared types (type:Order), stores
 * (store:orders) and endpoints (endpoint:/orders/:p). Names alone never join keys here; stemOf links a name to a
 * store-backed set only through entityByStem.
 */
class Identities {
  /** Starts with no keys. */
  constructor() {
    this.parent = new Map();
  }

  /**
   * Adds a key on its own, if it is new.
   * @param {string} key
   * @returns {string} the key
   */
  add(key) {
    if (!STRONG.test(key)) throw new Error(`not a strong identity key: ${key}`);
    if (!this.parent.has(key)) this.parent.set(key, key);
    return key;
  }

  /**
   * The key that stands for the set a key is in.
   * @param {string} key
   * @returns {string|null} null for a key never added
   */
  find(key) {
    if (!this.parent.has(key)) return null;
    let root = key;
    while (this.parent.get(root) !== root) root = this.parent.get(root);
    for (let current = key; current !== root;) {
      const next = this.parent.get(current);
      this.parent.set(current, root);
      current = next;
    }
    return root;
  }

  /**
   * Puts two keys in one set, adding them first.
   * @param {string} a
   * @param {string} b
   */
  union(a, b) {
    const left = this.find(this.add(a));
    const right = this.find(this.add(b));
    if (left !== right) this.parent.set(right, left);
  }

  /**
   * Whether two keys name the same data.
   * @param {string} a
   * @param {string} b
   * @returns {boolean}
   */
  same(a, b) {
    const left = this.find(a);
    return left !== null && left === this.find(b);
  }

  /**
   * Every key in the set a key is in, sorted.
   * @param {string} key
   * @returns {string[]}
   */
  members(key) {
    const root = this.find(key);
    return root === null ? [] : [...this.parent.keys()].filter((other) => this.find(other) === root).sort();
  }

  /**
   * The set a name joins by its stem: the one set holding a store key whose store or type names share the name's
   * stem, or null when no set or more than one does.
   * @param {string} name
   * @returns {string|null} the key that stands for the set
   */
  entityByStem(name) {
    const { stem } = stemOf(name);
    const roots = new Set();
    const stored = new Set([...this.parent.keys()].filter((key) => key.startsWith('store:')).map((key) => this.find(key)));
    for (const key of this.parent.keys()) {
      const root = this.find(key);
      if (stored.has(root) && /^(type|store):/.test(key) && stemOf(key.replace(/^\w+:/, '')).stem === stem) roots.add(root);
    }
    return roots.size === 1 ? [...roots][0] : null;
  }
}

/**
 * The identity keys of a codebase: every declared type, every store and endpoint, and the joins a port call shows
 * when it names one store or endpoint and one record type: a SQL table and the type it is read into, an entity set
 * member and its type, or a URL and the type of its body. A call that names several tables or types, like a join
 * query, joins none of them, and neither does a pair whose type the codebase pairs with other places of the same kind
 * too, or whose place it pairs with other types too, like a plain type read from several tables, since that type is a
 * related record or a value, not the data of one place; a record kept in one table and sent through one endpoint joins
 * both.
 * @param {{declarations: import('../core').Declaration[], portCalls: object[], routes: {path: string}[]}} input
 * @returns {Identities}
 */
function buildIdentities({ declarations, portCalls, routes }) {
  const identities = new Identities();
  for (const declaration of declarations) identities.add(`type:${declaration.name}`);
  const partners = new Map();
  const pairs = [];
  const pair = (from, to) => partners.set(from, new Set([...(partners.get(from) || []), to]));
  for (const call of portCalls) {
    const places = [...call.tables.map((table) => `store:${table}`), ...(call.endpoint ? [`endpoint:${call.endpoint}`] : [])];
    const types = call.entities.map((name) => `type:${name}`);
    [...places, ...types].forEach((key) => identities.add(key));
    if (places.length !== 1 || types.length !== 1) continue;
    pair(types[0], places[0]);
    pair(places[0], types[0]);
    pairs.push([types[0], places[0]]);
  }
  const alone = (type, kind) => [...partners.get(type)].filter((place) => place.startsWith(kind)).length === 1;
  for (const [type, place] of pairs) if (alone(type, place.split(':')[0]) && partners.get(place).size === 1) identities.union(type, place);
  for (const route of routes) identities.add(`endpoint:${route.path}`);
  return identities;
}

module.exports = { words, simpleName, saysAuth, callChecksCaller, stemOf, readType, typeName, jaccard, shapeMatch, Identities, buildIdentities };
