# dry-check

Good code is DRY and consistent. dry-check runs two checks that pull against each other. **Duplication** asks "is
this written more than once?" and scores how much of the code is near-copies of other code. **Consistency** asks "is
data of the same kind handled the same way every time?": it follows each piece of data from where it enters to where
it leaves, compares flows of the same kind, and lists the ones that are handled differently from the usual way. Each
check blocks the cheap way to pass the other, so the only way to pass both is one shared path, used every time.

It reads JavaScript, TypeScript (including JSX), Python, C# and Rust, so a .NET or Python API with a React front end is
checked as one codebase. It can compare your branch with the branch it will merge into, or check the whole codebase
on its own.

## Install

```
npm install --global dry-detector
```

Or add it to a project's dev dependencies and run it with `npx dry-check`:

```
npm install --save-dev dry-detector
```

JavaScript and TypeScript need Node 14.17 or newer. C#, Python and Rust need Node 18 or newer; on an older Node, a repo
with C#, Python or Rust files stops with a message saying so.

## Run it

From anywhere inside a git repo:

```
dry-check                        # compare this branch with develop, both checks
dry-check main                   # compare with another branch
dry-check --all                  # check the whole codebase, no comparison
dry-check --only duplication     # run one check only: duplication or consistency
dry-check --json                 # machine-readable output
dry-check --flows                # list every data flow, group and usual way (for checking how flows are read)
```

Each run prints both numbers side by side, never blended:

```
Duplication:   3.12% of 41220 code lines   limit: 5% (passed)
Inconsistency: 0.40% of 625 compared data flows (88% of flows resolved)   limit: 3% (passed)
```

The duplication is the percent of code lines that are near-copies. The inconsistency is the percent of compared data
flows that differ from the usual way of their group in a way that counts. The resolved share says how many flows could
be followed all the way, so a clean result is not trusted more than it should be. When no group is large enough to
judge, the line says so.

`--all` lists every group of near-duplicate functions, biggest savings first, then every consistency finding. Run it on
develop to find the places most worth fixing.

## Two checks that keep each other honest

- **Copying to look consistent fails duplication.** Three handlers skip validation, so a team pastes the 12-line check
  from `CustomersController` into each one. The consistency findings go away, but duplication finds three new
  near-copies, and in a branch comparison the duplication got worse. Every consistency finding names the function the
  usual flows use for the step, like "usually CustomerValidator.ValidateAsync", so the fix it points to is to call
  that function, which passes both checks.
- **Merging to look DRY fails consistency.** A team folds five save handlers into `saveEntity(table, body, validate)`.
  Duplication drops. The consistency check follows data through the shared function, so the five flows now carry
  exactly the steps it does. If it validates only when `validate` is true and some callers pass `false`, those
  callers get a `conditional-step` finding.
- **Copies that drift are where the checks meet.** Two near-copies where one lost a step, like `createCreditNote`
  that no longer validates while `createInvoice` does, are a `drifted-copy` finding, listed in both reports and tied to
  the duplication group: share the code once and keep the step in it.
- **Consistent but copied.** When the usual step of a group is done by several hand-written near-copies, both reports
  say "consistent but copied: extract the shared handling".
- **Alike by design.** Duplication groups whose members all follow the usual way of a consistency group are tagged
  "matches the usual handling", so look-alike thin handlers are easy to tell from real copies.

## Duplication

### What it looks at

Every function, method, arrow function, lambda and callback gets three fingerprints. None of them depend on names,
string values, formatting or types, so a TypeScript copy of a JavaScript function with every variable renamed still
matches, and so does a C# method copied into another service with its types changed.

- **Structure:** the shape of the syntax tree with names, literal values and type annotations removed.
- **Data flow:** for each local variable, where its value came from (a parameter, an awaited call, a `.filter()`, an
  object literal...) and what is done with it afterwards (read a field, passed to `.map()`, returned...).
- **Step order:** the sequence of operations the function performs, like `filter → map → reduce → build object →
  return`.

Well-known operations keep their names in the fingerprints, because they describe what is done to the data: `map`,
`filter`, `Object.keys` and React hooks in JavaScript; `len`, `sorted`, `json.loads` and dict and list methods in
Python; LINQ (`Where`, `Select`, `FirstOrDefaultAsync`...), Entity Framework, `string.Join` and the like in C#;
iterator adapters, `Option` and `Result` methods and `serde_json` in Rust. Comprehensions in Python count as their own
kind of step. Everything else is treated as interchangeable. JSX tag and prop names are kept too, so
`<TextField label=...>` and `<Select options=...>` don't count as the same markup, while their values are ignored.

### How it compares

The three fingerprints are blended into one similarity from 0% to 100%. Functions at or above `--threshold` match.

