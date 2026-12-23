const INDEXED_SUBTREE = 6;
const COUNTED_SUBTREE = 3;
const MIN_BAG_NODES = 8;
const CONTROL_STEPS = new Set(['if', 'loop', 'switch', 'try']);
const IGNORE = /^(\/\/[/!]*|\/\*[*!]*|#+)\s*dry-check-ignore(-file)?(?:-(duplication|consistency))?(?![-\w])([\s\S]*)$/;
const TRANSACTION_CALL = /^(\$?transaction|atomic|begin|begin_?nested|(begin|start)_?transaction\w*)$/i;

/**
 * A language adapter: everything the fingerprints need to know about one language's syntax tree. Nodes have a
 * parent property.
 * @typedef {object} Language
 * @property {(file: string, text: string) => object} parse returns the root node
 * @property {(node: object) => object[]} all every child the check reads, for walking the tree
 * @property {(node: object) => object[]} tree every child, including ones the check walks past
 * @property {(root: object, text: string) => {start: number, end: number}[]} comments every comment in a file
 * @property {Set<string|number>} attachments kinds of node that sit before a declaration and belong to it, like decorators and attributes
 * @property {Set<string|number>} containers kinds of body that start where their first statement starts, like Python blocks
 * @property {(root: object, text: string) => Uint8Array} codeLineFlags 1 for each line (1-based) that holds code, counted like lines
 * @property {(node: object) => object[]} children children with types, casts, comments and the like removed
 * @property {(node: object) => string} label what a node contributes to the shape fingerprint
 * @property {(node: object) => string|null} stepOf the operation a node performs, or null
 * @property {(node: object, step: string) => string} stepName the real name to show for a step
 * @property {(node: object) => object[]|null} runOf the items of a row that can be lined up, or null
 * @property {(node: object) => boolean} isFunction whether a node is a function with a body
 * @property {(node: object) => string} qualifiedName a function's name with its enclosing classes and functions
 * @property {(node: object) => string|number} kind a node's kind, for comparing row items
 * @property {(node: object) => number} start offset of a node's first character
 * @property {(node: object) => number} end offset just past a node's last character
 * @property {(fn: object, options?: FlowEventOptions) => Map<string, FlowEvent[]>} flowEvents per local variable, its
 *   definitions and uses
 * @property {(fn: object) => FlowFacts} flowFacts the guards, error handlers, scopes, returns, parameters and
 *   attachments of a function, for following data through it
 * @property {(call: object) => CallDescriptor} describeCall what a call or constructor call is: its name, receiver,
 *   path, literal arguments and whether it is awaited
 * @property {(node: object) => CallFact|null} callFact the fact of a call node, or null for any other node
 * @property {(node: object) => boolean} callable whether a node is a function with a body, including the wiring and
 *   forwarding functions the duplication check leaves out
 * @property {(node: object) => string|null} typeOf the type a declaring node, function or expression has as written:
 *   its annotation, a function's return type, or the type its value evidently has, like the class a `new` builds; a
 *   generic call's type argument is not one, since the call may return one value of it or many
 * @property {(root: object) => Declaration[]} declarations the record types a file declares
 * @property {(root: object, file: string) => Binding[]} bindings the names a file binds at its top level, imports
 *   with the module they come from
 * @property {(file: string) => string|null} moduleOf the module other files import a file's top-level names from,
 *   written as a binding writes it, or null when a language binds no names by module
 * @property {(root: object, file: string) => ModuleFacts|null} imports what a file's top level says about the names
 *   other files reach it by, past its bindings, or null when a language says nothing more
 * @property {(fromFile: string, module: string, files: Set<string>) => string|null} resolveModule the file of the
 *   codebase a module names, as an import or a path written in a file names it, or null for a package or a module no
 *   file is
 * @property {{kind: 'exports'|'modules'|'namespaces', separator: string, globals?: boolean}} scope how a name written in
 *   a file reaches code of another file: through what each file exports, through module paths, or through the
 *   namespaces types are declared in; the separator a qualified name of a function is written with; and whether a
 *   file can call a function another file declares at its top level without importing it, as a plain script can
 * @property {(file: string, facts: ModuleFacts, files: Set<string>) => object} [moduleTable] with scope 'exports', a
 *   file's module facts with each module read as a file, for resolveLocal and resolveExport
 * @property {(tables: Map<string, object>, file: string, name: string) => object|null} [resolveLocal] with scope
 *   'exports', the declaration a name used at the top level of a file stands for, or the module it names
 * @property {(tables: Map<string, object>, file: string, name: string) => object|null} [resolveExport] with scope
 *   'exports', the declaration a name a file exports stands for, or the module it names
 * @property {(node: object) => LiteralShape|null} literalShape the fields a literal object, dictionary, initializer or
 *   struct expression sets, given the value or the node that declares it
 * @property {(node: object) => StringPart[]|null} stringParts the parts of a string, template or interpolated string,
 *   or of strings joined together, given the value or the node that declares it, or null when it is not one
 * @property {TypeVocabulary} vocab the language's names for types that wrap or collect others, primitive types and
 *   standard-library I/O
 * @property {(text: string) => number} codeLines lines that hold code rather than blanks or comments, for any text
 * @property {(node: object, text: string) => number} lines how many lines of code a node spans
 */

/**
 * What a flowEvents read takes in. The duplication fingerprint passes neither, so it pays only for pos, kind and what.
 * @typedef {object} FlowEventOptions
 * @property {boolean} [includeIgnored] read code an ignore comment leaves out of the duplication check too
 * @property {boolean} [details] add span, node, type, field and call to the events
 */

/**
 * One definition or use of a local variable. Positions are the offsets the language's own events use, so a use lies
 * in a definition's span when span[0] <= pos < span[1]. Only pos, kind and what feed the duplication fingerprint; the
 * other fields are there only when FlowEventOptions.details is set.
 * @typedef {object} FlowEvent
 * @property {number} pos
 * @property {'def'|'use'} kind
 * @property {string} what where a definition's value comes from, or how a use reads the variable
 * @property {[number, number]} [span] a definition's value expression; every use inside it is an input of the value
 * @property {object} [node] the declaring node of a definition, or the identifier of a use
 * @property {string} [type] a definition's annotated type, as written; in the consistency input, the type its value
 *   evidently has when it has no annotation
 * @property {LiteralShape} [shape] in the consistency input, the fields a definition's literal value sets
 * @property {StringPart[]} [parts] in the consistency input, the parts of a definition's value when it is a string
 * @property {boolean} [unpacked] in the consistency input, whether a loop definition binds a part of each element
 *   through a pattern, like weekStart in `for (const { weekStart } of weeks)` or a in `for a, b in rows`, rather
 *   than the element itself
 * @property {string} [field] the field a read-field or write-field use reads or writes
 * @property {string} [subfield] in the consistency input of JavaScript and TypeScript, the field a read-field use
 *   reads from that field, like body in ctx.request.body
 * @property {boolean} [nullSafe] in the consistency input of JavaScript, TypeScript and C#, whether the use reads a field
 *   or calls a method only when the variable holds a value, like team?.name
 * @property {CallDescriptor & {argIndex: number, keyword?: string}} [call] the call a use is an argument or receiver
 *   of; argIndex is -1 for the receiver
 */

/**
 * What a call is, read from the syntax alone.
 * @typedef {object} CallDescriptor
 * @property {string} name the name called, like "insertOrder", "json.loads" or "BeginTransactionAsync"
 * @property {string|null} receiver the text of the object the method is called on, like "_db.Orders" or "self.repo"
 * @property {string[]} path the dotted or scoped segments of the callee, receiver included, when it is plain names,
 *   like ["tx", "insert"], ["_db", "Orders", "Add"] or ["serde_json", "from_str"]; otherwise just the name
 * @property {{index: number, kind: 'string'|'bool'|'null'|'number', value: string, keyword?: string}[]} literals the
 *   literal arguments, strings without their quotes
 * @property {boolean} awaited whether the call is awaited directly
 * @property {boolean} macro whether the call is a macro invocation
 * @property {boolean} [inPlace] whether the call runs a function written in place, like (function () { ... })(), or
 *   loads a module, like import('./editor'), so it does no I/O of its own
 * @property {boolean} construct whether the call makes a new object of a type: a constructor call written with new,
 *   like new SqlCommand(sql, conn), a call of a class by its name in Python, like requests.Session(), or a Type::new
 *   or Type::default call in Rust
 * @property {string[]} typeArgs the type arguments written on the callee, like ["_", "Order"] for
 *   query_as::<_, Order>
 * @property {number} pos where the call starts, in the language's own offsets
 * @property {number} end where the call ends
 */

/**
 * One piece of a string: literal text, a variable put into it, or any other expression put into it.
 * @typedef {{text: string}|{name: string}|{expr: string}} StringPart
 */

/**
 * The fields a literal object sets, and the plain string value of each field that has one.
 * @typedef {object} LiteralShape
 * @property {string[]} fields
 * @property {Object<string, string>} values
 * @property {Object<string, string>} [refs] in JavaScript and TypeScript, the plain name each field is set to, when it
 *   is one, like ordersReducer in { orders: ordersReducer } or orders in { orders }
 * @property {Object<string, LiteralShape>} [nested] in JavaScript and TypeScript, the shape of each field set to a
 *   literal object of its own
 * @property {Object<string, string>} [flags] in JavaScript and TypeScript, each field set to true or false, as
 *   written, like rejectOnEmpty in { rejectOnEmpty: true }
 */

/**
 * What one argument of a call is.
 * @typedef {object} ArgumentFact
 * @property {number} index
 * @property {string} [keyword] the name a named or keyword argument is passed by
 * @property {string} kind how its value is made, as in a definition's `what`
 * @property {[number, number]} [span] where its value is written; every use inside it is read to make the argument
 * @property {string} [ref] the argument as written when it is plain names, like "order", "views.list" or
 *   "handlers::orders::list_orders"
 * @property {string} [type] its evident type
 * @property {LiteralShape} [shape] the fields it sets when it is a literal object
 * @property {StringPart[]} [parts] its parts when it is a string
 * @property {{spec: string, member: string|null}} [module] when it loads a module in place, in JavaScript and
 *   TypeScript, the module as written and the field read from it, like './routes/orders' for
 *   require('./routes/orders')
 */

/**
 * One call inside a function, and where its result goes.
 * @typedef {object} CallFact
 * @property {CallDescriptor} call
 * @property {[number, number]} top where the call's result starts and ends, awaits, tries and parentheses around it
 *   included, so a definition whose span equals it holds the result
 * @property {ArgumentFact[]} args
 * @property {string} use how the result is used, as for a use of a variable
 * @property {string} [field] the field read from the result, when the result is read from directly
 * @property {{pos: number, end: number, argIndex: number}} [into] the call the result is the receiver (argIndex -1) or
 *   an argument of
 */

/**
 * A record type a file declares: a class, struct, record, interface or object type.
 * @typedef {object} Declaration
 * @property {string} name
 * @property {{name: string, type: string|null, marks: string[], names?: string[]}[]} fields its fields, with the
 *   attributes or decorators on each, and, for a field with no written type that is set by a call, like Python's
 *   id = Column(Integer), the names that call is made with
 * @property {string[]} bases the types it extends or implements, as written
 * @property {string[]} marks the attributes or decorators on it, as written
 * @property {string[]} methods the names of the methods it declares that work on an instance of it; constructors,
 *   static or associated functions and special methods like Python's __str__ are left out
 * @property {Object<string, StringPart[]>} constants the string values it keeps at class level, by name: a const,
 *   static or instance field or a class attribute set to a string where it is declared, or a const of an impl block
 *   for it in the same file in Rust
 * @property {boolean} [enum] whether its values are a fixed set of names, like a Rust enum whose variants carry no
 *   data or a Python Enum subclass, so a value of it is a plain value rather than a record
 * @property {boolean} [typeOnly] whether it is only a type, with no value when the code runs, like a TypeScript
 *   interface or type alias, so a name handed to a call is never it
 * @property {boolean} [madeConstructor] whether the language writes the constructor it runs from what it declares,
 *   setting its fields from what it is given, like the __init__ of a Python @dataclass or the primary constructor of a
 *   C# record or class with a parameter list, so no constructor of a type it extends runs in its place
 * @property {boolean} [constructorUnknown] whether code the adapter cannot read may write the constructor it runs, like
 *   a Python class decorator other than @dataclass or a TypeScript class decorator, so which constructor runs, its own
 *   or one of a type it extends, cannot be told
 * @property {number} start where it starts; in the consistency input, file and line take its place
 */

/**
 * A name a file binds at its top level.
 * @typedef {object} Binding
 * @property {string} name the name as the file uses it
 * @property {string|null} module for an import, the module it comes from: a package as written, like "requests",
 *   "axios" or "sqlx", or a module of the codebase written from the repo root, like "js/server/db" for '../db' or
 *   "app.db" for .db; null for a name the file defines itself
 * @property {string|null} member the name imported from the module, like "query" for { query } or Client for
 *   reqwest::Client; null when the module itself is bound
 * @property {boolean} [default] true for the name the file exports as the module itself, like pool in
 *   `module.exports = pool` or `export default pool`
 * @property {StringPart[]} [parts] for a name the file defines with a string value, like FIND_ORDER in
 *   `const FIND_ORDER = 'SELECT ...'`, the parts of that string
 * @property {string} [type] for a variable the file defines with no string value, in JavaScript, TypeScript and
 *   Python, the type it evidently has, like OrderService for `const service = new OrderService(repo)`
 * @property {string} [from] for a variable the file defines with no string value and no evident type, in
 *   JavaScript, TypeScript and Python, the name the call it is set from starts with, like superagentPromise for
 *   `const superagent = superagentPromise(agent)` or psycopg for `conn = psycopg.connect()`
 * @property {LiteralShape} [shape] for a variable the file defines as a literal object, in JavaScript and TypeScript,
 *   the fields it sets, with or without a type, like those of `const initialState = { items: [], loading: false }`
 *   or `const initialState: OrdersState = { items: [], status: 'idle' }`
 * @property {[number, number]} [at] for a variable the file defines with no string value, in JavaScript, TypeScript
 *   and Python, where the value it is set to is written, so the call it is set from can be found among the file's
 *   calls by where that call's result is
 */

/**
 * What a file's top level says about the names other files reach it by, past its bindings. Each language fills in the
 * parts it has:
 * - JavaScript and TypeScript: imports, ES and CommonJS alike, with the module as written and the name imported
 *   ('default' for a default import, '*' for the module itself); exports, each the local name it exports or the module
 *   and name it re-exports ('*' for a module re-exported as a namespace); stars, the modules re-exported whole;
 *   decls, the top-level declarations, with where the function each one holds starts, or the type of an exported value
 *   whose type is written, like OrderRepo for `module.exports = new OrderRepo()`; members, the functions a
 *   top-level object holds, by where each starts, or the local name it holds. CommonJS imports and exports are marked.
 * - C#: namespaces, the namespaces the file declares, nested ones written in full; usings, the namespaces a plain
 *   using directive brings in; statics, the types a using static directive brings in.
 * - Rust: mods, the modules the file declares at its top level with mod.
 * - Python: imports, those written inside its functions and those of all names (`from m import *`, named *), with
 *   the module and the name imported from it (null for a module imported whole or all names).
 * @typedef {object} ModuleFacts
 * @property {{name: string, module: string, member: string, commonjs?: boolean}[]} [imports]
 * @property {{name: string, local?: string, module?: string, member?: string, commonjs?: boolean}[]} [exports]
 * @property {string[]} [stars]
 * @property {{name: string, start?: number, type?: string}[]} [decls]
 * @property {{owner: string, name: string, start?: number, local?: string}[]} [members]
 * @property {string[]} [namespaces]
 * @property {string[]} [usings]
 * @property {string[]} [globalUsings] the usings a global using directive brings into every file of the project
 * @property {string[]} [statics]
 * @property {string[]} [mods]
 */

/**
 * A language's names for types, used to tell what data a type stands for.
 * @typedef {object} TypeVocabulary
 * @property {Set<string>} wrappers types that wrap one value of the type in their first argument, like Promise or
 *   Option
 * @property {Set<string>} collections types that hold many values of the type in their first argument, like List
 * @property {Set<string>} primitives built-in types that are not records
 * @property {Map<string, string>} stdlibPorts standard-library names that do I/O, by root name, type or path prefix,
 *   with the kind of I/O: http, file, process or net
 * @property {Set<string>} textCalls standard-library names, by root name, type or path prefix, whose calls only build,
 *   format or print text, so a path given to them, like '/tmp' to path.join or '/orders/{}' to format!, is not a URL
 * @property {Set<string>} asyncCalls standard-library and runtime names, by root name, type, module or path prefix,
 *   whose calls only schedule, wait for or combine work, like Promise.all, asyncio.sleep, Task.WhenAll or
 *   tokio::spawn, so awaiting them is no sign of I/O and what they give back is what the work they wait for gave back
 * @property {Set<string>} wrapperCalls names of calls that give back a value the code already holds: that wrap a value
 *   in one of the wrapper types, besides the wrapper types' own names, like Ok and Some in Rust, or that give the
 *   object a method runs on as its parent class, like super() in Python
 * @property {boolean} classValues whether a class name can be passed to a function as a value, like Order in
 *   session.query(Order)
 * @property {Map<string, string>} opNames standard-library and well-known API names, by called name or by dotted or
 *   scoped path, with the canonical operation a call of them does to the data it is given, like MAP for map or Select,
 *   PARSE for JSON.parse or serde_json::from_str, or CRASH for unwrap
 * @property {Set<string>} builtinMethods method names of the language's built-in values, like strings, lists, maps,
 *   promises and options, so a call of one on a value whose type cannot be told is not linked to code of the codebase
 *   by its name
 * @property {boolean} bareFields whether a method reads and writes the fields, and calls the methods, of its class by
 *   their bare names, like _orders or Load() in C#, so a name it does not declare can be a field and a call with no
 *   object written runs on the method's own object
 * @property {boolean} errorValues whether a failure is a value a call gives back, like a Rust Result, rather than an
 *   exception that goes up by itself, so returning what a call gives back hands its failure on
 * @property {Set<string>} memoryTypes the language's own types whose values live in memory, like lists, maps and sets,
 *   so a value of one is never a port
 * @property {Set<string>} textMethods method names of the language's text values that only read or build text, like
 *   startsWith or replace, so a path or URL handed to one, like url.startsWith('https://'), is no place called
 * @property {Set<string>} searchMethods the text methods, and methods of the language's own values, whose first argument
 *   is only looked for, tested against or split by, like the pattern of replace or the value of includes, so what
 *   they give back does not hold that argument
 * @property {Set<string>} continuations method names of the language's built-in async values that hand what the work
 *   gave back to the function they are given, like then on a JavaScript promise
 * @property {Set<string>} cancelTypes the language's own types of a value handed to a call only so the work can be
 *   called off, like a C# CancellationToken or a JavaScript AbortSignal, so a call handed one is handed no data
 */

/**
 * The control and shape facts of one function that its events do not hold. Positions match its events.
 * @typedef {object} FlowFacts
 * @property {{pos: number, end: number, test: [number, number], kind: 'null'|'type'|'value', nulls?: string[],
 *   tests: string[], values: [number, number][], binds: boolean, exits: string|null, conditionalOnParam: number|null,
 *   paramTruthy: boolean|null, node: object}[]} guards conditions, where the condition is written, what it tests
 *   ('null' for a value alone, negated or compared with null, None or undefined, or a check like IsNullOrEmpty or
 *   is_none; 'type' for typeof, instanceof, isinstance or a type pattern; 'value' for anything else), the plain names
 *   one of its single tests checks for presence or null (nulls), the names it reads, the parts of it that are each one value read whole (the whole condition or each element of a tuple),
 *   whether the code goes on with the tested value itself (a match, let-else, if let or `?? throw`) rather than only
 *   reading it in a condition, how the guarded branch leaves
 *   ('throw', 'return', 'break', 'continue' or null), and, when the condition tests one parameter alone, negated, or
 *   compared with a true, false or null literal, the index of that parameter and whether the guarded branch runs when
 *   the parameter is truthy (true) or falsy (false); paramTruthy is null when the guard has no such direction, as in a
 *   Rust match or `if let` on the parameter
 * @property {{start: number, end: number, handles: boolean, catchKind: string, handlers: {type: string|null,
 *   kind: string}[], node: object}[]} tries guarded code and what its handlers do, each one 'empty', 'rethrow',
 *   'return' or 'other' with the error type it catches as written; catchKind is 'none' without a handler, the kind all
 *   handlers share, or 'mixed' when they differ
 * @property {{start: number, end: number, kind: 'transaction', call: CallDescriptor}[]} scopes code run inside a
 *   transaction
 * @property {{pos: number, end: number, what: string, node: object}[]} returns values the function itself returns, from where they
 *   start to where they end, with what kind of value each is, as a definition's what tells (object for a literal
 *   object, call:name for what a call gives back); in the consistency input each has the type, literal shape and string parts of the
 *   returned value in place of its node
 * @property {FlowSite[]} sites the places in the function's code, those inside nested functions included, where the
 *   syntax alone shows what is done to a value
 * @property {CallFact[]} calls every call in the function, those inside nested functions included
 * @property {{name: string, type: string|null, attrs: string[], default: string|null, optional: boolean,
 *   variadic: boolean}[]} params the parameters a caller passes as arguments, so params[i] lines up with a call
 *   descriptor's argIndex i in a method call; optional when a caller may leave it out (one with a default, a
 *   TypeScript optional parameter, any JavaScript parameter), variadic when it takes any number of arguments (a rest
 *   parameter, Python *args or **kwargs, a C# params array)
 * @property {{name: string, type: string|null}|null} receiver the parameter that is the object a method is called on
 *   (Python self or cls, Rust self, a C# extension method's this parameter, a TypeScript this parameter), kept out of
 *   params
 * @property {string[]} attachments the decorators or attributes on the function
 * @property {(CallDescriptor & {argIndex: number, keyword?: string})|null} registration the call the function is
 *   passed to as an argument
 */

/**
 * A place where the syntax alone shows what is done to a value. start and end are where the value in question is
 * written, in the language's own offsets:
 * - object: a literal object, dictionary, struct expression or object initializer, the whole of it
 * - spread: a value spread or merged into another, like ...order, **order, `order with { }` or ..base
 * - slice: a value sliced, like rows in rows[a:b], rows[a..b] or &rows[a..b]; at is where the slice is written, like
 *   [a:b], which comes after the value, so a slice of a comprehension is done after the comprehension's if clause
 * - comprehension: a list, set, dictionary or generator comprehension, the whole of it; filter tells whether it has an
 *   if clause, map whether what it yields is more than the loop variable
 * - ui: an expression put into markup, like {order.id} in JSX; tag and prop name the component and prop it is handed
 *   to when it is an attribute of a component, like OrderList and orders in <OrderList orders={orders} />, with prop
 *   null for a spread of all props
 * - throw: the value thrown or raised
 * - write: the value assigned to a field, member or element; target is the left side as written, like this.orders
 * - member: a read of a member through this or self, like this.orders or self.pending; target is the read as written
 * - field: a field read from the result of a call, awaited or not, like .data in (await http.get(url)).data; target is
 *   the field's name
 * - propagate: a value whose error is handed to the caller, like the call before ? in Rust
 * - swallow: a value whose result is dropped on purpose, like the value of `let _ = ...` in Rust
 * @typedef {{kind: string, start: number, end: number, at?: number, target?: string, filter?: boolean, map?: boolean,
 *   tag?: string, prop?: string|null}} FlowSite
 */

/**
 * The data-flow fingerprint: for every local variable, where its value came from and the order it is used in.
 * @param {Map<string, {pos: number, kind: string, what: string}[]>} events
 * @returns {Map<string, number>}
 */
function flowFeatures(events) {
  const features = new Map();
  const bump = (key) => features.set(key, (features.get(key) || 0) + 1);
  for (const list of events.values()) {
    if (!list.some((event) => event.kind === 'def')) continue;
    list.sort((a, b) => a.pos - b.pos);
    let source = 'outer';
    let previous = null;
    for (const event of list) {
      if (event.kind === 'def') {
        source = event.what;
        previous = null;
        bump(`from:${source}`);
        continue;
      }
      bump(`${source}>${event.what}`);
      if (previous) bump(`${previous}>>${event.what}`);
      previous = event.what;
    }
  }
  return features;
}

/**
 * The steps a node performs: control flow where it starts, everything else once its inputs are worked out.
 * Steps are normalized for matching; names keep the real function and method names for the report.
 * @param {Language} lang
 * @param {object} root
 * @param {boolean} includeSelf whether the root's own step counts
 * @returns {{steps: string[], names: string[]}}
 */
function stepsOf(lang, root, includeSelf = false) {
  const steps = [];
  const names = [];
  const visit = (node) => {
    const step = lang.stepOf(node);
    const first = step && CONTROL_STEPS.has(step);
    if (first) {
      steps.push(step);
      names.push(lang.stepName(node, step));
    }
    for (const child of lang.all(node)) visit(child);
    if (step && !first) {
      steps.push(step);
      names.push(lang.stepName(node, step));
    }
  };
  if (includeSelf) visit(root);
  else for (const child of lang.all(root)) visit(child);
  return { steps, names };
}

/**
 * Two- and three-step runs of a step list, counted.
 * @param {string[]} steps
 * @returns {Map<string, number>}
 */
function stepRuns(steps) {
  const runs = new Map();
  for (let i = 0; i < steps.length; i += 1) {
    for (const size of [2, 3]) {
      if (i + size > steps.length) continue;
      const key = steps.slice(i, i + size).join('>');
      runs.set(key, (runs.get(key) || 0) + 1);
    }
  }
  return runs;
}

/**
 * Gives every node under root an interned id for its normalized subtree, and its size in nodes.
 * @param {Language} lang
 * @param {object} root
 * @param {Map<string, number>} intern
 * @param {Map<object, {id: number, size: number}>} shapes filled in place
 * @returns {Map<object, {id: number, size: number}>}
 */
function shapesOf(lang, root, intern, shapes = new Map()) {
  const visit = (node) => {
    let size = 1;
    const ids = [];
    for (const child of lang.children(node)) {
      const result = visit(child);
      size += result.size;
      ids.push(result.id);
    }
    const key = `${lang.label(node)}(${ids.join(',')})`;
    let id = intern.get(key);
    if (id === undefined) {
      id = intern.size;
      intern.set(key, id);
    }
    const result = { id, size };
    shapes.set(node, result);
    return result;
  };
  visit(root);
  return shapes;
}

/**
 * The structural fingerprint: every subtree of the normalized syntax tree, as interned ids.
 * @param {Language} lang
 * @param {object} fn
 * @param {Map<object, {id: number, size: number}>} shapes
 * @param {Map<string, number>} intern
 * @returns {{subtrees: Map<number, number>, indexed: Set<number>, nodes: number}}
 */
function structure(lang, fn, shapes, intern) {
  if (!shapes.has(fn)) shapesOf(lang, fn, intern, shapes);
  const subtrees = new Map();
  const indexed = new Set();
  const visit = (node) => {
    const { id, size } = shapes.get(node);
    if (size >= COUNTED_SUBTREE) subtrees.set(id, (subtrees.get(id) || 0) + 1);
    if (size >= INDEXED_SUBTREE) indexed.add(id);
    for (const child of lang.children(node)) visit(child);
  };
  visit(fn);
  return { subtrees, indexed, nodes: shapes.get(fn).size };
}

/**
 * The ids of every sizable subtree under a node, sorted, so two near-identical statements can be compared.
 * @param {Language} lang
 * @param {object} root
 * @param {Map<object, {id: number, size: number}>} shapes
 * @returns {Int32Array}
 */
function bagOf(lang, root, shapes) {
  const ids = [];
  const visit = (node) => {
    const shape = shapes.get(node);
    if (shape && shape.size >= COUNTED_SUBTREE) ids.push(shape.id);
    for (const child of lang.children(node)) visit(child);
  };
  visit(root);
  return Int32Array.from(ids).sort();
}

/**
 * Turns character offsets into 1-based line numbers.
 * @param {string} text
 * @returns {(pos: number) => number}
 */
function lineIndex(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (pos) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= pos) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * Turns positions of the consistency input into 1-based line numbers. A position that falls after the last code on
 * its line, or on a line with no code, gives the next line that holds code, since JavaScript positions start before
 * the blanks and comments in front of a token. Only arrays are kept, not the text.
 * @param {string} text
 * @param {Uint8Array} flags 1 for each line (1-based) that holds code
 * @returns {(pos: number) => number}
 */
function lineFinder(text, flags) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const codeEnds = new Int32Array(starts.length);
  starts.forEach((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] - 1 : text.length;
    codeEnds[index] = flags[index + 1] ? start + text.slice(start, end).trimEnd().length : -1;
  });
  const lineStarts = Int32Array.from(starts);
  return (pos) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid] <= pos) low = mid;
      else high = mid - 1;
    }
    let line = low;
    while (line < lineStarts.length - 1 && (codeEnds[line] === -1 || pos >= codeEnds[line])) line += 1;
    return line + 1;
  };
}

