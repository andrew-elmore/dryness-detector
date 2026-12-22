const { languageName } = require('../../extract');
const { readType, simpleName, words } = require('../identity');
const { once, fromPackage, fileUses, codebaseUses, callsOf, extendsAny, ownerOf, definition } = require('./codebase');

const PACKAGES = ['django', 'sqlalchemy', 'sqlmodel', '@prisma/client', 'typeorm', 'knex', 'firebase', 'firebase-admin', 'Dapper', 'Microsoft.EntityFrameworkCore', 'sqlx', 'diesel', 'sequelize', 'sequelize-typescript', 'aiosql'];
const AIOSQL_VERBS = { create: 'create', insert: 'create', add: 'create', update: 'update', set: 'update', upsert: 'update', delete: 'delete', remove: 'delete' };
const AIOSQL_READS = new Set(['get', 'select', 'list', 'find', 'count', 'fetch', 'search', 'filter', 'is', 'exists']);
const SEQUELIZE = ['sequelize', 'sequelize-typescript'];
const SEQUELIZE_VERBS = { create: 'create', bulkCreate: 'create', findOrCreate: 'create', upsert: 'update', update: 'update', increment: 'update', decrement: 'update', save: 'update', restore: 'update', destroy: 'delete', truncate: 'delete' };
const SEQUELIZE_READS = new Set(['findAll', 'findOne', 'findByPk', 'findAndCountAll', 'count', 'max', 'min', 'sum', 'aggregate', 'reload']);
const SEQUELIZE_BUILDS = new Set(['scope', 'unscoped', 'schema', 'build']);
const SEQUELIZE_ONE = new Set(['findOne', 'findByPk', 'reload']);
const DJANGO_VERBS = { create: 'create', bulk_create: 'create', get_or_create: 'create', update_or_create: 'update', update: 'update', bulk_update: 'update', delete: 'delete' };
const DJANGO_READS = new Set(['get', 'filter', 'all', 'exclude', 'first', 'last', 'count', 'exists', 'values', 'values_list', 'order_by', 'aggregate', 'annotate']);
const PRISMA_VERBS = { create: 'create', createMany: 'create', upsert: 'create', update: 'update', updateMany: 'update', delete: 'delete', deleteMany: 'delete' };
const PRISMA_READS = new Set(['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy']);
const PRISMA_THROWS = new Set(['findFirstOrThrow', 'findUniqueOrThrow']);
const TYPEORM_VERBS = { save: null, insert: 'create', upsert: 'create', update: 'update', delete: 'delete', remove: 'delete', softDelete: 'delete' };
const TYPEORM_READS = /^(find|count|exist)/;
const TYPEORM_BUILDS = new Set(['create', 'merge']);
const KNEX_VERBS = { insert: 'create', update: 'update', del: 'delete', delete: 'delete', truncate: 'delete' };
const KNEX_READS = new Set(['select', 'first', 'pluck', 'where', 'count']);
const FIREBASE_BUILDS = new Set(['ref', 'child', 'doc', 'collection', 'query', 'orderByChild', 'limitToFirst', 'limitToLast']);
const FIREBASE_VERBS = { set: 'create', push: 'create', add: 'create', setDoc: 'create', addDoc: 'create', update: 'update', updateDoc: 'update', remove: 'delete', deleteDoc: 'delete', delete: 'delete' };
const FIREBASE_READS = new Set(['get', 'once', 'getDoc', 'getDocs', 'onValue', 'on']);
const DAPPER_READS = /^Query/;
const DAPPER_WRITES = new Set(['Execute', 'ExecuteAsync']);
const DAPPER_CALLS = /^(Query(First|Single|Multiple)?(OrDefault)?(Async)?|Execute(Scalar|Reader)?(Async)?)$/;
const EF_BASES = ['DbContext', 'IdentityDbContext', 'IdentityUserContext', 'ApiAuthorizationDbContext'];
const SESSION_TYPES = new Set(['Session', 'AsyncSession', 'scoped_session', 'Connection', 'AsyncConnection']);
const SESSION_VERBS = { add: 'create', add_all: 'create', merge: 'update', delete: 'delete' };
const SQLX_TYPES = new Set(['PgPool', 'MySqlPool', 'SqlitePool', 'AnyPool', 'Pool', 'PgConnection', 'MySqlConnection', 'SqliteConnection', 'Transaction']);
const DIESEL_VERBS = { insert_into: 'create', update: 'update', delete: 'delete' };
const DIESEL_READS = new Set(['load', 'get_result', 'get_results', 'first']);
const MAX_BASES = 4;

