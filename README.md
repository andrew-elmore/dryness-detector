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
dry-check --lifecycle     # check how server data is loaded, kept and shown
```

`--all` scores the codebase as it is checked out now and lists every group of near-duplicate functions, biggest savings first. Each group shows the function to keep (the longest one not already counted), how alike the others are to it, and roughly how many lines sharing them would save. Run it on develop to find the places most worth drying up.

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--all` | off | Check the whole codebase instead of comparing with a branch |
| `--threshold <0-1>` | `0.8` | How alike two functions must be to count as copies |
| `--min-lines <n>` | `6` | Functions shorter than this are ignored |
| `--include-tests` | off | Also check test files (see Skipped files) |
| `--no-include-tests` | | Skip test files, even when the config file includes them |
| `--max-duplication <percent>` | none | Fail when more than this percent of the code is near-copies |
| `--config <file>` | `.drycheckrc.json` | Read options from this file instead of the one at the repo root |

The exit code is 1 when the duplication is above `--max-duplication`. When comparing, it is also 1 if the branch scores worse than the base branch. Otherwise it is 0. It is 2 when the check cannot run: a bad option or option value, a bad config file, or a base branch that can't be found. So it can gate a commit hook or CI step like a linter.

## Config file

Put a `.drycheckrc.json` at the repo root to keep the options with the code:

```json
{
  "maxDuplication": 5,
  "threshold": 0.8,
  "minLines": 6,
  "includeTests": false,
  "base": "develop"
}
```

Every key is optional. Options given on the command line override the file. `maxDuplication` is a percent from 0 to 100; the check fails when the duplication is above it. An unknown key or a value of the wrong type stops the check with a message.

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

## Data lifecycle check

`dry-check --lifecycle` reads the JavaScript and TypeScript in the repo and follows each request to the server from the screens that use it. For every component it traces the functions, hooks and store actions it calls until it reaches a request, like `apiClient.get('/collections')` or `request('/services/app/x', { method: 'POST' })`. Each piece of data is then described by how screens reach it:

- **through the store:** a Redux action loads it and a slice keeps it (the slice is named from `combineReducers`, `configureStore` or `createSlice`)
- **through a hook:** a `use...` hook loads it and keeps it in component state
- **called directly:** a component, or a plain function it calls, sends the request itself

The report lists three kinds of discrepancy for review:

- **The same data handled more than one way.** One screen loads artworks through the store while another fetches them directly, for example. Two copies of the same data can drift apart, so these are listed first.
- **Data handled differently from similar data.** Requests are grouped into loads and changes, of lists and of single records. A request handled in a style that under a quarter of its group uses is listed, with related requests under the same path grouped together.
- **Store slices that track loading or errors differently.** The words most slices use in their initial state for loading and errors are found, like `isLoading` and `error`. Slices that don't use them are listed with what they track instead. State made by a function like `makeEntry()` counts toward its slice.

Some of what it lists will be deliberate: a type-ahead search is usually fine to call directly. It's a list of places worth a look, not a list of errors, and it exits 0 unless it can't run, like with a bad config file. `--json` gives every endpoint with the components that reach it and the path they take.

Requests are recognized by name: an HTTP-verb method (`get`, `post`, `put`, `patch`, `delete`) or a function named `fetch`, `axios`, `ajax` or ending in `request`, given a URL that starts with `/` or `http`. A URL built from a function's parameter, like `` `/${resource}` ``, is filled in from the literal values each caller passes. Imports are followed through relative paths, `@/` and `~/` (as `src/`), index files and re-exports.

## Skipped files

Anything git ignores, plus generated and third-party code:

- **JavaScript/TypeScript:** `node_modules`, `dist`, `build`, `coverage`, `.next`, `out`, `vendor`, `bin`, `obj`, `*.d.ts`, `*.min.js`, `*.bundle.js`, `*.slim.js`, version-numbered library files like `jquery-3.0.0.js`, Visual Studio IntelliSense files, and `wwwroot/lib`, `wwwroot/plugins`, `wwwroot/vendor` and `wwwroot/assets`. A script with a minified copy beside it (`x.js` next to `x.min.js`) is a library someone checked in, so it is skipped too. That covers the jQuery, Bootstrap and plugin files .NET projects often commit under `Scripts/` or `wwwroot/`.
- **C#:** `bin`, `obj`, `packages`, `Migrations`, `TestResults`, and generated files: `*.Designer.cs`, `*.g.cs`, `*.g.i.cs`, `*.generated.cs`, `AssemblyInfo.cs` and `GlobalUsings.cs`.
- **Python:** `venv`, `.venv`, `site-packages`, `__pycache__`, `.tox`, `.eggs`, `build`, `dist`, `migrations` and `*.pyi` stubs.

Test files are skipped unless `--include-tests` is given or the config file sets `includeTests`: `*.test.*`, `*.spec.*`, `__tests__/` and `tests/` in JavaScript; `test_*.py`, `*_test.py`, `conftest.py` and `tests/` in Python; and in C#, test projects (`*.Tests/`, `*.UnitTests/`, `*.IntegrationTests/`), `Tests/` folders and files ending in `Tests.cs` or `Test.cs`.

## Parsers

JavaScript and TypeScript are read with the TypeScript compiler. C# and Python are read with tree-sitter through `web-tree-sitter`; the two grammar files in `grammars/` come from the `tree-sitter-c-sharp` 0.24.0 and `tree-sitter-python` 0.25.0 npm packages (MIT licensed, see `grammars/LICENSES`).