/**
 * Whether a node is or holds a function the check reads, or, with a test given, a function that test accepts.
 * @param {Language} lang
 * @param {object} node
 * @param {(node: object) => boolean} [test] which functions count, the ones the duplication check reads by default
 * @returns {boolean}
 */
function holdsFunction(lang, node, test = lang.isFunction) {
  return test(node) || lang.all(node).some((child) => holdsFunction(lang, child, test));
}

/**
 * The first node, outermost, that starts at or after pos and is not a comment or blank, like the whitespace
 * between JSX elements. Bodies that start where their first statement starts, like Python blocks, are looked into
 * instead.
 * @param {Language} lang
 * @param {object} node
 * @param {number} pos
 * @param {(node: object) => boolean} skipped comments and blank nodes
 * @returns {object|null}
 */
function nodeAfter(lang, node, pos, skipped) {
  for (const child of lang.tree(node)) {
    if (lang.end(child) <= pos || skipped(child)) continue;
    if (lang.start(child) >= pos && !lang.containers.has(lang.kind(child))) return child;
    const hit = nodeAfter(lang, child, pos, skipped);
    if (hit) return hit;
  }
  return null;
}

/**
 * Whether only decorators, attributes and comments of a node come before a position.
 * @param {Language} lang
 * @param {object} node
 * @param {number} pos
 * @param {Set<number>} commentStarts
 * @returns {boolean}
 */
