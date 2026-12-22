const { fingerprint } = require('./core');
const { load } = require('./languages/treesitter');
const javascript = require('./languages/javascript');
const python = require('./languages/python');
const csharp = require('./languages/csharp');
const rust = require('./languages/rust');

const LANGUAGES = [javascript, python, csharp, rust];
const EMBEDDED = /\.(vue|svelte)$/;
const SCRIPT_BLOCK = /(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi;

/**
 * The language a file is written in: the one whose files it is, or JavaScript/TypeScript for a component whose
 * script blocks are read, like a .vue or .svelte file.
 * @param {string} file
 * @returns {object|undefined}
 */
function languageOf(file) {
  return LANGUAGES.find((lang) => lang.pattern.test(file)) || (EMBEDDED.test(file) ? javascript : undefined);
}

/**
 * The language name of a file, like Rust, or '' for a file no language reads.
 * @param {string} file
 * @returns {string}
 */
function languageName(file) {
  const lang = languageOf(file);
  return lang ? lang.name : '';
}

/**
 * Whether a repo path is source code in a supported language that the check should read.
 * @param {string} file
 * @param {boolean} includeTests
 * @returns {boolean}
 */
function isSourceFile(file, includeTests) {
  const lang = LANGUAGES.find((item) => item.pattern.test(file));
  return Boolean(lang) && !lang.skipped.test(file) && (includeTests || !lang.tests.test(file));
}

/**
 * The files the check should read: source in a supported language, leaving out generated, vendored and, unless
 * asked for, test files. A script with a minified copy beside it (x.js next to x.min.js) is a library someone
 * checked in, so it is left out too.
 * @param {string[]} files repo-relative paths
 * @param {boolean} includeTests
 * @returns {string[]}
 */
function sourceFiles(files, includeTests) {
  rust.options.includeTests = includeTests;
  const all = new Set(files);
  return files.filter((file) => isSourceFile(file, includeTests) && !(/\.js$/.test(file) && all.has(file.replace(/\.js$/, '.min.js'))));
}

/**
 * The files the consistency check reads besides the source files: the components whose script blocks hold
 * JavaScript or TypeScript, like .vue and .svelte files, outside the folders and tests JavaScript leaves out, and the
 * files a language reads for what they tell the rest of the code, like a C# GlobalUsings.cs. The duplication check
 * never reads them.
 * @param {string[]} files repo-relative paths
 * @param {boolean} includeTests
 * @returns {string[]}
 */
function flowOnlyFiles(files, includeTests) {
  return files.filter((file) => {
    if (EMBEDDED.test(file)) return !javascript.skipped.test(file) && (includeTests || !javascript.tests.test(file));
    return LANGUAGES.some((lang) => lang.flowOnly && lang.flowOnly.test(file));
  });
}

/**
 * The text of a component with everything outside its script blocks blanked, line breaks kept, so positions and
 * line numbers stay those of the file.
 * @param {string} text
 * @returns {string}
 */
function scriptText(text) {
  const blank = (part) => part.replace(/[^\n]/g, ' ');
  let out = '';
  let last = 0;
  for (const block of text.matchAll(SCRIPT_BLOCK)) {
    const start = block.index + block[1].length;
    out += blank(text.slice(last, start)) + block[2];
    last = start + block[2].length;
  }
  return out + blank(text.slice(last));
}

/**
 * The consistency input of a file the consistency check alone reads, as flowOnlyFiles lists them: a component's
 * script blocks, read as JavaScript or TypeScript, marked as markup since the component's markup is outside its
 * script, or the whole file in its own language.
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @returns {object} the flow of fingerprint, with markup true for a component
 */
function extractFlow(file, text) {
  if (!EMBEDDED.test(file)) return fingerprint(languageOf(file), file, text, new Map(), { flowOnly: true }).flow;
  return { ...fingerprint(languageOf(file), file, scriptText(text), new Map(), { flowOnly: true }).flow, markup: true };
}

/**
 * Gets the parsers ready for a set of files. Must finish before extractUnits reads C# or Python.
 * @param {string[]} files
 * @returns {Promise<void>}
 */
function prepare(files) {
  return load([...new Set(files.map(languageOf).filter(Boolean))]);
}

/**
 * Parses one file and fingerprints every function in it, plus every row of items that can be lined up, and, when the
 * consistency check is asked for, reads its consistency input from the same parse. A file with a
 * dry-check-ignore-file or dry-check-ignore-file-duplication comment gives no fingerprints. A dry-check-ignore or
 * dry-check-ignore-duplication comment leaves out the function below it from the fingerprints. Comments that cover
 * the consistency check mark what they cover as ignored in the consistency input.
 * @param {string} file repo-relative path
 * @param {string} text file contents
 * @param {Map<string, number>} intern shared subtree ids
 * @param {{consistency?: boolean}} [options] consistency: also read the consistency input
 * @returns {{units: object[], sequences: object[], lines: number, ignored: boolean,
 *   flow: {file: string, declarations: object[], bindings: object[], module: object|null, calls: object[],
 *   functions: object[], ignoredRanges: object[]}|null}}
 */
function extractUnits(file, text, intern, options) {
  return fingerprint(languageOf(file), file, text, intern, options);
}

/**
 * Lines that hold code rather than blanks or comments, by the file's language.
 * @param {string} text
 * @param {string} [file]
 * @returns {number}
 */
function codeLines(text, file) {
  return ((file && languageOf(file)) || javascript).codeLines(text);
}

module.exports = { languageOf, languageName, isSourceFile, sourceFiles, flowOnlyFiles, extractFlow, prepare, extractUnits, codeLines };
