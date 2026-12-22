# dry-check

Finds functions and blocks of code that closely copy other code in the same repo, and scores how much duplicated code there is. It reads JavaScript, TypeScript (including JSX), Python and C#, so a .NET solution with a React front end is checked as one codebase. It can compare your branch with the branch it will merge into, or check the whole codebase on its own.

## Install

```
npm install --global dry-detector
```

Or add it to a project's dev dependencies and run it with `npx dry-check`:

```
npm install --save-dev dry-detector
```

JavaScript and TypeScript need Node 14.17 or newer. C#, Python and Rust need Node 18 or newer; on an older Node, a repo with C#, Python or Rust files stops with a message saying so.

## Run it

From anywhere inside a git repo:

```
dry-check                 # compare this branch with develop
dry-check main            # compare with another branch
dry-check --all           # check the whole codebase, no comparison
dry-check --json          # machine-readable output
dry-check --only duplication   # run one check only: duplication or consistency
```

Each run does two checks and prints their numbers side by side: the duplication, the percent of code lines that are near-copies, and the inconsistency, the percent of compared data flows that are handled differently from the usual way of flows of the same kind:

```
Duplication:   3.12% of 41220 code lines   limit: 5% (passed)
Inconsistency: 2.40% of 625 compared data flows (88% of flows resolved)   limit: 3% (passed)
```

The consistency check follows each piece of data from where it enters (a request, a store read, the result of an outgoing call) through what is done to it (validation, null checks, mapping, filtering, paging, error handling) to where it leaves (a store write, a response, an outgoing call), puts flows of the same kind in groups, and lists each flow that leaves out a step most of its group does, adds a rare one, does two steps in the other order, or makes the port call itself where the others go through a shared function. Each finding names the group, the flow with the functions it passes through, how many flows of its group do it the usual way, and examples that name the function they use, so the fix is to reuse it. Findings that only a name suggests, and groups with no usual way, are listed for review and do not count. In a branch comparison the consistency check covers the branch side.

`--all` scores the codebase as it is checked out now and lists every group of near-duplicate functions, biggest savings first. Each group shows the function to keep (the longest one not already counted), how alike the others are to it, and roughly how many lines sharing them would save. Run it on develop to find the places most worth drying up.

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--all` | off | Check the whole codebase instead of comparing with a branch |
| `--threshold <0-1>` | `0.8` | How alike two functions must be to count as copies |
| `--min-lines <n>` | `6` | Functions shorter than this are ignored |
| `--include-tests` | off | Also check test files (see Skipped files) |
| `--no-include-tests` | | Skip test files, even when the config file includes them |
| `--only <check>` | both | Run one check only: `duplication` or `consistency` |
| `--min-group <n>` | `6` | The fewest data flows a group must have to be judged |
| `--usual <0-1>` | `0.8` | The share of a group's flows that makes a step the usual way |
| `--max-duplication <percent>` | none | Fail when more than this percent of the code is near-copies |
| `--max-inconsistency <percent>` | none | Fail when more than this percent of the compared data flows differ from the usual way of their group |
| `--config <file>` | `.drycheckrc.json` | Read options from this file instead of the one at the repo root |

The exit code is 1 when the duplication is above `--max-duplication` or the inconsistency is above `--max-inconsistency`. When comparing, it is also 1 if the branch scores worse than the base branch. Otherwise it is 0. The consistency check changes the exit code only when a limit is set. With `--only`, only that check decides. It is 2 when the check cannot run: a bad option or option value, a bad config file, or a base branch that can't be found. So it can gate a commit hook or CI step like a linter.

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
    "rules": { "missing-step": "gate", "missing-step:PAGINATE": "review", "layer-skip": "off" },
    "assume": { "VALIDATE": ["external"] },
    "ports": ["requests", "Npgsql.NpgsqlConnection"],
    "boundaries": { "store.read": ["MyDb.Fetch*"], "store.write": ["MyDb.Store*"], "entry": ["@Endpoint"] },
    "ops": { "VALIDATE": ["assertValidOrder", "Guard.Against*"] },
    "crossLanguage": false,
    "recognizers": ["react-redux", "http-server", "data-access", "schemas"]
  }
}
```