function onlyAttachmentsBefore(lang, node, pos, commentStarts) {
  const before = lang.tree(node).filter((child) => lang.end(child) <= pos && !commentStarts.has(lang.start(child)));
  return before.length > 0 && before.every((child) => lang.attachments.has(lang.kind(child)));
}

/**
 * The function the check reads whose first line is a given line, not counting the decorators and attributes above
 * it. When more than one starts on the line, the last one, whose body the end of the line opens.
 * @param {Language} lang
 * @param {object} node
 * @param {number} line
 * @param {number} lineStart offset where the line starts
 * @param {(pos: number) => number} lineOf
 * @param {Set<number>} commentStarts
 * @param {(node: object) => boolean} [test] which functions count, the ones the duplication check reads by default
 * @returns {object|null}
 */
function functionOnLine(lang, node, line, lineStart, lineOf, commentStarts, test = lang.isFunction) {
  let found = null;
  const visit = (current) => {
    for (const child of lang.all(current)) {
      if (lineOf(lang.start(child)) > line || lineOf(lang.end(child)) < line) continue;
      if (test(child) && (lineOf(lang.start(child)) === line || onlyAttachmentsBefore(lang, child, lineStart, commentStarts))) {
        if (!found || lang.start(child) > lang.start(found)) found = child;
      }
      visit(child);
    }
  };
  visit(node);
  return found;
}

