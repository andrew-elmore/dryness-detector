# dry-check

Finds JavaScript and TypeScript functions that closely copy other functions in the same repo and scores how much duplicated code there is. It can compare your branch with the branch it will merge into, or check the whole codebase on its own.

## Run it

From anywhere inside a git repo:

```
dry-check                 # compare this branch with develop
dry-check main            # compare with another branch
dry-check --all           # check the whole codebase, no comparison
dry-check --json          # machine-readable output
```

`--all` scores the codebase as it is checked out now and lists every group of near-duplicate functions, biggest savings first. Each group shows its longest function, how alike the others are to it, and roughly how many lines sharing them would save. Run it on develop to find the places most worth drying up.

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--all` | off | Check the whole codebase instead of comparing with a branch |
| `--threshold <0-1>` | `0.8` | How alike two functions must be to count as copies |
| `--min-lines <n>` | `6` | Functions shorter than this are ignored |
| `--include-tests` | off | Also check test files (`*.test.*`, `*.spec.*`, `__tests__/`, `tests/`) |

When comparing, the exit code is 1 if the branch scores worse than the base branch, so it can gate a commit hook or CI step like a linter. With `--all` it is 0.

## What it compares

In a branch comparison, the branch side is your working tree, including uncommitted and untracked files. The base side is the commit where your branch left the base branch (the merge base), so work merged into develop after you branched doesn't count against you.

Every function, method, arrow function and callback gets three fingerprints. None of them depend on names, string values, formatting or types, so a TypeScript copy of a JavaScript function with every variable renamed still matches.

- **Structure:** the shape of the syntax tree with names, literal values and type annotations removed.
- **Data flow:** for each local variable, where its value came from (a parameter, an awaited call, a `.filter()`, an object literal...) and what is done with it afterwards (read a field, passed to `.map()`, returned...).
- **Step order:** the sequence of operations the function performs, like `filter → map → reduce → build object → return`.

The three are blended into one similarity from 0% to 100%. Well-known operations (`map`, `filter`, `reduce`, `Object.keys`, `JSON.parse`, React hooks and so on) keep their names in the fingerprints, because they describe what is done to the data. Everything else is treated as interchangeable. JSX tag and prop names are kept too, so `<TextField label=...>` and `<Select options=...>` don't count as the same markup, while their values are ignored.

## Copied blocks

Copies often aren't whole functions: a pasted table inside two different components, or the same ten lines in the middle of two handlers. So every row of things is also compared: the statements of a block or file, the clauses of a switch, the members of a class or object literal, and the props and children of a JSX element. Each item in a row is normalized the same way as above, and two rows are lined up item by item, allowing some items to differ or be missing on one side. A stretch is reported as a copied block when it is at least `--min-lines` long and at least `--threshold` of its lines line up. One row can hold more than one copied block.

A block that sits inside a bigger match, a whole function or a longer block, isn't reported again.

## The score

Functions at or above the threshold are grouped. In each group the longest function is treated as the one to keep, and every other member adds its code lines, multiplied by how alike it is, to the score. Copied blocks are grouped the same way: places that are copies of each other form one group, the longest is kept, and every other place adds its lines times how alike it is. A place already counted as part of a copied function isn't counted again. So the score is roughly "lines of code that are near-copies of other code". Lower is drier, and long copies cost more than short ones.

## What gets flagged in a branch comparison

A function or block is listed when the branch added or changed it and it either:

- matches another function that it didn't match on the base branch, or
- already matched on the base branch, and the branch made the pair bigger or more alike, for example by adding the same new lines to both copies.

Each finding shows both locations, the overall similarity and its three parts, and the steps both functions share, ordered by how much duplicated code is involved.

## Skipped files

Anything git ignores, plus `node_modules`, `dist`, `build`, `coverage`, `.next`, `out`, `vendor`, `*.d.ts` and `*.min.js`.