Copies often aren't whole functions: a pasted table inside two different components, or the same ten lines in the
middle of two handlers. So every row of things is also compared: the statements of a block or file, the clauses of a
switch, the members of a class or object literal (a dict in Python, an object or collection initializer in C#), and
the props and children of a JSX element. Each item is normalized the same way, and two
rows are lined up item by item, allowing some items to differ or be missing on one side. A stretch is a copied block
when it is at least `--min-lines` long and at least `--threshold` of its lines line up. A block inside a bigger match
isn't reported again.

Some code looks alike by design and can't be shared, so it isn't compared:

- constructors that only store what they're given, like the dependency-injection constructors of C# services, Python
  `__init__` methods that only set attributes, and Rust functions that only forward to another
- members that only declare data, like C# auto-properties (`{ get; set; }`) and fields with no starting value or a
  literal one
- module- and class-level constants in Python, like `CATEGORY = "Billing"` or a list of column names

In C#, Python and Rust a line counts as code only when it holds something besides a string or comment, so a long SQL
query or docstring doesn't make a function look bigger; Rust lines are counted the way rustfmt would lay them out.
JavaScript and TypeScript count every line that isn't blank or a comment.

### What gets reported

`--all` lists every group of near-duplicate functions and copied blocks. Each group shows the function to keep (the
longest one not already counted), how alike the others are to it, the steps they share, and roughly how many lines
sharing them would save.

### The score

In each group the longest function is kept, unless it is already counted as part of a bigger copy, and every other
member adds its code lines, multiplied by how alike it is, to the score. Copied blocks are grouped the same way.
Bigger groups are counted first, and each code line counts only once: a line already counted adds only how much more
alike its new copy is. Copies inside the kept place are part of the original. So the score is roughly "lines of code
that are near-copies of other code" and can never be more than the code lines read. Lower is drier.

The duplication is the score as a percent of the code lines read, to two decimals. Skipped files, ignored code and, in
Rust, test modules are left out. `--max-duplication` compares with this number.

## Consistency

The core of the consistency check knows no framework. It works from the parse tree, from how data moves inside and
between functions, and from evidence in the code: awaited calls, URL and SQL text, type arguments, functions bound to
route strings. Framework names live only in optional recognizers (see below), which add confidence or names and never
add a rule.

### How data moves

A flow is one value followed from where it enters, through what is done to it, to where it leaves:

| Part | Kinds |
| --- | --- |
| Where it enters (source) | outside input of an entry function: `external.body`, `external.query`, `external.route`, `external.header`, `external.form`, `external.cli`; a store read (`store.read`); the result of an outgoing call (`net.in`); a file, cache, queue or process read; config (`process.env`, `os.environ`, `Environment.GetEnvironmentVariable`, `std::env::var`); a value the code holds (`held`: a field, a module-level value, component state) |
| What is done to it (operations) | `VALIDATE`, `NULL_GUARD`, `TYPE_CHECK` (counts as validation), `AUTHORIZE`, `PARSE`, `SERIALIZE`, `MAP`, `FILTER`, `SORT`, `PAGINATE`, `AGGREGATE`, `MERGE`, `LOG`, `TRANSACTION`, and the error policy around the call: `HANDLE`, `PROPAGATE`, `CONVERT`, `SWALLOW`, `CRASH` |
| Where it leaves (sink) | a store write (`store.write.create`, `.update`, `.delete`), an outgoing call (`net.out`), a response from an entry function, markup (`ui`), held state, a log, an error, a cache, file or queue write, or a return to the caller |

Operations come from structure first and names last. A guard whose test reads the value and whose branch throws,
raises or returns an error is a validation (a null test is a `NULL_GUARD`). A guard whose branch goes on, like
`if plugin:` with the code that uses `plugin` inside it, or a choice like `service.name if service else None`,
guards the uses written inside it. A test of several parts guards each name one part checks for presence
(`user and user.verify_password(p)` is a null guard of `user`), a check of a field the value was just put in guards
the value (`box.order = order` then `if box.order:`), and a call named like a null guard, such as
`Guard.Against.Null(order)`, is one, as a guess. A transaction call handed a function, written in place or declared by
the name it is handed (`sequelize.transaction(run)`, `conn.transaction(run)`), runs that function in the
transaction. A Rust `match` on a name a `let` binds from a call handles what that call gives back. The error policy
around the call that sends what a write staged, the first later call on the same port, run on the way on from the
write, that reads nothing and is handed nothing but a value that only cancels the work (`session.commit()`,
`SaveChangesAsync(cancellationToken)`), is done to the written data, so `try: session.commit() except: pass` after
`session.delete(team)` swallows the failure of that delete; a second commit or a `close()` after the first commit
sends nothing that delete staged, a call handed anything else (`session.merge(other)`, `MigrateAsync(logger)`,
`sql_query("VACUUM").execute(conn)`) does work of its own, and a commit after a branch that writes and returns is
not run after that write. A field read put into an object, dict,
struct or initializer of another shape is a `MAP`, and so is a value a call makes from a field read, like `url` in
`const url = new URL(body.url).href` put into `{ url }`: it holds only that part of the data. `filter`/`Where`/comprehension `if`/`.filter()`, `sort`/`OrderBy`,
`slice`/`Skip`/`Take`/`LIMIT` and the like come from tables each language already has. A step only a name suggests,
like a call named `validateOrder`, is marked as a guess and never makes a finding that counts.

### How data is identified

What a piece of data is comes from strong evidence: its declared type (unwrapping `Promise`, `Task`, `Option`,
`Result` and the like; a list type means many records), the table a SQL text names, the record type handed to a store
call (`Set<Order>()`, `session.query(Order)`, `query_as::<_, Order>`), the URL of an endpoint (`/orders/{id}`,
`/orders/<int:id>` and `/orders/:id` all read as `/orders/:p`), and the fields a record declares. A literal object
with the same fields as a declared record joins it. A name stem (`OrderDto`, `OrderEntity`, `orders` → `order`) only
joins a flow to data that already has a strong key.

### Where data crosses the edge

A port is an object or function whose calls do not go to code in the codebase. It is I/O when any call on it, in files
of the same language, is awaited, carries a URL or SQL text, is handed a record type of the codebase, is on the
language's standard-library I/O list (`fetch`, `fs`; `open`, `pathlib`, `urllib`, `subprocess`; `File`, `HttpClient`,
`Process`; `std::fs`, `std::net`, `std::process`), or is named in the config `ports`. The class of a port (store, http,
file, process, cache, queue) comes from the strongest evidence most of its calls show. Wrapping a value (`Some(x)`,
`Ok(x)`) and parsing or serializing in memory (`JSON.parse`, `serde_json::from_str`) are never port calls. A port
known only by a name like `repo` or `client` is a guess and never makes a finding that counts. Which way the data goes,
and whether it is one record or many, comes from how the data and the result are used.