/**
 * The declaration a comment sits inside of when only its decorators or attributes come before the comment, like a
 * comment between a method's decorators and its name. Otherwise the node itself, when it holds a function on its
 * own. Never the whole file.
 * @param {Language} lang
 * @param {object} node the first node after the comment
 * @param {number} pos where the comment starts
 * @param {Set<number>} commentStarts
 * @returns {object}
 */
function declarationOf(lang, node, pos, commentStarts) {
  if (holdsFunction(lang, node)) return node;
  let current = node;
  for (let parent = current.parent; parent && parent.parent && lang.start(parent) < pos; parent = parent.parent) {
    if (!onlyAttachmentsBefore(lang, parent, pos, commentStarts)) break;
    current = parent;
  }
  return current;
}

/**
 * The first of the decorators and attributes that stand in front of a declaration as separate nodes, like Rust
 * attributes, or the declaration itself when there are none.
 * @param {Language} lang
 * @param {object} node
 * @param {Set<number>} commentStarts
 * @returns {object}
 */
function firstAttachment(lang, node, commentStarts) {
  const siblings = node.parent ? lang.tree(node.parent).filter((child) => !commentStarts.has(lang.start(child))) : [];
  let first = node;
  for (let index = siblings.indexOf(node) - 1; index >= 0 && lang.attachments.has(lang.kind(siblings[index])); index -= 1) first = siblings[index];
  return first;
}

