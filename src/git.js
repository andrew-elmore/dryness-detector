const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * Runs git in a directory and returns its stdout as text.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * @param {string} cwd
 * @param {string} rev
 * @returns {boolean}
 */
function revExists(cwd, rev) {
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd }).status === 0;
}

/**
 * Finds the repo root and the current branch.
 * @param {string} cwd
 * @returns {{root: string, branch: string}}
 */
function repoInfo(cwd) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  return { root, branch: git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim() };
}

/**
 * Finds the repo root, the current branch and the commit where it left the base branch.
 * @param {string} cwd
 * @param {string} base
 * @returns {{root: string, branch: string, baseRef: string, mergeBase: string}}
 */
function resolveRefs(cwd, base) {
  const { root, branch } = repoInfo(cwd);
  const baseRef = [base, `origin/${base}`].find((ref) => revExists(root, ref));
  if (!baseRef) throw new Error(`Could not find a branch named "${base}" or "origin/${base}"`);
  const mergeBase = git(root, ['merge-base', baseRef, 'HEAD']).trim();
  return { root, branch, baseRef, mergeBase };
}

/**
 * Lists the files in the working tree that git tracks or would track.
 * @param {string} root
 * @returns {string[]}
 */
function workingFiles(root) {
  return git(root, ['ls-files', '-co', '--exclude-standard', '-z'])
    .split('\0')
    .filter((file) => file && fs.existsSync(path.join(root, file)));
}

/**
 * Lists the blobs in a commit's tree.
 * @param {string} root
 * @param {string} rev
 * @returns {{file: string, sha: string}[]}
 */
function treeFiles(root, rev) {
  return git(root, ['ls-tree', '-r', '-z', rev])
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [meta, file] = line.split('\t');
      const [, type, sha] = meta.split(' ');
      return { file, sha, type };
    })
    .filter((entry) => entry.type === 'blob');
}

/**
 * Reads many blobs in one git call.
 * @param {string} root
 * @param {string[]} shas
 * @returns {Map<string, string>}
 */
function readBlobs(root, shas) {
  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: shas.join('\n') + '\n',
    maxBuffer: 2 ** 31,
  });
  const out = result.stdout;
  const blobs = new Map();
  let offset = 0;
  for (const sha of shas) {
    const headerEnd = out.indexOf(10, offset);
    const header = out.toString('utf8', offset, headerEnd).split(' ');
    const size = Number(header[2]);
    blobs.set(sha, out.toString('utf8', headerEnd + 1, headerEnd + 1 + size));
    offset = headerEnd + 1 + size + 1;
  }
  return blobs;
}

/**
 * Line ranges in the working tree that differ from a commit, plus files git does not track yet.
 * @param {string} root
 * @param {string} rev
 * @returns {{ranges: Map<string, [number, number][]>, untracked: Set<string>}}
 */
function changedLines(root, rev) {
  const ranges = new Map();
  let current = null;
  for (const line of git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-M', rev, '--']).split('\n')) {
    if (line.startsWith('+++ ')) {
      current = line === '+++ /dev/null' ? null : line.slice(6).replace(/\t$/, '');
      if (current && !ranges.has(current)) ranges.set(current, []);
      continue;
    }
    const hunk = current && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    ranges.get(current).push(count === 0 ? [start, start + 1] : [start, start + count - 1]);
  }
  const untracked = new Set(git(root, ['ls-files', '-o', '--exclude-standard', '-z']).split('\0').filter(Boolean));
  return { ranges, untracked };
}

module.exports = { repoInfo, resolveRefs, workingFiles, treeFiles, readBlobs, changedLines };