### Following data across functions and files

Calls are linked to the function they reach through imports and modules (JavaScript and TypeScript modules with `@/`
and `~/` aliases or a project alias like `@server/` that names a folder or ends a path, the nearest file to the importer
when several end it, names a barrel file exports again (`export { default as User } from './User'`), Python imports, C# fields and constructor parameters typed by an interface with one implementer,
`using` directives, Rust `use` and `mod`), through the type a value evidently has, and, when nothing else tells, by
name and number of arguments (a weak link). Each function's effect on its parameters and its returned value is worked
out once and composed, up to 8 functions deep. A flow that passes a call whose function cannot be told is unresolved:
it is left out of the comparison, not counted as deviating, and lowers the resolved share. A flow linked only by name
never makes a finding that counts.

### Groups and the usual way

Flows with the same source kind, sink kind and number of records form a group, per language and per side: client code
and server code are never compared with each other. The side is told from evidence, not framework names: a function a
route binds, or one that reads the command line, runs on the server; one that puts data into markup or keeps it in a
holder that comes with a setter, like `useState`, runs in the client; every function they call runs on the same side,
and a function reached from both sides belongs to neither. Flows that end only in an error or a log, or that start or
end at a port no call shows the kind of (known only because its calls are awaited), are not grouped, and neither are
flows of a script a tool runs: a function in a file nothing in the codebase loads, like a migration, that is neither an
entry nor puts data into markup. A file counts as loaded when another file imports it, also inside a function (a
command that imports its jobs when it runs) or through an import of all names (`from .v1 import *`), and when it
offers code to files the check does not read, like a package entry point or a component of another format: it exports
a name, or declares a class that extends a class another file of the codebase declares, like a plugin.

A group is judged when it has at least `minGroup` (6) resolved flows from at least `minFunctions` (3) functions in at
least `minFiles` (2) files. An operation that at least `usualShare` (80%) of the group's flows do is part of the usual
way; an order of two usual operations that at least `orderShare` (90%) of the flows doing both follow is the usual
order; an error policy at most `rareShare` (10%) of the flows use, or used by one flow alone, is rare. A flow differs
only when at most the larger of 2 and 20% of its group differ. When two ways each take between 20% and 80% of a group,
the group has no usual way: it is listed once as a split, and no flow is flagged.

A step is asked of a flow only when it is what the step is for: validation of data from outside the process (a request
or what an HTTP call gives back); projection of data that leaves the process (a response or a port write; a count or
a sum counts as projection; a row read and then deleted or updated through the same port does not leave, and neither
does a value put into a record the code got from outside its own making, whose own shape is what leaves: a parameter
or the object the method runs on (`this`, `self`), a port read, or what a function of the codebase gives back when its
own returned value is one of these, a parameter counting only when the call hands it one, or a value made from one
of these: a field, an element, what a call whose function cannot be told gives back when it is made on data
(`await res.json()` on a port read, `article.copy()` on a parameter typed as a record the codebase declares,
`rows[0].me()`) and is handed no record made fresh that it may give back instead (not the seed of
`rows.reduce((acc, r) => acc, {})` or `Aggregate(new TeamDto(), ...)`, nor what the function handed to
`rows.map((r) => ({ id: r.id }))` builds), and the first parameter of a callback when the value the callback runs on is
data and the call is handed no fresh record besides it (`rows.filter((t) => ...)` on a port read, but not on a literal
array or a list a module sets, and not the accumulator of `reduce`, `fold` or `Aggregate` started from a fresh seed; for
a function bound to a name, what every call of it hands). Data here is a port read, request data (`req.body`, not
`req.app`), a parameter typed as a record the codebase declares, or one with no type that is used for more than calls on
it; a method out of view on a service, mapper, builder or request object handed in (`mapper.envelope()`,
`req.app.get("template")`, `builder.build()`) gives back a fresh value. Anything made fresh is an envelope, and the data nested in it still owes its projection: a literal, a constructor call of any class
(`new Envelope()`, Python `Envelope()`, C# `new Envelope()`, Rust `Envelope::new(..)` or a tuple struct
`TeamView(row)`), a call whose function cannot be told made on no such value (`Object.assign({}, base)`), a value a module sets at its top
level (`DEFAULT = Envelope()`), or a helper that only gives back such a value or a fresh value it was handed
(`wrap({})`), or a method called on a fresh value that gives back the object it runs on (`Envelope().me()`,
`DEFAULT.me()`), or a function called with no object written that gives back `this` (only in C#, where such a call runs
on the caller's own object, does it hold what that object holds), so `const out = new Envelope(); out.team = row; res.json(out)` still sends the raw row. A value handed
whole to a constructor is projected only when the class the call makes, found through the file's imports, module paths
or namespaces, using aliases and the namespace written in the call (`new App.Legacy.TeamView(row)`) as the language
reads them (never by its name alone, so a class of the same name in another file does not count), runs constructors
that only read fields of it, like `this.id = row.id`: the function the call names (Rust `TeamView::new`), or the
class's own constructors or the first ones it inherits; a Rust tuple struct called by its name runs none, and a Python
`@dataclass` or a C# type with a parameter list runs the one the language writes, which keeps what it is given, not
one it inherits. A class with any other Python class decorator, or with a TypeScript class decorator, may get its
constructor from code the check cannot read (attrs `@define`), so its constructors are unknown. It is nested
otherwise, also when that class or its constructors cannot be told); a null guard on a read known to give one record, when the flow uses the record itself
(it reads a field or calls a method of it with no guard before, or hands it on as it is), not when it only puts it
into a field of another value or into a new record, where a missing one stays a missing value, and only when the key
it reads by can come from outside the process: a request value, or a parameter of a function no call of the codebase
reaches, like a handler a framework calls, followed up through the callers, or from a value the code holds that is not
the record read. A read finds a record the code already knows, and is not asked for a null guard, only when its key is
that same record: the id of a record a caller holds of the same type (`refresh(session, order.id)` where `order` came
from a read of orders, from a function declared to return an `Order`, or is a parameter typed `Order`), a key a caller
already read the same record by with the same function, or a key an earlier call was handed whose result a guard
around the read tests (`if inactivate(email, incident): get_participant(incident.id, email)`). A field of a held value
used to look up another table is no such key: `get_by_email_and_project(creator.email, project.id)` can find no
individual even though `creator` and `project` are known. Nor is a null guard asked of a read made inside a `try` whose
handler handles the failure. A function handed by name to a call with the arguments it runs with, like
`add_task(update_flow, incident_id=incident.id)`, is called with them and runs as a background task; one handed with no
other arguments, like `app.command("/update")(handle_update)`, is registered and is where work starts; paging of a many-record
read; and error handling in JavaScript, TypeScript, Python and C#, where a failure goes up by itself (in Rust the
compiler makes every caller handle a `Result`). Filtering is compared among the flows of a group that carry the same
data. A null guard, paging or filtering is not asked of a flow that only returns what it read to code out of view,
and missing error handling only of a flow compared where work starts (an entry, a component, or a function nothing
calls that the codebase loads, like a scheduled job or a store action), since a function others call hands its
failures to them; a function reached by its name handed to a call as a string, like a store action another action
dispatches with `dispatch('tags/fetchTypes')`, has a caller. Each step is usual or not among the flows it is asked
of, so a flow it is not asked of neither counts for it nor against it.