/**
 * The checks an ignore comment covers and the reason written after it.
 * @typedef {object} IgnoreScope
 * @property {boolean} duplication
 * @property {boolean} consistency
 * @property {string|null} reason the text after the marker, for the consistency check to show
 */

/**
 * What an ignore comment says: whether it covers the whole file, the checks it covers (a plain marker covers both,
 * dry-check-ignore-duplication and dry-check-ignore-consistency one each, and the same with -file), and the reason
 * written after the marker; null for any other comment.
 * @param {string} text the comment as written
 * @returns {(IgnoreScope & {file: boolean})|null}
 */
function markerOf(text) {
  const match = IGNORE.exec(text);
  if (!match) return null;
  const [, , file, scope, rest] = match;
  const reason = rest.replace(/\*\/\s*$/, '').replace(/^\s*\*+/gm, ' ').replace(/\s+/g, ' ').replace(/^[\s:\-–—]+/, '').trim();
  return { file: Boolean(file), duplication: scope !== 'consistency', consistency: scope !== 'duplication', reason: reason || null };
}

/**
 * Flags a node and everything inside it with the checks that leave it out, added to any it already has, so each
 * check's walk skips what that check leaves out. The first consistency reason given is kept.
 * @param {Language} lang
 * @param {object} node
 * @param {IgnoreScope} scope
 */
