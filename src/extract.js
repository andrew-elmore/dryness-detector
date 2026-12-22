const { fingerprint } = require('./core');
const { load } = require('./languages/treesitter');
const javascript = require('./languages/javascript');
const python = require('./languages/python');
const csharp = require('./languages/csharp');
const rust = require('./languages/rust');

const LANGUAGES = [javascript, python, csharp, rust];

/**
 * @param {string} file
 * @returns {object|undefined}
 */
function languageOf(file) {
  return LANGUAGES.find((lang) => lang.pattern.test(file));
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
  const lang = languageOf(file);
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

module.exports = { languageOf, languageName, isSourceFile, sourceFiles, prepare, extractUnits, codeLines };