A step is not missing when it is done out of view: every resolved caller does it before the call, the type or route
declares it (through a recognizer), the config `assume` covers it for that kind of source (authorization the startup
code does for every request covers every entry), or the flow passes code an ignore comment leaves out.

### The rules

Each rule, and `missing-step` for each step, has a level: `gate` findings count toward the inconsistency and the exit
code, `review` findings are listed but never count, `off` turns the rule off. The defaults come from a calibration on
13 public repos in all four languages, set so that fewer than 1 in 10 findings that count were judged wrong.

| Rule | Default level | What it finds | Example |
| --- | --- | --- | --- |
| `missing-step` | gate for `VALIDATE` of outside input and for `TRANSACTION`; review for every other step | a flow leaves out a step the usual way of its group does | `POST /api/invoices` writes the body with no validation; 14 of 15 other create flows validate first, usually through `CustomerValidator.ValidateAsync` |
| `extra-step` | gate for `CRASH` and `SWALLOW`; review for SQL text | a flow crashes or swallows errors where its group handles or passes them on; reaches the store with SQL text where the group does not | an empty `catch` in one handler where 9 of 10 call `next(error)` |
| `step-order` | gate | two usual steps done in the other order | pages before filtering, where 11 of 12 others filter first |
| `conditional-step` | gate | a shared function does a usual step only under a flag, and a caller passes the literal that turns it off | `saveOrder(req.body, false)` skips the validation `saveOrder` does when its flag is true |
| `drifted-copy` | gate | two near-copies handle the same kind of data, and one does a step the other does not | `createCreditNote` never validates, which its 91% near-copy `createInvoice` does |
| `layer-skip` | review | an entry, a component or a function nothing calls (a job, a store action) makes the port call itself where most such flows of its kind go through another function; those flows must come from enough functions and files to have a usual way of their own | a handler runs `session.query(Order)` where 18 of 20 go through `OrderRepository.save` |
| `edge-handling` | review | calls on one port treat what comes back differently: a crash or a swallowed error, no error handling where work starts while the others handle it, awaited or not, null check, field read like `.data` from an HTTP call, reshaping, failure recorded. A null check, reshaping or parsing is judged one read at a time, among the reads of work of the same kind: answering a request, a background task, a handler or job, or the UI | one HTTP client call swallows errors where 9 of 10 on the same client log and rethrow |
| `same-data-different-route` | review | one table, type or endpoint is read or written by more than one route: through a function of the codebase, or by its own port call on a port, with or without SQL text (which access function, or which key it reads by, is no route of its own) | `orders` is read through `OrderRepository` in 7 places and with raw SQL in one |
| `data-owner` | review | read results of one data identity kept by the function that reads them in a different owner than usual | 6 screens keep `GET /orders` in the Redux store, one in component state |
| `shape-drift` | review | the same data leaves with fields no other flow of it sends, or without fields all others send | a user response that adds `passwordHash` |
| `field-vocabulary` | review | records of one role name the same idea differently: a timestamp, a loading flag, an error, the record's own id, a total count, or the word that ends a time field (`At`, `On`); records with no role suffix are grouped by the last word of their name when at least minGroup share it (`...Meta`, `...Event`); a reference to another record is compared among all records of the language that name it (`BrandId` where the others say `CatalogBrandId`); and among records whose fields are the same, in the same order, but one, that one field when its names share their first word and type (`BuyerUserId` where the sibling events say `BuyerIdentityGuid`) | 12 entities use `CreatedAt`, one uses `DateCreated` |
| `missing-authorization` | review | an entry that writes, or reads one record by id, shows no authorization where its group does: none of its attributes, decorators, registration arguments or parameter types names a check of the caller, and it makes no call that checks the caller: one whose name starts with a word of checking (require, verify, check, ensure, assert, is, authorize, authenticate) and names what it checks: the last word of the rest of its name, up to a preposition, is an auth word (`requireAuth(req)`, `check_permission_for_project(user)`), or, when nothing is left of the name but that word (and `Async`), its object says it (`AuthCheck::default().check(...)`, `jwt.verify(token, key)`, `_authorizationService.AuthorizeAsync(...)`), or, with no object, the name alone (`authorize(user, "update", doc)`); a call to a function of the codebase that makes such a call checks the caller too, whatever it is named (`loadOwner(req)` that calls `requireAuth(req)`), except a call handed nothing that a method of another class makes on its own object, which logs that object in for its own outgoing calls (`this.ensureAuthenticated()` inside an API client's `listRepos`); a helper object's call handed the caller or a policy (`this.checkPermission(user, 'admin')`) and a helper the entry's class inherits (a base controller's `CheckPermission("admin")`) still check the caller; `paymentGateway.authorize(amount)`, `mailer.authenticate(key)`, `GitHub.authenticateAsUser(...)`, `authorizeUrl()`, `isAuthEnabled()`, `authService.hashPassword(pw)`, `jwt.sign(...)`, `OAuthClient.findAll()` and `Guard.Against.Null(x)` check nothing | a `DELETE` action with no `[Authorize]` where 23 of 24 write endpoints have it |
| `split-convention` | review | a group with no usual way, reported once with the tally | 9 bodies validated by a validator class, 7 by inline guards |