function hide(lang, node, scope) {
  const flags = node.dryCheckIgnored || { duplication: false, consistency: false, reason: null };
  node.dryCheckIgnored = {
    duplication: flags.duplication || scope.duplication,
    consistency: flags.consistency || scope.consistency,
    reason: flags.consistency ? flags.reason : scope.consistency ? scope.reason : null,
  };
  for (const child of lang.tree(node)) hide(lang, child, scope);
}

/**
 * Whether a node is already left out of every check a scope covers.
 * @param {object} node
 * @param {IgnoreScope} scope
 * @returns {boolean}
 */
function covers(node, scope) {
  const flags = node.dryCheckIgnored;
  return Boolean(flags) && (!scope.duplication || flags.duplication) && (!scope.consistency || flags.consistency);
}

/**
 * The call a node is part of the callee of, like the route call `.route("/x", get(h))` for the `.route` a comment is
 * written in front of inside a chain: climbing from the node, the first call reached from its callee side; null when a
 * call is reached from one of its arguments or a function comes first.
 * @param {Language} lang
 * @param {object} node
 * @returns {object|null}
 */
function calleeCall(lang, node) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (lang.callable(parent)) return null;
    if (lang.callFact(parent)) return lang.start(child) === lang.start(parent) ? parent : null;
  }
  return null;
}

/**
 * What the ignore comments of a file cover. A comment on its own line covers the declaration right below it, with
 * only comments, decorators and attributes between, when that declaration holds a function. A comment at the end of
 * a line covers the function that starts on that line. A JSX comment in braces alone on its line counts as being on
 * its own line. Covered nodes are flagged with the checks that leave them out, so each check's walk can skip them.
 * For the consistency check, a comment also covers a function only that check reads, like a forwarding or wiring
 * function, and flags it for that check alone. A comment that covers no function covers the code right below it instead, like a record
 * declaration or a statement that registers a route, or, inside a chain, the call it is written in front of, and a
 * comment at the end of a line the code on that line; the consistency ranges list what each comment covers, with its
 * reason. Comments that cover only the consistency check are read only when it runs.
 * @param {Language} lang
 * @param {object} root
 * @param {string} text
 * @param {(pos: number) => number} lineOf
 * @param {boolean} consistency whether the consistency check runs
 * @returns {{file: boolean, nodes: object[][], ranges: [number, number][], consistency: {start: number, end: number,
 *   reason: string|null}[]}} file is true when the duplication check leaves the whole file out; each entry of nodes is
 *   a declaration the duplication check leaves out, with the attributes in front of it, and ranges are its lines
 */
function ignored(lang, root, text, lineOf, consistency) {
  const none = { file: false, nodes: [], ranges: [], consistency: [] };
  if (!text.includes('dry-check-ignore')) return none;
  const comments = lang.comments(root, text);
  const marked = comments.map((comment) => ({ ...comment, marker: markerOf(text.slice(comment.start, comment.end)) })).filter((comment) => comment.marker);
  const fileMarkers = marked.filter((comment) => comment.marker.file).map((comment) => comment.marker);
  const fileReason = fileMarkers.find((marker) => marker.consistency);
  const fileScope = { duplication: fileMarkers.some((marker) => marker.duplication), consistency: consistency && Boolean(fileReason), reason: fileReason ? fileReason.reason : null };
  if (fileScope.duplication && !consistency) return { ...none, file: true };
  if (fileScope.duplication || fileScope.consistency) hide(lang, root, fileScope);
  const covered = fileScope.consistency ? [{ start: 0, end: Infinity, reason: fileScope.reason }] : [];
  const commentStarts = new Set(comments.map((comment) => comment.start));
  let code = '';
  let at = 0;
  for (const comment of [...comments].sort((x, y) => x.start - y.start)) {
    code += text.slice(at, comment.start) + text.slice(comment.start, comment.end).replace(/[^\n]/g, ' ');
    at = comment.end;
  }
  code += text.slice(at);
  const blank = (from, to) => !code.slice(from, to).trim();
  const skipped = (node) => commentStarts.has(lang.start(node)) || blank(lang.start(node), lang.end(node));
  const nodes = [];
  const ranges = [];
  for (const comment of marked.filter((item) => !item.marker.file)) {
    let scope = { duplication: comment.marker.duplication, consistency: consistency && comment.marker.consistency, reason: comment.marker.reason };
    if (!scope.duplication && !scope.consistency) continue;
    const consistencyOnly = { ...scope, duplication: false };
    const lineStart = code.lastIndexOf('\n', comment.start - 1) + 1;
    const lineEnd = code.indexOf('\n', comment.end) === -1 ? code.length : code.indexOf('\n', comment.end);
    const wrapped = /^\s*\{\s*$/.test(code.slice(lineStart, comment.start)) && /^\s*\}\s*$/.test(code.slice(comment.end, lineEnd));
    let target = null;
    let from = null;
    let span = null;
    if (!wrapped && !blank(lineStart, comment.start)) {
      target = functionOnLine(lang, root, lineOf(comment.start), lineStart, lineOf, commentStarts);
      if (!target && scope.consistency) {
        target = functionOnLine(lang, root, lineOf(comment.start), lineStart, lineOf, commentStarts, lang.callable);
        if (target) scope = consistencyOnly;
      }
      if (!target) span = [lineStart, comment.start];
    } else {
      let pos = wrapped ? lineEnd : comment.end;
      let next = nodeAfter(lang, root, pos, skipped);
      while (next && blank(pos, lang.start(next)) && lang.attachments.has(lang.kind(next))) {
        from = from || next;
        pos = lang.end(next);
        next = nodeAfter(lang, root, pos, skipped);
      }
      if (next && blank(pos, lang.start(next))) {
        const declaration = declarationOf(lang, next, comment.start, commentStarts);
        const read = holdsFunction(lang, declaration);
        const callableOnly = !read && scope.consistency && holdsFunction(lang, declaration, lang.callable);
        if (callableOnly) scope = consistencyOnly;
        if (read || callableOnly) {
          target = declaration;
          if (declaration !== next) from = null;
        } else if (scope.consistency) {
          const call = calleeCall(lang, next);
          span = call ? [lang.start(next), lang.end(call)] : [lang.start(from || declaration), lang.end(declaration)];
        }
      } else if (next && scope.consistency && /^[\s.?]+$/.test(code.slice(pos, lang.start(next)))) {
        const call = calleeCall(lang, next);
        if (call) span = [lang.start(next), lang.end(call)];
      }
    }
    if (!target) {
      if (scope.consistency && span) covered.push({ start: span[0], end: span[1], reason: scope.reason });
      continue;
    }
    if (covers(target, scope)) continue;
    const hiddenBefore = Boolean(target.dryCheckIgnored && target.dryCheckIgnored.duplication);
    from = firstAttachment(lang, from || target, commentStarts);
    const parts = [];
    for (let node = from; node && node !== target; node = nodeAfter(lang, root, lang.end(node), skipped)) parts.push(node);
    parts.push(target);
    parts.forEach((part) => hide(lang, part, scope));
    if (scope.consistency) covered.push({ start: lang.start(from), end: lang.end(target), reason: scope.reason });
    if (!scope.duplication || hiddenBefore) continue;
    nodes.push(parts);
    const first = lineOf(lang.start(from));
    const last = lineOf(Math.max(lang.start(target), lang.end(target) - 1));
    const sharedFirst = !blank(code.lastIndexOf('\n', lang.start(from) - 1) + 1, lang.start(from));
    const lastEnd = code.indexOf('\n', lang.end(target));
    const sharedLast = !blank(lang.end(target), lastEnd === -1 ? code.length : lastEnd);
    ranges.push([sharedFirst ? first + 1 : first, sharedLast ? last - 1 : last]);
  }
  return { file: fileScope.duplication, nodes, ranges, consistency: covered };
}