/**
 * Whether the codebase reaches its store through a known data-access library: Django, SQLAlchemy or SQLModel,
 * aiosql, Prisma, TypeORM, knex, Firebase, Sequelize, Dapper, Entity Framework Core, sqlx or diesel.
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function detect(codebase) {
  return codebaseUses(codebase, PACKAGES);
}

/**
 * The way data goes and the write verb class one name of a chain says, from a table of write names and a set of read
 * names: the last name of the chain found in either.
 * @param {string[]} names the plain names of the chain's calls, first to last
 * @param {Object<string, string|null>} verbs write names with their verb class
 * @param {{has: (name: string) => boolean}|RegExp} reads read names
 * @returns {{direction?: 'read'|'write', verb?: string|null}}
 */
function directionBy(names, verbs, reads) {
  for (const name of [...names].reverse()) {
    if (Object.prototype.hasOwnProperty.call(verbs, name)) return { direction: 'write', verb: verbs[name] };
    if (reads instanceof RegExp ? reads.test(name) : reads.has(name)) return { direction: 'read', verb: null };
  }
  return {};
}

/**
 * The module the root of a chain comes from: the one it is imported from, or the one the value it is set from at the
 * top level of a file comes from, like knex for `const db = knex(config)`.
 * @param {object} root
 * @returns {string|null}
 */
function rootModule(root) {
  if (root.module) return root.module;
  const defined = root.defined || null;
  return defined ? defined.module || defined.from || null : null;
}

/**
 * The plain type name of a chain's root, like PgPool for &PgPool or Session for Session.
 * @param {object} root
 * @returns {string|null}
 */
function rootTypeName(root) {
  const text = root.type || (root.defined && root.defined.type) || null;
  const type = text ? readType(text) : null;
  return type ? simpleName(type.name) : null;
}

/**
 * The first type argument of a chain's root type, like User for Repository<User> or Order for DbSet<Order>.
 * @param {object} root
 * @returns {string|null}
 */
function rootTypeArgument(root) {
  const type = root.type ? readType(root.type) : null;
  return type && type.args.length ? simpleName(readType(type.args[0]) ? readType(type.args[0]).name : type.args[0]) : null;
}

/**
 * The text of a string argument as written, its literal parts joined, like /orders/ for '/orders/' + id.
 * @param {import('../../core').ArgumentFact} arg
 * @returns {string|null}
 */
function argumentText(arg) {
  return arg && arg.parts ? arg.parts.map((part) => ('text' in part ? part.text : '')).join('') : null;
}

/**
 * A Django manager call, like Order.objects.filter(...), on a model the codebase declares.
 * @param {object} root
 * @param {string[]} names
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null}
 */
function django(root, names, codebase) {
  if (root.member !== 'objects' || !extendsAny(codebase, root.root, ['Model'])) return null;
  const way = directionBy(names, DJANGO_VERBS, DJANGO_READS);
  return { class: 'store', entities: [root.root], tables: [], ...way };
}

/**
 * A Prisma call, like prisma.order.findMany(...), on a client made from PrismaClient or imported from @prisma/client;
 * the model it is made on is the table. findUniqueOrThrow and findFirstOrThrow fail when nothing is found, which
 * checks for a missing record (NULL_GUARD).
 * @param {object} root
 * @param {string[]} names
 * @returns {object|null}
 */