Every key is optional. Options given on the command line override the file. `maxDuplication` and `maxInconsistency` are percents from 0 to 100; the check fails when its number is above its limit. An unknown key or a value of the wrong type stops the check with a message, inside `consistency` too.

In `consistency`: `minGroup`, `minFunctions` and `minFiles` are how many flows, functions and files a group needs to be judged, and `heuristicMinGroup` how many flows a group needs before a step only a name suggests is listed; `usualShare` is the share of flows that makes a step the usual way, `orderShare` the share that makes an order of two steps usual, and `rareShare` the share at or below which a step is rare. `rules` sets a rule, or a rule for one step like `missing-step:PAGINATE`, to `gate`, `review` or `off`. `assume` names steps done out of view for a kind of source, like validation done by middleware for every request. When `assume` is set, it replaces the steps the `http-server` recognizer finds in startup code, so `"assume": { "AUTHORIZE": [] }` or `"assume": {}` takes back a global step it assumed by mistake while the rest of the recognizer stays on; left out, the recognized steps are used. `ports` names modules or types that are I/O, as written in the code or with their namespace, crate or module path, like `Npgsql.NpgsqlConnection`, `sqlx::PgPool`, `acme.kv` or `psycopg` (which also covers a connection made by `psycopg.connect(...)`); a C# type reached through a `using` directive is matched by its full name, not by the namespace alone. `boundaries` names calls that read or write the store and functions that are entries, as globs of a name or receiver and name (`*` matches anything; an entry written as `@Name` matches a decorator or attribute). `ops` names calls that do a step, like an in-house validator. Config matches count as certain. `crossLanguage` compares flows of different languages in one group. `recognizers` names the optional recognizers to turn on; left out, each one is on when the code shows its signals, like its imports, and an empty list turns them all off.

The core of the consistency check knows no framework. Four optional recognizers know a few by name. They only add confidence or name things; they never add a rule, and with them off the same flows are compared under plain names:

| Recognizer | What it adds |
|---|---|
| `react-redux` | Names holders `component state` (useState, useReducer) and `redux store <slice>` (what useSelector reads and dispatch is handed, so reading and writing a slice is one holder); reads the initial state of each slice as a record of role slice for field-vocabulary, with `status` and the like as loading flags; words functions as components and hooks |
| `http-server` | Reads the request part of an entry parameter from binding names (`[FromQuery]`, `[FromServices]`, `@Body()`, `Query<T>`, `State<T>`, `ValidatedJson<T>`, `Query(20)`, `Depends(...)`), a module-level Flask `request` as request data, ASP.NET `[controller]` and `[action]` tokens, and startup code that authorizes or validates every request (an `AuthorizeFilter`, `RequireAuthorization()` on `MapControllers()`, `UseAuthorization()` with a fallback policy that requires something (`FallbackPolicy = ...RequireAuthenticatedUser()...` or `SetFallbackPolicy(...)`), `useGlobalGuards`, a global `ValidationPipe`, FluentValidation's automatic validation, `FastAPI(dependencies=...)`, an Express `use()` of an auth middleware, an axum auth `layer()`), assumed like `assume` unless the config sets `assume`, which then replaces them |
| `data-access` | Makes calls of Django managers, SQLAlchemy sessions, Prisma, TypeORM, knex, Firebase, Dapper, Entity Framework Core, sqlx and diesel certain store calls with their tables, records and directions; a TypeORM `create(dto)`, a Firebase `ref(...)` or a diesel column only build something and are no store call |
| `schemas` | Counts a body the framework checks against the rules its record declares as validated (a pydantic model in FastAPI, data annotations in an `[ApiController]`, class-validator with a `ValidationPipe`, `#[derive(Validate)]` through a validating extractor); leaves fields marked `[JsonIgnore]`, `#[serde(skip)]` or `@Exclude()` out of a response, which counts as mapped, and so does a FastAPI `response_model` |

In CI, run `dry-check --all` to fail the build when the whole codebase is above the limit, or `dry-check develop` to also fail when a branch makes things worse:

```yaml
- run: npx dry-check --all
```

## Ignoring code

Put a `dry-check-ignore` comment on the line above a function to leave it out of the check. The function and everything inside it are not compared, not scored and not counted. Decorators, attributes and doc comments can sit between the comment and the function:

```js
// dry-check-ignore
function generatedLookingButNeeded() { ... }
```

```python
# dry-check-ignore
@app.route("/legacy")
def legacy_handler():
    ...
```

The comment covers the declaration directly below it: a function, a method, a statement that holds a callback, or a class with all its methods. Only blank lines, other comments, decorators and attributes can come between. If other code comes first, or the declaration holds no function, the comment does nothing. A comment at the end of a function's first line, like `function f() { // dry-check-ignore`, covers that function. Ignored code inside another function is left out of that function too, so the outer function is compared without it.

Put a `dry-check-ignore-file` comment anywhere in a file to leave out the whole file.

The comment must start with the marker, as with ESLint directives: `// dry-check-ignore`, `/* dry-check-ignore */`, `/** dry-check-ignore */` and `# dry-check-ignore` work, and text after the marker, like a reason, is fine. A comment that only mentions the marker later in its text, and text in a string, do nothing.

`dry-check-ignore` and `dry-check-ignore-file` cover both checks. To cover one check only, use `dry-check-ignore-duplication` or `dry-check-ignore-consistency`, and `dry-check-ignore-file-duplication` or `dry-check-ignore-file-consistency` for a whole file.

For the consistency check, ignored code is still followed, so data that passes through an ignored helper is traced as before. An ignored function is never reported and never counts toward the usual way of its group, and a flow whose entry or port call is in an ignored function is left out. A comment that covers the consistency check can also sit above a record declaration (a class, interface, record, struct or enum), which leaves flows of that type out, or above a statement that registers a route, like `app.get('/search', search)`, or in front of one route call in a chain, like `.route("/search", get(search))`, which leaves out that entry. The text after the marker is the reason. It is shown with each finding the comment suppresses, under `suppressed` in `--json` and in `--flows`. Suppressed findings never count.

## What it compares

In a branch comparison, the branch side is your working tree, including uncommitted and untracked files. The base side is the commit where your branch left the base branch (the merge base), so work merged into develop after you branched doesn't count against you.

Every function, method, arrow function, lambda and callback gets three fingerprints. None of them depend on names, string values, formatting or types, so a TypeScript copy of a JavaScript function with every variable renamed still matches, and so does a C# method copied into another service with its types changed.

- **Structure:** the shape of the syntax tree with names, literal values and type annotations removed.
- **Data flow:** for each local variable, where its value came from (a parameter, an awaited call, a `.filter()`, an object literal...) and what is done with it afterwards (read a field, passed to `.map()`, returned...).
- **Step order:** the sequence of operations the function performs, like `filter → map → reduce → build object → return`.

The three are blended into one similarity from 0% to 100%. Well-known operations keep their names in the fingerprints, because they describe what is done to the data: `map`, `filter`, `Object.keys` and React hooks in JavaScript; `len`, `sorted`, `json.loads` and dict and list methods in Python; LINQ (`Where`, `Select`, `FirstOrDefaultAsync`...), Entity Framework, `string.Join` and the like in C#. Comprehensions in Python count as their own kind of step. Everything else is treated as interchangeable. JSX tag and prop names are kept too, so `<TextField label=...>` and `<Select options=...>` don't count as the same markup, while their values are ignored.

## Copied blocks

Copies often aren't whole functions: a pasted table inside two different components, or the same ten lines in the middle of two handlers. So every row of things is also compared: the statements of a block or file, the clauses of a switch, the members of a class or object literal (a dict in Python, an object or collection initializer in C#), and the props and children of a JSX element. Each item in a row is normalized the same way as above, and two rows are lined up item by item, allowing some items to differ or be missing on one side. A stretch is reported as a copied block when it is at least `--min-lines` long and at least `--threshold` of its lines line up. One row can hold more than one copied block.

A block that sits inside a bigger match, a whole function or a longer block, isn't reported again.

Some code looks alike by design and can't be shared, so it isn't compared:

- constructors that only store what they're given, like the dependency-injection constructors of C# services, and Python `__init__` methods that only set attributes from their arguments or to plain starting values
- members that only declare data, like C# auto-properties (`{ get; set; }`) and fields with no starting value or a literal one
- module- and class-level constants in Python, like `CATEGORY = "Billing"` or a list of column names

In C# and Python a line counts as code only when it holds something besides a string or comment, so a long SQL query or docstring inside a function doesn't make it look bigger. JavaScript and TypeScript count every line that isn't blank or a comment.

## The score

Functions at or above the threshold are grouped. In each group the longest function is treated as the one to keep, unless it is already counted as part of a bigger copy, and every other member adds its code lines, multiplied by how alike it is, to the score. Copied blocks are grouped the same way: places that are copies of each other form one group, the longest is kept, and every other place adds its lines times how alike it is. Bigger groups are counted first, and each code line counts only once: a line that is already counted, as part of a copied function or block, adds only how much more alike its new copy is. Copies that sit inside the kept place are part of the original and don't count. A place already counted isn't the one kept either, so its copies still count. Groups that add almost nothing are not listed. So the score can never be more than the number of code lines read. So the score is roughly "lines of code that are near-copies of other code". Lower is drier, and long copies cost more than short ones.

The duplication is the score as a percent of the code lines read, to two decimals. Code lines are counted the same way as above, and skipped files, ignored code and, in Rust, test modules are left out. `--max-duplication` compares with this number. In a branch comparison it uses the branch side.

## What gets flagged in a branch comparison

A function or block is listed when the branch added or changed it and it either:

- matches another function that it didn't match on the base branch, or
- already matched on the base branch, and the branch made the pair bigger or more alike, for example by adding the same new lines to both copies.

Each finding shows both locations, the overall similarity and its three parts, and the steps both functions share, ordered by how much duplicated code is involved.

## Skipped files

Anything git ignores, plus generated and third-party code:

- **JavaScript/TypeScript:** `node_modules`, `dist`, `build`, `coverage`, `.next`, `out`, `vendor`, `bin`, `obj`, `*.d.ts`, `*.min.js`, `*.bundle.js`, `*.slim.js`, version-numbered library files like `jquery-3.0.0.js`, Visual Studio IntelliSense files, and `wwwroot/lib`, `wwwroot/plugins`, `wwwroot/vendor` and `wwwroot/assets`. A script with a minified copy beside it (`x.js` next to `x.min.js`) is a library someone checked in, so it is skipped too. That covers the jQuery, Bootstrap and plugin files .NET projects often commit under `Scripts/` or `wwwroot/`.
- **C#:** `bin`, `obj`, `packages`, `Migrations`, `TestResults`, and generated files: `*.Designer.cs`, `*.g.cs`, `*.g.i.cs`, `*.generated.cs`, `AssemblyInfo.cs` and `GlobalUsings.cs`.
- **Python:** `venv`, `.venv`, `site-packages`, `__pycache__`, `.tox`, `.eggs`, `build`, `dist`, `migrations` and `*.pyi` stubs.

Test files are skipped unless `--include-tests` is given or the config file sets `includeTests`: `*.test.*`, `*.spec.*`, `__tests__/` and `tests/` in JavaScript; `test_*.py`, `*_test.py`, `conftest.py` and `tests/` in Python; and in C#, test projects (`*.Tests/`, `*.UnitTests/`, `*.IntegrationTests/`), `Tests/` folders and files ending in `Tests.cs` or `Test.cs`.

## Parsers

JavaScript and TypeScript are read with the TypeScript compiler. C# and Python are read with tree-sitter through `web-tree-sitter`; the two grammar files in `grammars/` come from the `tree-sitter-c-sharp` 0.24.0 and `tree-sitter-python` 0.25.0 npm packages (MIT licensed, see `grammars/LICENSES`).