/**
 * The code lines in the parts of a file the check reads, counted the same way as a function's lines. What the
 * language walks past, like Rust test modules at any depth, and ignored code are left out.
 * @param {Language} lang
 * @param {object} root
 * @param {(pos: number) => number} lineOf
 * @param {[number, number][]} ranges ignored lines
 * @param {Uint8Array} flags 1 for each line that holds code
 * @returns {Uint8Array} 1 for each code line that is read, by line number
 */
function readLines(lang, root, lineOf, ranges, flags) {
  const kept = new Uint8Array(flags.length + 1);
  const mark = (node, value) => kept.fill(value, lineOf(lang.start(node)), lineOf(Math.max(lang.start(node), lang.end(node) - 1)) + 1);
  for (const child of lang.all(root)) mark(child, 1);
  const visit = (node) => {
    const read = new Set(lang.all(node));
    for (const child of lang.tree(node)) {
      if (read.has(child)) visit(child);
      else if (!(child.dryCheckIgnored && child.dryCheckIgnored.duplication)) mark(child, 0);
    }
  };
  visit(root);
  for (const [start, end] of ranges) kept.fill(0, start, end + 1);
  return kept.map((value, line) => (value && flags[line] ? 1 : 0));
}

/**
 * Copies of records without their syntax-tree node, so a file's tree can be freed once the file is read.
 * @param {object[]} list
 * @returns {object[]}
 */
function detached(list) {
  return list.map(({ node, ...rest }) => rest);
}

/**
 * A copy of a definition or returned value without its syntax-tree node, with the type, literal shape and string
 * parts of the value it holds, read from the node first, so a SQL text or URL kept in a variable or const can still be
 * read where the variable is used. The type replaces the annotation as written, so a C# `var` gives way to the type of
 * its value. Uses are copied as they are.
 * @param {Language} lang
 * @param {{node?: object, kind?: string, type?: string}} item
 * @returns {object}
 */
function detachedValue(lang, item) {
  const { node, ...rest } = item;
  if (!node || rest.kind === 'use') return rest;
  delete rest.type;
  const type = lang.typeOf(node);
  const shape = lang.literalShape(node);
  const parts = lang.stringParts(node);
  if (type) rest.type = type;
  if (shape) rest.shape = shape;
  if (parts) rest.parts = parts;
  return rest;
}

/**
 * The consistency input of one function with a body, including wiring, forwarding and ignored ones, so data can be
 * followed through them. Events and facts are kept without their syntax-tree nodes; definitions and returned values
 * keep the type and literal shape read from them. ignored tells whether an ignore comment leaves the function out of
 * the consistency check, and ignoreReason is the reason written after that comment.
 * @param {Language} lang
 * @param {object} node
 * @param {string} file repo-relative path
 * @param {string} name qualified name
 * @param {number} count how many functions of this file so far have this name, this one included
 * @param {(pos: number) => number} lineOf
 * @returns {{key: string, name: string, file: string, start: number, startLine: number, endLine: number,
 *   ignored: boolean, ignoreReason: string|null, attachments: string[], params: FlowFacts['params'],
 *   returnType: string|null, events: Map<string, FlowEvent[]>, calls: CallFact[], facts: FlowFacts}} start is where
 *   the function starts, in the language's own offsets, as ModuleFacts give it
 */
function flowFunction(lang, node, file, name, count, lineOf) {
  const facts = lang.flowFacts(node);
  const events = lang.flowEvents(node, { includeIgnored: true, details: true });
  const flags = node.dryCheckIgnored;
  return {
    key: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
    name,
    file,
    start: lang.start(node),
    startLine: lineOf(lang.start(node)),
    endLine: lineOf(lang.end(node)),
    ignored: Boolean(flags && flags.consistency),
    ignoreReason: flags && flags.consistency ? flags.reason : null,
    attachments: facts.attachments,
    params: facts.params,
    returnType: lang.typeOf(node),
    events: new Map([...events].map(([variable, list]) => [variable, list.map((event) => detachedValue(lang, event))])),
    calls: facts.calls,
    facts: { ...facts, guards: detached(facts.guards), tries: detached(facts.tries), returns: facts.returns.map((item) => detachedValue(lang, item)) },
  };
}