function prisma(root, names) {
  if (rootTypeName(root) !== 'PrismaClient' && !fromPackage(rootModule(root), ['@prisma/client'])) return null;
  const checks = PRISMA_THROWS.has(names[names.length - 1]) ? { checks: ['NULL_GUARD'] } : {};
  return { class: 'store', entities: [], tables: root.member && !root.member.startsWith('$') ? [root.member.toLowerCase()] : [], ...directionBy(names, PRISMA_VERBS, PRISMA_READS), ...checks };
}

/**
 * A TypeORM repository call on a root typed Repository<T>: create and merge only build an entity in memory, so they
 * are no store call; any other is a store call on T.
 * @param {object} root
 * @param {string[]} names
 * @returns {object|null}
 */
function typeorm(root, names) {
  if (rootTypeName(root) !== 'Repository') return null;
  if (TYPEORM_BUILDS.has(names[names.length - 1])) return { skip: true };
  const entity = rootTypeArgument(root);
  return { class: 'store', entities: entity ? [entity] : [], tables: [], ...directionBy(names, TYPEORM_VERBS, TYPEORM_READS) };
}

/**
 * A knex query, like db('orders').where(...), on a root imported from knex or made by it; the string the root is
 * called with is the table.
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {string[]} names
 * @returns {object|null}
 */
function knex(root, chain, names) {
  if (!fromPackage(rootModule(root), ['knex'])) return null;
  const table = root.path.length === 1 ? chain[0].call.literals.find((item) => item.kind === 'string' && item.index === 0) : null;
  return { class: 'store', entities: [], tables: table ? [table.value.toLowerCase()] : [], ...directionBy(names, KNEX_VERBS, KNEX_READS) };
}

/**
 * A Firebase call on a root imported from firebase: one that only builds a reference, like ref(db, path), is no store
 * call; any other is, with the first segment of the reference's path as the table, so a database path is not read as
 * a URL.
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {string[]} names
 * @returns {object|null}
 */
function firebase(root, chain, names) {
  if (!fromPackage(rootModule(root), ['firebase', 'firebase-admin'])) return null;
  if (names.every((name) => FIREBASE_BUILDS.has(name) || name === 'database' || name === 'firestore')) return { skip: true };
  const built = chain.find((fact) => FIREBASE_BUILDS.has(simpleName(fact.call.name)) && fact.args.some(argumentText));
  const path = built ? argumentText(built.args.find(argumentText)) : null;
  const table = path ? path.split('/').filter(Boolean)[0] : null;
  return { class: 'store', entities: [], tables: table ? [table.toLowerCase()] : [], ...directionBy(names, FIREBASE_VERBS, FIREBASE_READS) };
}

/**
 * Whether a class of the codebase, or a class it extends there, declares a function of a name, like a static findByPk
 * a model writes over Sequelize's own.
 * @param {string} name the class
 * @param {string} method
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function declaresMethod(name, method, codebase) {
  const own = once(codebase, 'data-access:methods', () => new Set(codebase.parts.flatMap((part) => part.functions.map((fn) => fn.name.split(' > ')[0]))));
  const seen = new Set();
  for (const queue = [name]; queue.length;) {
    const current = queue.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    if (own.has(`${current}.${method}`)) return true;
    for (const declaration of codebase.declarations.get(current) || []) queue.push(...declaration.bases.map((base) => simpleName(base.replace(/[<(][\s\S]*$/, ''))));
  }
  return false;
}

/**
 * The class of the codebase a name a file uses stands for, when it is a Sequelize model: one that extends Model
 * imported from Sequelize, itself or through classes of the codebase it extends, like IdModel, each base found where
 * its file imports it from; null for any other name, like a client-side model that extends a Model class of the
 * codebase's own. The class declared in the file the name is imported from is taken first, else the one model of that
 * name.
 * @param {string|null} name
 * @param {string|null} file the file the name is used in
 * @param {import('./codebase').Codebase} codebase
 * @param {number} [depth]
 * @returns {object|null} the declaration
 */
