#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { treeFiles, readBlobs } = require('../src/git');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const FIXTURES = path.join(__dirname, 'fixtures');
const SNAPSHOTS = path.join(__dirname, 'snapshots');
const PINNED_COMMIT = 'dd752be6c4b5296f83899f8b89ae51c1b073a424';
const REAL_REPOS_DIR = path.join(os.tmpdir(), 'dry-check-test-repos');
const REAL_REPOS = [
  { name: 'real-js', url: 'https://github.com/gothinkster/react-redux-realworld-example-app', commit: 'ee72eba4056392c95a27bc48d385d3f54ba38a18' },
  { name: 'real-py', url: 'https://github.com/nsidnev/fastapi-realworld-example-app', commit: '029eb7781c60d5f563ee8990a0cbfb79b244538c' },
  { name: 'real-cs', url: 'https://github.com/gothinkster/aspnetcore-realworld-example-app', commit: '0b3599256ed4acbf839f10d5cc265f09f942135e' },
  { name: 'real-rs', url: 'https://github.com/launchbadge/realworld-axum-sqlx', commit: 'f1b25654773228297e35c292f357d33b7121a101' },
];
const UPDATE = process.argv.includes('--update');
const DUPLICATION_KEYS = ['mode', 'branch', 'score', 'codeLines', 'duplication', 'maxDuplication', 'counts', 'groups'];

/**
 * Runs git in a directory and returns its stdout.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Every file under a directory, as paths relative to it with forward slashes.
 * @param {string} dir
 * @returns {string[]}
 */
function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full).map((file) => `${entry.name}/${file}`) : [entry.name];
  });
}

/**
 * The files of one fixture folder.
 * @param {string} name
 * @returns {{file: string, text: string}[]}
 */
function fixtureSources(name) {
  const dir = path.join(FIXTURES, name);
  return listFiles(dir).sort().map((file) => ({ file, text: fs.readFileSync(path.join(dir, file), 'utf8') }));
}

/**
 * The files of a repo at a pinned commit, so a real-repo snapshot does not move as that repo changes.
 * @param {string} root
 * @param {string} commit
 * @returns {{file: string, text: string}[]}
 */
function pinnedSources(root, commit) {
  const entries = treeFiles(root, commit);
  const blobs = readBlobs(root, entries.map((entry) => entry.sha));
  return entries.map((entry) => ({ file: entry.file, text: blobs.get(entry.sha) }));
}

/**
 * Whether a local repo already holds a commit.
 * @param {string} dir
 * @param {string} commit
 * @returns {boolean}
 */
function hasCommit(dir, commit) {
  if (!fs.existsSync(path.join(dir, '.git'))) return false;
  return spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: dir, stdio: 'ignore' }).status === 0;
}

/**
 * Shallow-fetches a public repo at its pinned commit into a cache folder, once, and returns the folder.
 * @param {{name: string, url: string, commit: string}} repo
 * @returns {string}
 */
function fetchPinned(repo) {
  const dir = path.join(REAL_REPOS_DIR, repo.name);
  if (hasCommit(dir, repo.commit)) return dir;
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) git(dir, ['init', '-q']);
  git(dir, ['fetch', '-q', '--depth', '1', repo.url, repo.commit]);
  return dir;
}

/**
 * Writes files into a new git repo in a temporary folder with one commit on branch "fixture".
 * @param {{file: string, text: string}[]} sources
 * @returns {string} the repo folder
 */
function makeRepo(sources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-test-'));
  for (const { file, text } of sources) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git(dir, ['init', '-q', '-b', 'fixture']);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'fixture']);
  return dir;
}

/**
 * Runs `dry-check --all --json` in a repo and returns the duplication part of the result as snapshot text.
 * @param {string} dir
 * @returns {string}
 */