/**
 * The record types a file declares, with the file and line in place of the start offset. One that starts in code an
 * ignore comment leaves out of the consistency check is marked ignored, with that comment's reason.
 * @param {Language} lang
 * @param {object} root
 * @param {string} file repo-relative path
 * @param {(pos: number) => number} lineOf
 * @param {{start: number, end: number, reason: string|null}[]} covered what ignore comments leave out of the
 *   consistency check
 * @returns {object[]}
 */
function fileDeclarations(lang, root, file, lineOf, covered) {
  return lang.declarations(root).map(({ start, ...rest }) => {
    const range = covered.find((item) => item.start <= start && start < item.end);
    return { ...rest, file, line: lineOf(start), ...(range ? { ignored: true, ignoreReason: range.reason } : {}) };
  });
}

/**
 * Parses one file and fingerprints every function in it, plus every row of items that can be lined up, and, when
 * the consistency check is asked for, reads its consistency input in the same pass. Code covered by an ignore comment
 * is left out of the fingerprints, rows and line counts, but stays in the consistency input, marked ignored when the
 * comment covers the consistency check. A file whose dry-check-ignore-file comment covers the duplication check gives
 * no fingerprints; it is still read for the consistency input when that check runs, and when the comment covers the
 * consistency check too, everything in it is marked ignored there. A file read for the consistency check only, like
 * the script of a Vue component, gives its consistency input and no fingerprints, rows or line counts.
 * @param {Language} lang
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @param {Map<string, number>} intern shared subtree ids
 * @param {{consistency?: boolean, flowOnly?: boolean}} [options] consistency: also read the consistency input;
 *   flowOnly: read only the consistency input
 * @returns {{units: object[], sequences: object[], lines: number, counted: Uint8Array, ignored: boolean,
 *   flow: {file: string, declarations: object[], bindings: Binding[], module: ModuleFacts|null, calls: CallFact[],
 *   functions: object[], ignoredRanges: {start: number, end: number, reason: string|null}[],
 *   lineAt?: (pos: number) => number}|null}} counted holds 1 for each code line that is read, by line number; ignored
 *   is true when the duplication check leaves the whole file out; flow is null unless options.consistency is set, its
 *   calls are those outside any function, like route registrations at the top level of a file, ignoredRanges is the
 *   code ignore comments leave out of the consistency check, with each comment's reason, and lineAt turns a position
 *   of its events and facts into a line number
 */
function fingerprint(lang, file, text, intern, options = {}) {
  const consistency = Boolean(options.consistency || options.flowOnly);
  const fingerprints = !options.flowOnly;
  const root = lang.parse(file, text);
  const lineOf = lineIndex(text);
  const skip = ignored(lang, root, text, lineOf, consistency);
  if (skip.file && !consistency) return { units: [], sequences: [], lines: 0, counted: new Uint8Array(0), ignored: true, flow: null };
  const flags = lang.codeLineFlags(root, text);
  const read = (node) => fingerprints && !skip.file && !(node.dryCheckIgnored && node.dryCheckIgnored.duplication);
  const view = { ...lang, all: (node) => lang.all(node).filter(read), children: (node) => lang.children(node).filter(read) };
  const holds = (outer, inner) => outer !== inner && lang.start(outer) <= lang.start(inner) && lang.end(inner) <= lang.end(outer);
  const linesOf = (node) => {
    const hidden = new Set();
    skip.nodes.forEach((parts, index) => {
      if (!parts.every((part) => holds(node, part))) return;
      for (let line = skip.ranges[index][0]; line <= skip.ranges[index][1]; line += 1) if (flags[line]) hidden.add(line);
    });
    return lang.lines(node, text) - hidden.size;
  };
  const shapes = skip.file || !fingerprints ? null : shapesOf(view, root, intern);
  const units = [];
  const sequences = [];
  const seen = new Map();
  const flowSeen = new Map();
  const functions = [];
  const topCalls = [];
  const visit = (node, owner, top) => {
    const callable = consistency && lang.callable(node);
    if (callable) {
      const name = lang.qualifiedName(node);
      const count = (flowSeen.get(name) || 0) + 1;
      flowSeen.set(name, count);
      functions.push(flowFunction(lang, node, file, name, count, lineOf));
    }
    const fact = consistency && top && !callable ? lang.callFact(node) : null;
    if (fact) topCalls.push(fact);
    const inside = top && !callable;
    if (!read(node)) {
      for (const child of lang.all(node)) visit(child, owner, inside);
      return;
    }
    const run = view.runOf(node);
    let items = [];
    for (const item of run && run.length > 1 ? [...run, null] : []) {
      if (item && read(item)) {
        if (shapes.has(item)) items.push(item);
        continue;
      }
      if (items.length > 1) {
        sequences.push({
          file,
          owner,
          items: items.map((part) => {
            const { steps, names } = stepsOf(view, part, true);
            const { id, size } = shapes.get(part);
            return { id, kind: lang.kind(part), nodes: size, bag: size >= MIN_BAG_NODES ? bagOf(view, part, shapes) : null, start: lineOf(lang.start(part)), end: lineOf(lang.end(part)), lines: linesOf(part), steps, names };
          }),
        });
      }
      items = [];
    }
    let inner = owner;
    if (lang.isFunction(node)) {
      const start = lang.start(node);
      const end = lang.end(node);
      const name = lang.qualifiedName(node);
      inner = name;
      const count = (seen.get(name) || 0) + 1;
      seen.set(name, count);
      const shape = structure(view, node, shapes, intern);
      const { steps, names } = stepsOf(view, node);
      units.push({
        id: `${file}::${name}${count > 1 ? `#${count}` : ''}`,
        file,
        name,
        startLine: lineOf(start),
        endLine: lineOf(end),
        lines: linesOf(node),
        nodes: shape.nodes,
        subtrees: shape.subtrees,
        indexed: shape.indexed,
        flow: flowFeatures(lang.flowEvents(node)),
        steps,
        stepNames: names,
        runs: stepRuns(steps),
      });
    }
    for (const child of (consistency ? lang : view).all(node)) visit(child, inner, inside);
  };
  visit(root, '(top level)', true);
  const counted = skip.file || !fingerprints ? new Uint8Array(0) : readLines(view, root, lineOf, skip.ranges, flags);
  const flow = consistency ? { file, declarations: fileDeclarations(lang, root, file, lineOf, skip.consistency), bindings: lang.bindings(root, file), module: lang.imports(root, file), calls: topCalls, functions, ignoredRanges: skip.consistency, lineAt: lineFinder(text, flags) } : null;
  return { units, sequences, lines: counted.reduce((sum, value) => sum + value, 0), counted, ignored: skip.file, flow };
}

module.exports = { fingerprint, TRANSACTION_CALL };