With the default level, a finding counts only when its flow starts at outside input, a store, an outgoing call, a
file, a cache, a queue, a process or config (not at a held value or a port whose kind no call shows) and does not end
only in an error or a log; such flows mix unrelated data. A level you set in the config file applies to every flow, so
`"rules": { "layer-skip": "gate" }` makes every layer-skip finding count. After seven calibration rounds (fixes to
how flows are read, the fifth also reading Koa and Sequelize, Vue and Svelte components and C# global usings, the
sixth MediatR handlers, ASP.NET minimal APIs without a route string and utoipa routes, the seventh barrel
re-exports and path aliases several files end with, then the same 13 repos judged
again against the code), no rule other than those the plan gates was right on 90% or more of 10 or more findings, so
every other rule stays review: `edge-handling:NULL_GUARD` (2 of 3 right in the last round; it gated after round 2 and
has been review since round 3), `missing-step:NULL_GUARD` (4 of 4), `missing-step:HANDLE` (2 of 2) and
`extra-step:SQL` (0 of 3). Recall was measured too, on 107 deviations planted by hand in copies of 8 of the repos:
the check finds 14 of them (3 by a finding that counts); most of the rest sit in groups too small to judge, in code a
call whose function cannot be told cuts off, or in forms no rule covers yet. Each step left out of
a read is reported once: a missing null check by `edge-handling` at the function that uses the read, not again by
`missing-step`; a missing projection by `missing-step` where the data leaves, not again by `edge-handling`.

Every finding names its group, the data and the boundary it enters by (like `POST /api/orders` or table `orders`),
the flow as the functions it passes through with the steps done in each, how many flows of its group do it the usual
way, the steps that differ, and up to three examples that do the step, with the function that does it, so the fix is
to reuse that function.

### The inconsistency percent

Eligible flows are the resolved flows of judged groups and the flows of compared near-copy pairs. A deviating flow is
an eligible flow with at least one finding that counts, counted once however many steps it misses. The inconsistency
is deviating ÷ eligible × 100, rounded to two decimals, so the limit is checked against the number shown.
`--max-inconsistency` compares with it.

## Branch comparison

In a branch comparison, the branch side is your working tree, including uncommitted and untracked files. The base side
is the commit where your branch left the base branch (the merge base), so work merged into develop after you branched
doesn't count against you. Both checks read both sides from the same parse.

Duplication lists a function or block when the branch added or changed it and it either matches another function it
didn't match on the base branch, or already matched there and the branch made the pair bigger or more alike. Each
finding shows both places, the similarity and its three parts, and the steps both share.