function sequelizeClass(name, file, codebase, depth = 0) {
  if (!name || depth > MAX_BASES) return null;
  const all = (codebase.declarations.get(name) || []).filter((declaration) => !declaration.typeOnly);
  const found = file ? definition(codebase, file, name) : null;
  const here = all.filter((declaration) => declaration.file === (found ? found.file : file));
  const model = (declaration) => declaration.bases.some((base) => {
    const plain = simpleName(base.replace(/[<(][\s\S]*$/, ''));
    const binding = (codebase.bindings.get(declaration.file) || new Map()).get(plain);
    return (binding && fromPackage(binding.module, SEQUELIZE)) || Boolean(sequelizeClass(plain, declaration.file, codebase, depth + 1));
  });
  const models = (here.length ? here : all).filter(model);
  return models.length === 1 ? models[0] : null;
}

/**
 * The Sequelize model a chain's root holds: the model itself for a static call, like Document.findAll(...); the model
 * a method of it calls through this, like this.findOne(...) in a static method of Document; the model the root's type
 * names; or the model the call that set the root reads, like Document for document in
 * `const document = await Document.findByPk(id); await document.save()`; each as sequelizeClass tells.
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null} the model's declaration
 */
function sequelizeModel(root, chain, fn, codebase) {
  const own = root.path.length > 1 ? sequelizeClass(root.root, fn.file, codebase) : null;
  if (own) return own;
  const owner = root.root === 'this' ? ownerOf(codebase, fn).find((declaration) => declaration.file === fn.file && sequelizeClass(declaration.name, fn.file, codebase)) : null;
  if (owner) return sequelizeClass(owner.name, fn.file, codebase);
  const typed = sequelizeClass(rootTypeName(root), fn.file, codebase);
  if (typed) return typed;
  const def = (fn.events.get(root.root) || []).filter((event) => event.kind === 'def' && event.span && event.pos < chain[0].call.pos).pop();
  const made = def ? fn.calls.find((fact) => fact.top && fact.top[0] === def.span[0] && fact.top[1] === def.span[1]) : null;
  return made && made.call.path.length > 1 && (SEQUELIZE_READS.has(made.call.name) || made.call.name === 'create') ? sequelizeClass(made.call.path[0], fn.file, codebase) : null;
}

/**
 * A Sequelize call, in a codebase that uses Sequelize, on a model, as sequelizeModel tells, with a name of Sequelize's
 * own that the model does not write over: findAll, findOne, count and the like read, create, update, save, destroy and
 * the like write; scope, unscoped and build only make a query or a record in memory, so a chain of them alone is no
 * store call. findOne, findByPk and reload give one record; given rejectOnEmpty: true, they fail when nothing is
 * found, which checks for a missing record (NULL_GUARD).
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {string[]} names
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null}
 */
function sequelize(root, chain, names, fn, codebase) {
  if (!once(codebase, 'data-access:sequelize', () => codebaseUses(codebase, SEQUELIZE))) return null;
  const last = names[names.length - 1];
  const known = (name) => SEQUELIZE_READS.has(name) || Object.prototype.hasOwnProperty.call(SEQUELIZE_VERBS, name) || SEQUELIZE_BUILDS.has(name);
  if (!known(last)) return null;
  const model = sequelizeModel(root, chain, fn, codebase);
  if (!model || names.some((name) => !known(name) || declaresMethod(model.name, name, codebase))) return null;
  if (names.every((name) => SEQUELIZE_BUILDS.has(name))) return { skip: true };
  const rejects = chain[chain.length - 1].args.some((arg) => arg.shape && arg.shape.flags && arg.shape.flags.rejectOnEmpty === 'true');
  return { class: 'store', port: `${model.file}#${model.name}`, entities: [model.name], tables: [], ...directionBy(names, SEQUELIZE_VERBS, SEQUELIZE_READS), ...(SEQUELIZE_ONE.has(last) ? { cardinality: 'one' } : {}), ...(rejects ? { checks: ['NULL_GUARD'] } : {}) };
}

/**
 * The records the codebase declares that a chain's calls name as type arguments, like Order in QueryFirst<Order>(sql).
 * @param {import('../../core').CallFact[]} chain
 * @param {import('./codebase').Codebase} codebase
 * @returns {string[]}
 */
function declaredTypeArgs(chain, codebase) {
  return [...new Set(chain.flatMap((fact) => fact.call.typeArgs).map((arg) => simpleName(arg)).filter((name) => codebase.declarations.has(name)))];
}

/**
 * A Dapper call, like conn.QueryAsync<Order>(sql), in a file that uses Dapper: Query calls read, Execute calls write.
 * @param {import('../../core').CallFact[]} chain
 * @param {string[]} names
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null}
 */
function dapper(chain, names, fn, codebase) {
  const last = names[names.length - 1];
  if (!DAPPER_CALLS.test(last) || !fileUses(codebase.files.get(fn.file), ['Dapper'])) return null;
  const way = DAPPER_WRITES.has(last) ? { direction: 'write', verb: null } : DAPPER_READS.test(last) ? { direction: 'read', verb: null } : {};
  return { class: 'store', entities: declaredTypeArgs(chain, codebase), tables: [], ...way };
}

/**
 * The interfaces the codebase's DbContext classes implement, like IApplicationDbContext for
 * `class ApplicationDbContext : DbContext, IApplicationDbContext`, so a call on a value typed as one is a call on the
 * context.
 * @param {import('./codebase').Codebase} codebase
 * @returns {Set<string>}
 */
function contextInterfaces(codebase) {
  return once(codebase, 'data-access:ef-interfaces', () => new Set([...codebase.declarations.values()].flat()
    .filter((declaration) => languageName(declaration.file) === 'C#' && extendsAny(codebase, declaration.name, EF_BASES))
    .flatMap((declaration) => declaration.bases.map((base) => simpleName(base.replace(/<.*$/, ''))))
    .filter((name) => !EF_BASES.includes(name))));
}

/**
 * An Entity Framework Core call on a root typed as the codebase's DbContext, an interface a DbContext of the codebase
 * implements, or DbSet<T>, like _db.Orders.Add(order) or _context.SaveChangesAsync(), on T and the records named as type
 * arguments, like Order in _db.Set<Order>(); the data goes the way the flow shows.
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null}
 */
function entityFramework(root, chain, codebase) {
  const type = rootTypeName(root);
  if (!type || (type !== 'DbSet' && !extendsAny(codebase, type, EF_BASES) && !contextInterfaces(codebase).has(type))) return null;
  const entity = type === 'DbSet' ? rootTypeArgument(root) : null;
  return { class: 'store', entities: [...new Set([...(entity ? [entity] : []), ...declaredTypeArgs(chain, codebase)])], tables: [] };
}

/**
 * An aiosql call on a root made by aiosql, like queries.get_user_by_email(conn, email=email) with
 * `queries = aiosql.from_path(path, "asyncpg")`: each method runs the SQL query of its name, so the first word of the
 * name says the way data goes, like get or list for a read and create or delete for a write.
 * @param {object} root
 * @param {string[]} names
 * @returns {object|null}
 */
function aiosql(root, names) {
  const defined = root.defined || null;
  if (!defined || !fromPackage(defined.from || defined.module, ['aiosql']) || root.path.length < 2) return null;
  const first = words(names[names.length - 1])[0];
  const way = Object.prototype.hasOwnProperty.call(AIOSQL_VERBS, first) ? { direction: 'write', verb: AIOSQL_VERBS[first] } : AIOSQL_READS.has(first) ? { direction: 'read', verb: null } : {};
  return { class: 'store', entities: [], tables: [], ...way };
}

/**
 * A SQLAlchemy or SQLModel call on a root typed as a session or connection, like session.query(Order) or
 * session.add(order).
 * @param {object} root
 * @param {string[]} names
 * @returns {object|null}
 */
function sqlalchemy(root, names) {
  if (!SESSION_TYPES.has(rootTypeName(root))) return null;
  return { class: 'store', entities: [], tables: [], ...directionBy(names, SESSION_VERBS, new Set()) };
}

/**
 * A sqlx call on a root typed as a pool, connection or transaction, like pool.begin().
 * @param {object} root
 * @returns {object|null}
 */
function sqlx(root) {
  return SQLX_TYPES.has(rootTypeName(root)) ? { class: 'store', entities: [], tables: [] } : null;
}

/**
 * The diesel table modules a file names, like orders for orders::table.
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {Set<string>}
 */
function tableModules(fn, codebase) {
  return once(codebase, `data-access:tables:${fn.file}`, () => {
    const found = new Set();
    for (const fact of callsOf(codebase.files.get(fn.file))) {
      if (fact.call.path[1] === 'table') found.add(fact.call.path[0]);
      for (const arg of fact.args) if (arg.ref && /::table$/.test(arg.ref)) found.add(arg.ref.split('::').slice(-2)[0]);
    }
    return found;
  });
}

/**
 * A diesel query: on a table, like orders::table.filter(...).load::<Order>(conn), or a diesel::insert_into, update or
 * delete of one; the table's module names the table. A call on a column of a table module, like orders::total.gt(0),
 * only builds a condition and is no store call.
 * @param {object} root
 * @param {import('../../core').CallFact[]} chain
 * @param {string[]} names
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {object|null}
 */
function diesel(root, chain, names, fn, codebase) {
  if (root.path.length > 2 && root.path[1] !== 'table' && tableModules(fn, codebase).has(root.root)) return { skip: true };
  const onTable = root.path.length > 1 && root.path[1] === 'table';
  const statement = root.root === 'diesel' && DIESEL_VERBS[names[0]] !== undefined;
  if (!onTable && !statement) return null;
  const given = statement ? chain[0].args.find((arg) => arg.ref && /::table$/.test(arg.ref)) : null;
  const table = onTable ? root.root : given ? given.ref.split('::').slice(-2)[0] : null;
  const loaded = chain.flatMap((fact) => fact.call.typeArgs).map((arg) => simpleName(arg)).filter((name) => name !== '_');
  const way = statement ? { direction: 'write', verb: DIESEL_VERBS[names[0]] } : directionBy(names, {}, DIESEL_READS);
  return { class: 'store', entities: loaded, tables: table ? [table.toLowerCase()] : [], ...way };
}

/**
 * What a known data-access library says a chain of calls is: a store call, with the records and tables it names and,
 * when its names say it, the way data goes, the write verb class and how many records it gives back; or a call that
 * only builds something in memory,
 * like a TypeORM create(dto) or a Firebase ref(db, path), which is no port call (skip). Null when no library tells.
 * @param {import('../../core').CallFact[]} chain
 * @param {{root: string, member: string|null, path: string[], module: string|null, type: string|null,
 *   defined: import('../../core').Binding|null}} root the chain's root, where it comes from and its type
 * @param {object} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {{class?: string, entities?: string[], tables?: string[], direction?: 'read'|'write', verb?: string|null,
 *   cardinality?: 'one'|'many', checks?: string[], port?: string, skip?: true}|null} checks are the operations the call
 *   itself does to what it gives back; port is the id of the port, as the file that declares the record class of the
 *   codebase the call is made on, or on a value of, and the class's name
 */
function classifyCall(chain, root, fn, codebase) {
  const names = chain.map((fact) => simpleName(fact.call.name));
  const language = languageName(fn.file);
  if (language === 'Python') return django(root, names, codebase) || sqlalchemy(root, names) || aiosql(root, names);
  if (language === 'C#') return entityFramework(root, chain, codebase) || dapper(chain, names, fn, codebase);
  if (language === 'Rust') return diesel(root, chain, names, fn, codebase) || sqlx(root);
  return prisma(root, names) || typeorm(root, names) || knex(root, chain, names) || firebase(root, chain, names) || sequelize(root, chain, names, fn, codebase);
}

module.exports = { name: 'data-access', detect, classifyCall };
