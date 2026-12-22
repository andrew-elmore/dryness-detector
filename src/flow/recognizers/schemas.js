const { languageName } = require('../../extract');
const { simpleName } = require('../identity');
const { once, codebaseUses, callsOf, extendsAny, ownerOf } = require('./codebase');

const PACKAGES = ['pydantic', 'sqlmodel', 'class-validator', 'class-transformer', 'System.ComponentModel.DataAnnotations', 'System.Text.Json.Serialization', 'Newtonsoft.Json', 'serde', 'validator', 'garde'];
const MODEL_BASES = ['BaseModel', 'SQLModel'];
const ANNOTATIONS = new Set(['Required', 'Range', 'StringLength', 'MaxLength', 'MinLength', 'EmailAddress', 'RegularExpression', 'Phone', 'Url', 'CreditCard', 'Compare', 'Length']);
const DECORATORS = /^@(Is[A-Z]\w*|Min|Max|Length|MinLength|MaxLength|Matches|ValidateNested|ArrayNotEmpty|ArrayMinSize|ArrayMaxSize|Contains|Equals|NotEquals)\s*\(/;
const HIDDEN = [/^\[\s*JsonIgnore\b/, /^#\[\s*serde\s*\([^)]*\bskip(_serializing)?\b/, /^@Exclude\s*\(/];
const VALID_EXTRACTOR = /\bValid\w*\s*</;

/**
 * Whether the codebase declares the shape of its data with a schema library: pydantic or SQLModel models,
 * class-validator or class-transformer decorators, .NET data annotations or JSON attributes, or serde, validator or
 * garde attributes.
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function detect(codebase) {
  return codebaseUses(codebase, PACKAGES);
}

/**
 * The names an attribute list or decorator calls, like Required and Range for [Required, Range(1, 10)].
 * @param {string} mark
 * @returns {string[]}
 */
function markNames(mark) {
  return String(mark).replace(/^\s*\[|\]\s*$/g, '').split(/,(?![^(]*\))/).map((piece) => simpleName(piece.trim().replace(/\(.*$/s, '')));
}

/**
 * Whether a record declares rules its values must meet: a pydantic or SQLModel model, a .NET record with data
 * annotations like [Required] or one that implements IValidatableObject, a TypeScript class with class-validator
 * decorators, or a Rust struct that derives Validate.
 * @param {object} declaration
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function declaresRules(declaration, codebase) {
  const language = languageName(declaration.file);
  if (language === 'Python') return extendsAny(codebase, declaration.name, MODEL_BASES);
  if (language === 'C#') return declaration.bases.some((base) => simpleName(base) === 'IValidatableObject') || declaration.fields.some((field) => field.marks.some((mark) => markNames(mark).some((name) => ANNOTATIONS.has(name))));
  if (language === 'Rust') return declaration.marks.some((mark) => /derive\s*\([^)]*\bValidate\b/.test(mark));
  return declaration.fields.some((field) => field.marks.some((mark) => DECORATORS.test(mark)));
}

/**
 * Whether the codebase turns on validation of a NestJS body for every request, with a ValidationPipe made anywhere,
 * like app.useGlobalPipes(new ValidationPipe()) or @UsePipes(new ValidationPipe()).
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function pipesValidation(codebase) {
  return once(codebase, 'schemas:pipe', () => codebase.parts.some((part) => callsOf(part).some((fact) => simpleName(fact.call.name) === 'ValidationPipe') || part.functions.some((fn) => fn.attachments.some((text) => /ValidationPipe/.test(text)))));
}

/**
 * Whether the framework checks the body an entry's parameter is bound from against the rules its record declares
 * before the entry runs, so the check counts as the entry's validation: a pydantic model in a FastAPI app, a record
 * with data annotations in an [ApiController] controller, a class-validator class with a ValidationPipe on, and a
 * Rust struct that derives Validate taken through a validating extractor like Valid<Json<T>>.
 * @param {{type: string|null}} param
 * @param {{name: string, file: string}} fn
 * @param {object} declaration the record the parameter is typed as
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function declaredValidation(param, fn, declaration, codebase) {
  if (!declaresRules(declaration, codebase)) return false;
  const language = languageName(fn.file);
  if (language === 'Python') return codebaseUses(codebase, ['fastapi']);
  if (language === 'C#') return ownerOf(codebase, fn).some((owner) => owner.marks.some((mark) => markNames(mark).includes('ApiController')));
  if (language === 'Rust') return VALID_EXTRACTOR.test(param.type || '');
  return pipesValidation(codebase);
}

/**
 * The fields of a record that are never sent when it is serialized: those marked [JsonIgnore], #[serde(skip)] or
 * #[serde(skip_serializing)], or @Exclude().
 * @param {object} declaration
 * @returns {string[]}
 */
function hiddenFields(declaration) {
  return declaration.fields.filter((field) => field.marks.some((mark) => HIDDEN.some((pattern) => pattern.test(mark)))).map((field) => field.name);
}

/**
 * Whether an entry declares the shape of what it responds with, like response_model=OrderOut on a FastAPI route, so
 * its responses are mapped to that shape.
 * @param {{attachments: string[]}} fn
 * @returns {boolean}
 */
function mapsResponse(fn) {
  return fn.attachments.some((text) => /\bresponse_model\s*=/.test(text));
}

module.exports = { name: 'schemas', detect, declaredValidation, hiddenFields, mapsResponse };