Consistency works out the usual way of each side on its own. A finding is matched across the two sides by a key
without line numbers (rule, group, data, the function's name or route, step), so moving code does not make it new.

- **New:** a finding of the branch that the base does not have and whose flow passes code the branch added or changed.
- **Fixed:** a finding of the base that is gone on the branch.
- **Usual way shifted:** a group whose usual way differs between the two sides is listed for review. A finding that
  comes only from such a shift is marked so and never counts as new.
- A finding an ignore comment suppresses is never new.

## Limits, CI and exit codes

| Setting | Check | Fails when |
| --- | --- | --- |
| `--max-duplication <percent>` / `maxDuplication` | duplication | the duplication is above it; in a branch comparison also when the branch scores worse than the base |
| `--max-inconsistency <percent>` / `maxInconsistency` | consistency | the inconsistency is above it; in a branch comparison also when the branch adds a new finding that counts in code it added or changed |

Consistency changes the exit code only when a limit is set; with no limit its findings are reported and never fail the
run. Duplication keeps its branch rule (a branch that scores worse fails) with or without a limit. With `--only`, only
that check decides.

| Exit code | Meaning |
| --- | --- |
| 0 | every check that runs passed |
| 1 | a check failed, as above |
| 2 | the check could not run: a bad option or option value, a bad config file, or a base branch that can't be found |

So it can gate a commit hook or a CI step like a linter:

```yaml
- run: npx dry-check --all --max-duplication 5 --max-inconsistency 3
- run: npx dry-check develop --max-inconsistency 3
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `[base-branch]` | `develop` | The branch to compare with |
| `--all` | off | Check the whole codebase instead of comparing with a branch |
| `--only <check>` | both | Run one check only: `duplication` or `consistency` |
| `--flows` | off | List every local data flow, every flow followed across functions, the requests joined to routes the codebase serves, every group with its usual way, and the suppressed findings, with `--json` as JSON |
| `--threshold <0-1>` | `0.8` | How alike two functions must be to count as copies |
| `--min-lines <n>` | `6` | Functions shorter than this many code lines are ignored |
| `--min-group <n>` | `6` | The fewest data flows a group must have to be judged |
| `--usual <0-1>` | `0.8` | The share of a group's flows that makes a step the usual way |
| `--include-tests` | off | Also check test files (see Skipped files) |
| `--no-include-tests` | | Skip test files, even when the config file includes them |
| `--max-duplication <percent>` | none | Fail when more than this percent of the code is near-copies |
| `--max-inconsistency <percent>` | none | Fail when more than this percent of the compared data flows differ from the usual way of their group |
| `--config <file>` | `.drycheckrc.json` | Read options from this file instead of the one at the repo root |
| `--json` | off | Print the result as JSON |
| `-h`, `--help` | | Show the help |

## Config file

Put a `.drycheckrc.json` at the repo root to keep the options with the code:

```json
{
  "maxDuplication": 5,
  "maxInconsistency": 3,
  "threshold": 0.8,
  "minLines": 6,
  "includeTests": false,
  "base": "develop",
  "consistency": {
    "minGroup": 6, "minFunctions": 3, "minFiles": 2, "heuristicMinGroup": 10,
    "usualShare": 0.8, "orderShare": 0.9, "rareShare": 0.1,
    "rules": { "missing-step:MAP": "gate", "layer-skip": "gate", "shape-drift": "off" },
    "assume": { "VALIDATE": ["external"], "AUTHORIZE": ["external"] },
    "ports": ["requests", "Npgsql.NpgsqlConnection", "sqlx::PgPool"],
    "boundaries": { "store.read": ["MyDb.Fetch*"], "store.write": ["MyDb.Store*"], "entry": ["@Endpoint"] },
    "ops": { "VALIDATE": ["assertValidOrder", "Guard.Against*"] },
    "crossLanguage": false,
    "recognizers": ["react-redux", "http-server", "data-access", "schemas"]
  }
}
```

Every key is optional. Options given on the command line override the file. An unknown key or a value of the wrong
type stops the check with exit code 2, inside `consistency` too.

| Key | Meaning |
| --- | --- |
| `maxDuplication`, `maxInconsistency` | limits, as percents from 0 to 100 |
| `threshold`, `minLines`, `includeTests`, `base` | as the options of the same name |
| `consistency.minGroup`, `minFunctions`, `minFiles` | how many flows, functions and files a group needs to be judged |
| `consistency.heuristicMinGroup` | how many flows a group needs before a step only a name suggests is listed for review |
| `consistency.usualShare`, `orderShare`, `rareShare` | the share that makes a step usual, an order usual, and an error policy rare |
| `consistency.rules` | a level (`gate`, `review`, `off`) for a rule, or for a rule and a step, like `missing-step:PAGINATE`, `edge-handling:SWALLOW`, `extra-step:SQL` or `step-order:FILTER>PAGINATE` |
| `consistency.assume` | steps done out of view for a kind of source, like validation by middleware for every request (`external`). When set, it replaces the steps the `http-server` recognizer finds in startup code, so `{}` takes back a global step it assumed by mistake |
| `consistency.ports` | modules or types that are I/O, as written or with their namespace, crate or module path, like `Npgsql.NpgsqlConnection`, `sqlx::PgPool`, `acme.kv` or `psycopg` (which also covers a connection made by `psycopg.connect(...)`); a C# type reached through a `using` directive is matched by its full name |
| `consistency.boundaries` | calls that read (`store.read`) or write (`store.write`) the store, and functions that are entries (`entry`), as globs of a name or receiver and name (`*` matches anything); an entry written as `@Name` matches a decorator or attribute |
| `consistency.ops` | calls that do a step, like an in-house validator |
| `consistency.crossLanguage` | compare flows of different languages in one group |
| `consistency.recognizers` | the optional recognizers to turn on; left out, each turns on when the code shows its signals; `[]` turns them all off |

Matches made through `ports`, `boundaries` and `ops` count as certain.

## Ignoring code

Put a `dry-check-ignore` comment on the line above a function to leave it out. The function and everything inside it
are not compared, not scored and not counted. Decorators, attributes and doc comments can sit between the comment and
the function:

```js
// dry-check-ignore
function generatedLookingButNeeded() { ... }
```

```python
# dry-check-ignore type-ahead search reads the index directly
@app.route("/search")
def search():
    ...
```

The comment covers the declaration directly below it: a function, a method, a statement that holds a callback, or a
class with all its methods. Only blank lines, other comments, decorators and attributes can come between. A comment at
the end of a function's first line, like `function f() { // dry-check-ignore`, covers that function. Ignored code
inside another function is left out of that function too. Put `dry-check-ignore-file` anywhere in a file to leave out
the whole file.

The comment must start with the marker, as with ESLint directives: `// dry-check-ignore`, `/* dry-check-ignore */`,
`/** dry-check-ignore */` and `# dry-check-ignore` work. Text after the marker is the reason. A comment that only
mentions the marker later in its text, and text in a string, do nothing.

| Marker | Covers |
| --- | --- |
| `dry-check-ignore`, `dry-check-ignore-file` | both checks |
| `dry-check-ignore-duplication`, `dry-check-ignore-file-duplication` | duplication only |
| `dry-check-ignore-consistency`, `dry-check-ignore-file-consistency` | consistency only |

For the consistency check, ignored code is still followed, so data that passes through an ignored helper is traced as
before. An ignored function is never reported and never counts toward the usual way of its group, and a flow whose
entry or port call is in an ignored function is left out. A comment that covers the consistency check can also sit
above a record declaration (a class, interface, record, struct or enum), which leaves flows of that type out, above a
statement that registers a route, like `app.get('/search', search)`, or in front of one route call in a chain, like
`.route("/search", get(search))`, which leaves out that entry. The reason is shown with each finding the comment
suppresses, under `suppressed` in `--json` and in `--flows`. Suppressed findings never count.

## Languages

| Language | Entries | Sources | Operations | Sinks | Identities |
| --- | --- | --- | --- | --- | --- |
| JavaScript, TypeScript | functions handed to a call with a route string (`app.get('/x', h)`, `router.post(...)`), decorators with a route string, mount prefixes (`app.use('/api', r)`) | entry parameters and their `body`, `query`, `params`, `headers` reads; awaited calls; `fetch`; `process.env`; component state | guards, `?.` (also in a choice like `a?.id === b.id ? a : c`), `?? throw`, TypeScript `asserts` functions, `try`/`catch`, `.catch()`, `filter`/`map`/`slice`/`sort`, spreads, `JSON.parse` | `res.json(...)`, store and HTTP calls, JSX, state setters | declared types, interfaces, object literal keys, URL templates |
| Python | decorators with a route string (`@app.get("/x")`, `@bp.route`), `path(...)`, router prefixes | typed entry parameters, awaited calls, `requests`, `open`, `os.environ` | `if ... raise`, `assert`, `isinstance`, `try`/`except`, comprehensions with `if`, slices, `with ... transaction` | returns of entries, store and HTTP calls, `raise` | annotations, class fields, dict keys and keyword arguments, `session.query(Model)`, SQL text |
| C# | `[Http*]`/`[Route]` attributes, `MapGet("/x", ...)` and other `Map*` calls | action parameters, `[FromBody]`-style binding, awaited calls, `HttpClient`, `File` | `if ... throw`/`return BadRequest`, `?.`, `?? throw`, `ThrowIfNull`, `try`/`catch`, LINQ chains, `using` transactions | `return Ok(...)`, `DbSet` writes, `SaveChangesAsync`, `HttpClient` calls | declared types, `var` initializers, `DbSet<T>`, records, anonymous objects |
| Rust | `#[get("/x")]`-style attributes, `.route("/x", get(h))`, `.route("/x", web::get().to(h))`, `.nest`/`web::scope` prefixes | extractors (`Json<T>`, `Query<T>`, `Path<T>`), awaited calls, `std::fs`, `std::env::var` | `if`/`match`/`let else` returning `Err`, `?`, `map_err`, `ok_or`, `unwrap`/`expect`/`panic!`, `.ok()`/`let _ =`, iterator adapters, slices | returns of entries, sqlx/diesel calls, `Err(...)` | declared types, structs and enums, struct literals, turbofish and `query_as::<_, T>`, SQL in `query!` |

## Optional recognizers

Five optional recognizers know a few frameworks and libraries by name. They only add confidence or names; they never
add a rule, and with them off the same flows are compared under plain names. Each turns on when the code shows its
signals, like its imports; `"recognizers": []` turns them all off, and a list turns on only the named ones.

| Recognizer | What it adds |
| --- | --- |
| `react-redux` | Names holders `component state` (useState, useReducer) and `redux store <slice>` (what useSelector reads and dispatch is handed, so reading and writing a slice is one holder); reads the initial state of each slice as a record of role slice for field-vocabulary; words functions as components and hooks |
| `http-server` | Reads the request part of an entry parameter from binding names (`[FromQuery]`, `[FromServices]`, `@Body()`, `Query<T>`, `State<T>`, `ValidatedJson<T>`, `Query(20)`, `Depends(...)`, also `Annotated[T, Depends(...)]`), a module-level Flask `request` as request data, the request parts of a Koa context (`ctx.request.body`, `ctx.query`, `ctx.params`, and a field a middleware sets from the request, like `ctx.input.body`, validated when that middleware validates it) and `ctx.body = ...` as the response, ASP.NET `[controller]` and `[action]` tokens, an ASP.NET minimal API call with no route string (`group.MapGet(GetTodos)`) as a route of its group, a Rust handler's utoipa `#[utoipa::path(get, path = "/x")]` attribute as its route, a route a test mocking library binds (MSW, openapi-msw, nock, Mirage) as no route, route prefixes given as keywords or options, and startup code that authorizes or validates every request (an `AuthorizeFilter`, `RequireAuthorization()` on `MapControllers()`, `UseAuthorization()` with a fallback policy that requires something, a NestJS `useGlobalGuards` whose guard checks the caller, a global `ValidationPipe`, FluentValidation's automatic validation, `FastAPI(dependencies=...)`, an Express `use()` of an auth middleware on the app, an axum auth `layer()`), assumed like `assume` unless the config sets `assume` |
| `data-access` | Makes calls of Django managers, SQLAlchemy sessions, aiosql query objects, Prisma, TypeORM, knex, Firebase, Sequelize models, Dapper, Entity Framework Core (also through an interface the codebase's DbContext implements, like `IApplicationDbContext`), sqlx and diesel certain store calls with their tables, records and directions; a TypeORM `create(dto)`, a Firebase `ref(...)`, a Sequelize `scope(...)` or `build(...)` or a diesel column only build something and are no store call. A Sequelize model's calls, static (`Document.findAll`), through `this` in its own methods, or on a record a read gave back (`document.save()`), are one port named by the file that declares the model, however it is imported; a method the model writes over, like its own `findByPk`, is followed as code of the codebase; `findOne` and `findByPk` give one record, and `rejectOnEmpty: true`, like Prisma's `findUniqueOrThrow`, checks for a missing one |
| `messaging` | Links a request sent through MediatR or Mediator (`mediator.Send(new Details.Query(slug))`, `sender.Send(command)`) to the `Handle` method of the class that declares `IRequestHandler<Query, ...>` (or another handler base) for the type sent, so a route's data is followed into its handler; a type written inside another, like `Details.Query`, is handled by a class written inside that one, as the caller's namespaces see it |
| `schemas` | Counts a body the framework checks against its record as validated (a pydantic model in FastAPI, data annotations in an `[ApiController]`, class-validator with a `ValidationPipe`, `#[derive(Validate)]` through a validating extractor); leaves fields marked `[JsonIgnore]`, `#[serde(skip)]` or `@Exclude()` out of a response, which counts as mapped, and so does a FastAPI `response_model` |

## Files read for consistency only

The consistency check also reads two kinds of files the duplication check never reads, so duplication results do not
change:

- **Vue and Svelte components** (`.vue`, `.svelte`): the JavaScript or TypeScript of their `<script>` blocks, at their
  own lines, so a component method's calls into API modules and stores are followed like those of any other function.
  Components in the folders and test paths JavaScript skips are left out. Code at the top level of `<script setup>` is
  not inside a function and starts no flow.
- **C# `GlobalUsings.cs`**: its `global using` directives reach every C# file in its folder and below, like the other
  global usings of a project, so a library imported there, like Entity Framework Core, is seen in every file.

## Skipped files

Anything git ignores, plus generated and third-party code:

- **JavaScript/TypeScript:** `node_modules`, `dist`, `build`, `coverage`, `.next`, `out`, `vendor`, `bin`, `obj`,
  `*.d.ts`, `*.min.js`, `*.bundle.js`, `*.slim.js`, version-numbered library files like `jquery-3.0.0.js`, Visual
  Studio IntelliSense files, and `wwwroot/lib`, `wwwroot/plugins`, `wwwroot/vendor` and `wwwroot/assets`. A script with
  a minified copy beside it (`x.js` next to `x.min.js`) is a library someone checked in, so it is skipped too.
- **C#:** `bin`, `obj`, `packages`, `Migrations`, `TestResults`, and generated files: `*.Designer.cs`, `*.g.cs`,
  `*.g.i.cs`, `*.generated.cs`, `AssemblyInfo.cs` and `GlobalUsings.cs` (which the consistency check still reads, see
  above).
- **Python:** `venv`, `.venv`, `site-packages`, `__pycache__`, `.tox`, `.eggs`, `build`, `dist`, `migrations` and
  `*.pyi` stubs.
- **Rust:** `target`.

Test files and test-support code are skipped unless `--include-tests` is given or the config file sets
`includeTests`:

- **JavaScript/TypeScript:** `*.test.*`, `*.spec.*`, and `__tests__/`, `__mocks__/`, `test/`, `tests/` and `e2e/`
  folders, and a `testing/` folder at the root or right under `src/`.
- **Python:** `test_*.py`, `*_test.py`, `*_tests.py`, `conftest.py`, and `test/`, `tests/` and `testing/` folders.
- **C#:** test projects (`*.Tests/`, `*.Test/`, `*.UnitTests/`, `*.IntegrationTests/`, `*.Specs/`), `Tests/` folders
  and files ending in `Tests.cs`, `Test.cs`, `Specs.cs` or `Spec.cs`.
- **Rust:** items under `#[cfg(test)]` or `#[test]`, files marked `#![cfg(test)]`, `test/`, `tests/`, `benches/` and
  `testing/` folders, crates under `crates/` whose name has a `_test` or `-testing` part (like
  `crates/app_test_utils/`), folders whose name ends in `_testing` or `-testing`,
  `test.rs`, `tests.rs`, `testing.rs`, `*_test.rs`, and `test_helpers.rs`-style support files.

## Parsers

JavaScript and TypeScript are read with the TypeScript compiler. C#, Python and Rust are read with tree-sitter through
`web-tree-sitter`; the grammar files in `grammars/` come from the `tree-sitter-c-sharp` 0.24.0, `tree-sitter-python`
0.25.0 and `tree-sitter-rust` 0.24.0 npm packages (MIT licensed, see `grammars/LICENSES`).
