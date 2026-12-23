const assert = require('assert');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');
const { saysAuth } = require('../src/flow/identity');

const LANGUAGES = ['js', 'py', 'cs', 'rs'];
const FILES = { js: 'src/models.ts', py: 'app/models.py', cs: 'Models/Records.cs', rs: 'src/models.rs' };
const TYPES = {
  js: { int: 'number', text: 'string' },
  py: { int: 'int', text: 'str' },
  cs: { int: 'int', text: 'string' },
  rs: { int: 'i64', text: 'String' },
};

/**
 * The consistency check of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<ReturnType<typeof analyzeConsistency>>}
 */
async function check(sources) {
  await prepare(sources.map((source) => source.file));
  const parts = sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow);
  return analyzeConsistency({ flows: buildFlows(parts, {}), options: {} });
}

/**
 * A field name, given as words joined by _, written the way a language names fields.
 * @param {string} lang
 * @param {string} name
 * @returns {string}
 */
function fieldName(lang, name) {
  const parts = name.split('_');
  if (lang === 'py' || lang === 'rs') return name;
  const pascal = parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('');
  return lang === 'cs' ? pascal : pascal[0].toLowerCase() + pascal.slice(1);
}

/**
 * One file of data records in a language, each with its fields as [name, type] pairs.
 * @param {string} lang
 * @param {[string, [string, string][]][]} records
 * @returns {{file: string, text: string}[]}
 */
function recordFile(lang, records) {
  const field = ([name, type]) => [fieldName(lang, name), TYPES[lang][type]];
  const write = {
    js: ([name, fields]) => `export interface ${name} {\n${fields.map(field).map(([n, t]) => `  ${n}: ${t};\n`).join('')}}\n`,
    py: ([name, fields]) => `@dataclass\nclass ${name}:\n${fields.map(field).map(([n, t]) => `    ${n}: ${t}\n`).join('')}`,
    cs: ([name, fields]) => `public class ${name}\n{\n${fields.map(field).map(([n, t]) => `    public ${t} ${n} { get; set; }\n`).join('')}}\n`,
    rs: ([name, fields]) => `pub struct ${name} {\n${fields.map(field).map(([n, t]) => `    pub ${n}: ${t},\n`).join('')}}\n`,
  }[lang];
  const head = lang === 'py' ? 'from dataclasses import dataclass\n\n\n' : '';
  return [{ file: FILES[lang], text: head + records.map(write).join('\n\n') }];
}

/**
 * The field-vocabulary findings of a result, as record and the name it uses.
 * @param {ReturnType<typeof analyzeConsistency>} result
 * @returns {string[]}
 */
function vocabulary(result) {
  return result.review.filter((finding) => finding.rule === 'field-vocabulary').map((finding) => `${finding.function} ${finding.extra.join(', ')}`).sort();
}

const ROLES = ['Category', 'Keyword', 'Crate', 'Version', 'Team', 'Owner', 'Token'];

module.exports = {
  async 'field-vocabulary: the one list meta that names the total count otherwise, among records whose names share a last word, in all four languages'() {
    for (const lang of LANGUAGES) {
      const metas = ROLES.map((name) => [`${name}ListMeta`, [[name === 'Team' ? 'count' : 'total', 'int']]]);
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, metas))), ['TeamListMeta count'], lang);
      const unrelated = ['Release', 'JobStats', 'Download', 'Badge', 'Mirror', 'Owners', 'Stats'].map((name, i) => [name, [[i === 0 ? 'total' : 'count', 'int']]]);
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, unrelated))), [], `${lang}: records of no shared role count different things`);
    }
  },

  async 'field-vocabulary: the one time field that ends in On where the others end in At, in all four languages'() {
    const events = ['archived', 'resolved', 'published', 'expires', 'last_active', 'last_used', 'deleted'];
    for (const lang of LANGUAGES) {
      const records = ROLES.map((name, i) => [name, [['id', 'int'], [`${events[i]}_${name === 'Team' ? 'on' : 'at'}`, 'text']]]);
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, records))), ['Team on'], lang);
    }
  },

  async 'field-vocabulary: the one reference to a record that leaves out part of its name, among all records that name it, in all four languages'() {
    for (const lang of LANGUAGES) {
      const records = [['CatalogBrand', [['id', 'int'], ['name', 'text']]], ...ROLES.map((name) => [`${name}Item`, [['id', 'int'], [name === 'Owner' ? 'brand_id' : 'catalog_brand_id', 'int']]])];
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, records))), ['OwnerItem brand_id'], lang);
      const own = [['Brand', [['id', 'int']]], ['CatalogBrand', [['id', 'int']]], ...ROLES.map((name) => [`${name}Item`, [['id', 'int'], [name === 'Owner' ? 'brand_id' : 'catalog_brand_id', 'int']]])];
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, own))), [], `${lang}: brand_id names the Brand record, another record`);
    }
  },

  async 'field-vocabulary: the one sibling record that names a field otherwise where its fields are the same but that one, in all four languages'() {
    for (const lang of LANGUAGES) {
      const events = ROLES.map((name) => [`Order${name}Event`, [['order_id', 'int'], ['order_status', 'text'], ['buyer_name', 'text'], [name === 'Version' ? 'buyer_user_id' : 'buyer_identity_guid', 'text']]]);
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, events))), ['OrderVersionEvent buyer_user_id'], lang);
      const other = ROLES.map((name) => [`Order${name}Event`, [['order_id', 'int'], ['order_status', 'text'], ['buyer_name', 'text'], [name === 'Version' ? 'shipped_by' : 'buyer_identity_guid', 'text']]]);
      assert.deepStrictEqual(vocabulary(await check(recordFile(lang, other))), [], `${lang}: a field that names another thing is no other name`);
    }
  },

  'a name that says the current user, superuser or active user is a check of the caller'() {
    assert.deepStrictEqual(['get_current_active_superuser', 'CurrentUser', 'get_current_user', 'current_page', 'user_count'].map(saysAuth), [true, true, true, false, false]);
  },
};