function duplicationOutput(dir) {
  const run = spawnSync(process.execPath, [CLI, '--all', '--json'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (run.status !== 0 && run.status !== 1) throw new Error(`dry-check exited ${run.status}: ${run.stderr.trim()}`);
  const result = JSON.parse(run.stdout);
  const picked = Object.fromEntries(DUPLICATION_KEYS.map((key) => [key, result[key]]));
  return `${JSON.stringify(picked, null, 2)}\n`;
}

/**
 * Builds a temporary repo from the sources, reads its duplication output, and removes the repo again.
 * @param {{file: string, text: string}[]} sources
 * @returns {string}
 */
function snapshotOf(sources) {
  const dir = makeRepo(sources);
  try {
    return duplicationOutput(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The first line where two texts differ, described for the report.
 * @param {string} expected
 * @param {string} actual
 * @returns {string}
 */
function firstDifference(expected, actual) {
  const a = expected.split('\n');
  const b = actual.split('\n');
  const line = a.findIndex((text, index) => text !== b[index]);
  const at = line === -1 ? a.length : line;
  return `line ${at + 1}: expected ${JSON.stringify(a[at])}, got ${JSON.stringify(b[at])}`;
}

/**
 * Compares output with its stored snapshot. A missing or different snapshot fails, unless --update is given, which
 * stores the new output.
 * @param {string} name
 * @param {() => string} produce builds the output text
 * @returns {{name: string, status: 'written'|'passed'|'failed', detail?: string}}
 */
function checkSnapshot(name, produce) {
  const file = path.join(SNAPSHOTS, `${name}.json`);
  try {
    const text = produce();
    const stored = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (stored === text) return { name, status: 'passed' };
    if (UPDATE) {
      fs.mkdirSync(SNAPSHOTS, { recursive: true });
      fs.writeFileSync(file, text);
      return { name, status: 'written' };
    }
    const detail = stored === null ? `no snapshot ${file}; run with --update to write it` : firstDifference(stored, text);
    return { name, status: 'failed', detail };
  } catch (error) {
    return { name, status: 'failed', detail: error.stack || String(error) };
  }
}

/**
 * Runs every test exported by test/*.test.js. Each file exports an object of named functions that throw on failure.
 * @returns {Promise<{name: string, status: 'passed'|'failed', detail?: string}[]>}
 */
async function runTests() {
  const results = [];
  const files = fs.readdirSync(__dirname).filter((file) => file.endsWith('.test.js')).sort();
  for (const file of files) {
    for (const [name, test] of Object.entries(require(path.join(__dirname, file)))) {
      try {
        await test();
        results.push({ name: `${file} ${name}`, status: 'passed' });
      } catch (error) {
        results.push({ name: `${file} ${name}`, status: 'failed', detail: error.stack || String(error) });
      }
    }
  }
  return results;
}

/**
 * Checks every duplication snapshot (fixtures, this repo, pinned real repos) and runs the test files.
 * @returns {Promise<number>} exit code
 */
async function main() {
  const snapshots = fs.readdirSync(FIXTURES).sort().map((name) => checkSnapshot(name, () => snapshotOf(fixtureSources(name))));
  snapshots.push(checkSnapshot('repo', () => snapshotOf(pinnedSources(ROOT, PINNED_COMMIT))));
  for (const repo of REAL_REPOS) {
    snapshots.push(checkSnapshot(repo.name, () => snapshotOf(pinnedSources(fetchPinned(repo), repo.commit))));
  }
  const results = [...snapshots.map((result) => ({ ...result, name: `snapshot ${result.name}` })), ...(await runTests())];
  for (const result of results) {
    console.log(`:~: ${result.status.padEnd(7)} ${result.name}${result.detail ? `\n${result.detail}` : ''}`);
  }
  const failed = results.filter((result) => result.status === 'failed').length;
  const written = results.filter((result) => result.status === 'written').length;
  console.log(`:~: ${results.length - failed - written} of ${results.length} passed, ${written} written, ${failed} failed`);
  return failed ? 1 : 0;
}

main().then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`test: ${error.stack || error.message}\n`);
  process.exitCode = 2;
});
