const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const { analyze } = require('../src/analyze');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const CLI = path.join(ROOT, 'bin', 'dry-check.js');
const SCRATCH = process.env.DRY_CHECK_SCRATCH || os.tmpdir();
const SMALL_ARGS = ['--min-group', '3', '--usual', '0.6'];
const CORE = { recognizers: [] };
const DUPLICATION = { threshold: 0.8, minLines: 6 };
const LANGUAGES = ['js', 'py', 'cs', 'rs'];

const JS_DB = { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" };
const RS_ERROR = { file: 'src/error.rs', text: 'pub enum AppError {\n    Invalid(String),\n    Db(sqlx::Error),\n}\n\nimpl From<sqlx::Error> for AppError {\n    fn from(error: sqlx::Error) -> Self {\n        AppError::Db(error)\n    }\n}\n' };

const APPS = {
  js: {
    file: (k) => `server/routes/r${k}.js`,
    head: "const express = require('express');\nconst { pool } = require('../db');\nconst repo = require('../repo');\nconst { requireAuth } = require('../auth');\n\nconst cache = {};\nconst router = express.Router();\n\n",
    tail: 'module.exports = router;\n',
    extra: [JS_DB, { file: 'server/auth.js', text: 'function requireAuth(req, res, next) {\n  next();\n}\n\nmodule.exports = { requireAuth };\n' }],
  },
  py: {
    file: (k) => `app/routers/r${k}.py`,
    head: 'from fastapi import APIRouter, Depends, HTTPException\nfrom sqlalchemy import text\nfrom sqlalchemy.ext.asyncio import AsyncSession\nfrom sqlalchemy.orm import Session\n\nfrom app.models import Order, OrderIn, User\nfrom app.repo import list_orders, require_login\n\nrouter = APIRouter()\nCACHE = {}\n\n\n',
    tail: '',
    extra: [{ file: 'app/__init__.py', text: '' }, { file: 'app/routers/__init__.py', text: '' }, { file: 'app/models.py', text: 'from pydantic import BaseModel\n\n\nclass OrderIn(BaseModel):\n    total: float\n\n\nclass Order:\n    id: int\n    total: float\n\n\nclass User:\n    id: int\n    name: str\n    password_hash: str\n' }],
  },
  cs: {
    file: (k) => `Api/C${k}Controller.cs`,
    head: '',
    tail: '',
    wrap: (k, methods) => `using System.Linq;\nusing System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\nusing Microsoft.EntityFrameworkCore;\n\n[ApiController]\n[Route("api/c${k}")]\npublic class C${k}Controller : ControllerBase\n{\n  private readonly ShopDb _db;\n  private readonly OrderRepo _repo;\n  private List<Order> _cache;\n  public C${k}Controller(ShopDb db, OrderRepo repo) { _db = db; _repo = repo; }\n\n${methods}}\n`,
    extra: [{ file: 'Api/Models.cs', text: 'using System.Collections.Generic;\nusing System.Linq;\nusing System.Threading.Tasks;\nusing Microsoft.EntityFrameworkCore;\n\npublic class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class OrderDto { public int Id { get; set; } public decimal Total { get; set; } }\npublic class OrderRequest { public decimal Total { get; set; } }\npublic class User { public int Id { get; set; } public string Name { get; set; } public string PasswordHash { get; set; } }\npublic class ShopDb : DbContext { public DbSet<Order> Orders { get; set; } public DbSet<User> Users { get; set; } }\npublic class OrderRepo\n{\n  private readonly ShopDb _db;\n  public OrderRepo(ShopDb db) { _db = db; }\n  public async Task<List<Order>> All() { return await _db.Orders.ToListAsync(); }\n}\n' }],
  },
  rs: {
    file: (k) => `src/handlers/h${k}.rs`,
    head: 'use axum::extract::{Path, State};\nuse axum::http::StatusCode;\nuse axum::Json;\nuse sqlx::PgPool;\n\nuse crate::error::AppError;\nuse crate::models::{AuthUser, NewOrder, Order, OrderView, User, UserFull, UserView};\nuse crate::repo;\n\n',
    tail: '',
    extra: [
      RS_ERROR,
      { file: 'src/main.rs', text: 'mod error;\nmod handlers;\nmod models;\nmod repo;\n\nfn main() {}\n' },
      { file: 'src/handlers/mod.rs', text: 'pub mod h0;\npub mod h1;\npub mod h2;\n' },
      { file: 'src/models.rs', text: 'pub struct Order {\n    pub id: i64,\n    pub total: i64,\n}\n\npub struct OrderView {\n    pub id: i64,\n    pub total: i64,\n}\n\nimpl From<Order> for OrderView {\n    fn from(order: Order) -> Self {\n        OrderView { id: order.id, total: order.total }\n    }\n}\n\npub struct NewOrder {\n    pub total: i64,\n}\n\npub struct User {\n    pub id: i64,\n    pub name: String,\n    pub password_hash: String,\n}\n\npub struct UserView {\n    pub id: i64,\n    pub name: String,\n}\n\npub struct UserFull {\n    pub id: i64,\n    pub name: String,\n    pub password_hash: String,\n}\n\npub struct AuthUser {\n    pub id: i64,\n}\n' },
      { file: 'src/repo.rs', text: 'use sqlx::PgPool;\n\nuse crate::models::Order;\n\npub async fn list_orders(pool: &PgPool) -> Result<Vec<Order>, sqlx::Error> {\n    sqlx::query_as::<_, Order>("SELECT id, total FROM orders").fetch_all(pool).await\n}\n' },
    ],
  },
};

const REPOS = {
  js: { file: 'server/repo.js', text: "const { pool } = require('./db');\n\nasync function listOrders() {\n  const result = await pool.query('SELECT id, total FROM orders');\n  return result.rows;\n}\n\nmodule.exports = { listOrders };\n" },
  py: { file: 'app/repo.py', text: 'from sqlalchemy.orm import Session\n\nfrom app.models import Order\n\n\ndef list_orders(session: Session):\n    return session.query(Order).all()\n\n\nasync def require_login():\n    return None\n' },
};

/**
 * A small app in one language: handlers spread over three files, each written by a function of its index, with the
 * files every app of that language needs.
 * @param {string} lang js, py, cs or rs
 * @param {number} count
 * @param {(index: number) => string} handler
 * @returns {{file: string, text: string}[]}
 */
function app(lang, count, handler) {
  const spec = APPS[lang];
  const bodies = [[], [], []];
  for (let index = 0; index < count; index += 1) bodies[index % 3].push(handler(index));
  const files = bodies.map((list, k) => ({ file: spec.file(k), text: spec.wrap ? spec.wrap(k, list.join('\n')) : `${spec.head}${list.join('\n\n')}\n${spec.tail}` }));
  return [...spec.extra, ...(REPOS[lang] ? [REPOS[lang]] : []), ...files];
}

/**
 * Builds the flows and the duplication matches of some source texts and runs the consistency check on them, with the
 * duplication groups numbered as the report lists them, and the optional recognizers off so the rules are tested alone.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options]
 * @returns {Promise<ReturnType<typeof analyzeConsistency>>}
 */
async function check(sources, options = {}) {
  await prepare(sources.map((source) => source.file));
  const intern = new Map();
  const parts = sources.filter(({ file }) => languageOf(file)).map(({ file, text }) => fingerprint(languageOf(file), file, text, intern, { consistency: true }));
  const result = analyze({ units: parts.flatMap((part) => part.units), sequences: parts.flatMap((part) => part.sequences) }, DUPLICATION);
  const groups = [...result.groups].sort((x, y) => y.cost - x.cost);
  return analyzeConsistency({ flows: buildFlows(parts.map((part) => part.flow), CORE), matches: result.matches, duplicationGroups: groups, options });
}

/**
 * The findings of one rule, gated, review and suppressed, in short form: level, function and what differs.
 * @param {ReturnType<typeof analyzeConsistency>} result
 * @param {string} rule
 * @returns {string[]}
 */
function ruleTexts(result, rule) {
  return [...result.findings, ...result.review, ...result.suppressed].filter((finding) => finding.rule === rule).map((finding) => `${finding.suppressed ? 'suppressed' : finding.level} ${finding.function} ${[...finding.missing, ...finding.extra].join(', ')}`).sort();
}

/**
 * Runs git in a folder.
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  execFileSync('git', ['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
}

/**
 * A git repo in a scratch folder holding a fixture, with the base changes written over it, committed on branch
 * "fixture" and, when changes are given, branch "feature" checked out with them committed; removed after the body
 * runs.
 * @param {string} fixture
 * @param {{[file: string]: (text: string) => string}|null} changes
 * @param {(dir: string) => void} body
 * @param {{[file: string]: (text: string) => string}} [before] changes made to the fixture before the base commit
 */
function withRepo(fixture, changes, body, before = {}) {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'dry-check-phase9-'));
  try {
    fs.cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
    for (const [file, change] of Object.entries(before)) fs.writeFileSync(path.join(dir, file), change(fs.readFileSync(path.join(dir, file), 'utf8')));
    git(dir, ['init', '-q', '-b', 'fixture']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fixture']);
    if (changes) {
      git(dir, ['checkout', '-q', '-b', 'feature']);
      for (const [file, change] of Object.entries(changes)) fs.writeFileSync(path.join(dir, file), change(fs.readFileSync(path.join(dir, file), 'utf8')));
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '-m', 'feature']);
    }
    body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs dry-check in a folder.
 * @param {string} dir
 * @param {string[]} args
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function run(dir, args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
}

const DRIFTED = {
  js: [
    { file: 'server/app.js', text: "const express = require('express');\nconst { pool } = require('./db');\n\nconst app = express();\n\nasync function createInvoice(req, res) {\n  const body = req.body;\n  if (typeof body.amount !== 'number') throw new Error('amount');\n  const row = { customer: body.customer, amount: body.amount, note: body.note, due: body.due };\n  const result = await pool.query('INSERT INTO invoices (customer, amount, note, due) VALUES ($1, $2, $3, $4) RETURNING id', [row.customer, row.amount, row.note, row.due]);\n  const saved = result.rows[0];\n  res.status(201).json({ id: saved.id, customer: row.customer, amount: row.amount });\n}\n\nasync function createCreditNote(req, res) {\n  const body = req.body;\n  const row = { customer: body.customer, amount: body.amount, note: body.note, due: body.due };\n  const result = await pool.query('INSERT INTO credit_notes (customer, amount, note, due) VALUES ($1, $2, $3, $4) RETURNING id', [row.customer, row.amount, row.note, row.due]);\n  const saved = result.rows[0];\n  res.status(201).json({ id: saved.id, customer: row.customer, amount: row.amount });\n}\n\napp.post('/invoices', createInvoice);\napp.post('/credit-notes', createCreditNote);\n\nmodule.exports = app;\n" },
    JS_DB,
  ],
  py: [
    { file: 'app/__init__.py', text: '' },
    { file: 'app/models.py', text: 'from pydantic import BaseModel\n\n\nclass InvoiceIn(BaseModel):\n    customer: str\n    amount: float\n    note: str\n    due: str\n' },
    { file: 'app/billing.py', text: 'import logging\n\nfrom fastapi import APIRouter, HTTPException\nfrom sqlalchemy import text\nfrom sqlalchemy.ext.asyncio import AsyncSession\n\nfrom app.models import InvoiceIn\n\nrouter = APIRouter()\nlogger = logging.getLogger(__name__)\n\n\n@router.post("/invoices")\nasync def create_invoice(body: InvoiceIn, session: AsyncSession):\n    if body.amount < 0:\n        raise HTTPException(status_code=422, detail="amount")\n    row = {"customer": body.customer, "amount": body.amount, "note": body.note, "due": body.due}\n    result = await session.execute(text("INSERT INTO invoices (customer, amount, note, due) VALUES (:customer, :amount, :note, :due) RETURNING id"), row)\n    saved = result.one()\n    await session.commit()\n    view = {"id": saved.id, "customer": row["customer"], "amount": row["amount"]}\n    logger.info("saved %s", view["id"])\n    return view\n\n\n@router.post("/credit-notes")\nasync def create_credit_note(body: InvoiceIn, session: AsyncSession):\n    row = {"customer": body.customer, "amount": body.amount, "note": body.note, "due": body.due}\n    result = await session.execute(text("INSERT INTO credit_notes (customer, amount, note, due) VALUES (:customer, :amount, :note, :due) RETURNING id"), row)\n    saved = result.one()\n    await session.commit()\n    view = {"id": saved.id, "customer": row["customer"], "amount": row["amount"]}\n    logger.info("saved %s", view["id"])\n    return view\n' },
  ],
  cs: [
    { file: 'Api/Models.cs', text: 'using Microsoft.EntityFrameworkCore;\n\npublic class Invoice { public int Id { get; set; } public string Customer { get; set; } public decimal Amount { get; set; } public string Note { get; set; } }\npublic class CreditNote { public int Id { get; set; } public string Customer { get; set; } public decimal Amount { get; set; } public string Note { get; set; } }\npublic class InvoiceRequest { public string Customer { get; set; } public decimal Amount { get; set; } public string Note { get; set; } }\npublic class InvoiceDto { public int Id { get; set; } public string Customer { get; set; } public decimal Amount { get; set; } }\npublic class ShopDb : DbContext { public DbSet<Invoice> Invoices { get; set; } public DbSet<CreditNote> CreditNotes { get; set; } }\n' },
    { file: 'Api/BillingController.cs', text: 'using System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\n\n[ApiController]\n[Route("api/billing")]\npublic class BillingController : ControllerBase\n{\n  private readonly ShopDb _db;\n  public BillingController(ShopDb db) { _db = db; }\n\n  [HttpPost("invoices")]\n  public async Task<IActionResult> CreateInvoice([FromBody] InvoiceRequest request)\n  {\n    if (request.Amount < 0) return BadRequest();\n    var invoice = new Invoice { Customer = request.Customer, Amount = request.Amount, Note = request.Note };\n    _db.Invoices.Add(invoice);\n    await _db.SaveChangesAsync();\n    var view = new InvoiceDto { Id = invoice.Id, Customer = invoice.Customer, Amount = invoice.Amount };\n    return Ok(view);\n  }\n\n  [HttpPost("credit-notes")]\n  public async Task<IActionResult> CreateCreditNote([FromBody] InvoiceRequest request)\n  {\n    var note = new CreditNote { Customer = request.Customer, Amount = request.Amount, Note = request.Note };\n    _db.CreditNotes.Add(note);\n    await _db.SaveChangesAsync();\n    var view = new InvoiceDto { Id = note.Id, Customer = note.Customer, Amount = note.Amount };\n    return Ok(view);\n  }\n}\n' },
  ],
  rs: [
    RS_ERROR,
    { file: 'src/main.rs', text: 'mod billing;\nmod error;\nmod models;\n\nfn main() {}\n' },
    { file: 'src/models.rs', text: 'pub struct NewInvoice {\n    pub customer: String,\n    pub amount: i64,\n    pub note: String,\n}\n\npub struct Invoice {\n    pub id: i64,\n    pub customer: String,\n    pub amount: i64,\n    pub note: String,\n}\n\npub struct InvoiceView {\n    pub id: i64,\n    pub customer: String,\n    pub amount: i64,\n}\n' },
    { file: 'src/billing.rs', text: 'use axum::extract::State;\nuse axum::http::StatusCode;\nuse axum::Json;\nuse sqlx::PgPool;\n\nuse crate::error::AppError;\nuse crate::models::{Invoice, InvoiceView, NewInvoice};\n\n#[post("/invoices")]\npub async fn create_invoice(State(pool): State<PgPool>, Json(body): Json<NewInvoice>) -> Result<(StatusCode, Json<InvoiceView>), AppError> {\n    if body.amount < 0 {\n        return Err(AppError::Invalid("amount".to_string()));\n    }\n    let saved = sqlx::query_as::<_, Invoice>("INSERT INTO invoices (customer, amount, note) VALUES ($1, $2, $3) RETURNING id, customer, amount, note")\n        .bind(&body.customer)\n        .bind(body.amount)\n        .bind(&body.note)\n        .fetch_one(&pool)\n        .await?;\n    let view = InvoiceView { id: saved.id, customer: saved.customer, amount: saved.amount };\n    let location = format!("/invoices/{}", view.id);\n    let customer = view.customer.clone();\n    tracing::info!("saved {} for {}", location, customer);\n    tracing::debug!("amount {}", view.amount);\n    Ok((StatusCode::CREATED, Json(view)))\n}\n\n#[post("/credit-notes")]\npub async fn create_credit_note(State(pool): State<PgPool>, Json(body): Json<NewInvoice>) -> Result<(StatusCode, Json<InvoiceView>), AppError> {\n    let saved = sqlx::query_as::<_, Invoice>("INSERT INTO credit_notes (customer, amount, note) VALUES ($1, $2, $3) RETURNING id, customer, amount, note")\n        .bind(&body.customer)\n        .bind(body.amount)\n        .bind(&body.note)\n        .fetch_one(&pool)\n        .await?;\n    let view = InvoiceView { id: saved.id, customer: saved.customer, amount: saved.amount };\n    let location = format!("/invoices/{}", view.id);\n    let customer = view.customer.clone();\n    tracing::info!("saved {} for {}", location, customer);\n    tracing::debug!("amount {}", view.amount);\n    Ok((StatusCode::CREATED, Json(view)))\n}\n' },
  ],
};

const DRIFTED_COPIES = { js: 'createCreditNote', py: 'create_credit_note', cs: 'BillingController.CreateCreditNote', rs: 'create_credit_note' };

const AUTHORIZED_COPY = {
  js: [
    ['  if (typeof body.amount !== \'number\') throw new Error(\'amount\');\n', ''],
    ["const { pool } = require('./db');\n", "const { pool } = require('./db');\nconst { requireAuth } = require('./auth');\n"],
    ["app.post('/invoices', createInvoice);", "app.post('/invoices', requireAuth, createInvoice);"],
  ],
  py: [
    ['    if body.amount < 0:\n        raise HTTPException(status_code=422, detail="amount")\n', ''],
    ['from fastapi import APIRouter, HTTPException\n', 'from fastapi import APIRouter, HTTPException\nfrom flask_login import login_required\n'],
    ['@router.post("/invoices")\n', '@router.post("/invoices")\n@login_required\n'],
  ],
  cs: [
    ['    if (request.Amount < 0) return BadRequest();\n', ''],
    ['  [HttpPost("invoices")]', '  [Authorize(Roles = "Billing")]\n  [HttpPost("invoices")]'],
  ],
  rs: [
    ['    if body.amount < 0 {\n        return Err(AppError::Invalid("amount".to_string()));\n    }\n', ''],
    ['use crate::models::{Invoice, InvoiceView, NewInvoice};', 'use crate::models::{AuthUser, Invoice, InvoiceView, NewInvoice};'],
    ['pub async fn create_invoice(State(pool): State<PgPool>, ', 'pub async fn create_invoice(State(pool): State<PgPool>, user: AuthUser, '],
    ['pub struct InvoiceView {', 'pub struct AuthUser {\n    pub id: i64,\n}\n\npub struct InvoiceView {'],
  ],
};

/**
 * The drifted pair of a language with the validation taken out of the first copy, so both copies do the same steps,
 * and authorization written on the first copy only, the way its language writes it: middleware in the registration
 * call, a decorator, an attribute or an authenticated-user extractor parameter.
 * @param {string} lang
 * @returns {{file: string, text: string}[]}
 */
function authorizedCopy(lang) {
  const sources = DRIFTED[lang].map((source) => ({ ...source, text: AUTHORIZED_COPY[lang].reduce((text, [from, to]) => text.replace(from, to), source.text) }));
  return lang === 'js' ? [...sources, APPS.js.extra[1]] : sources;
}

const UNWRAP_FORMS = { js: ['bound', 'destructured', 'paren', 'then'], py: ['bound', 'paren'], cs: ['bound', 'paren'], rs: ['bound', 'paren'] };

/**
 * One client function that reads a record by its id through a shared client or pool and returns a field of what comes
 * back, written in one of a language's forms: a field read of the bound result, a destructured field, a field read of
 * the awaited call in place, or a field read in a then callback; or, for the one that returns the whole result, the
 * bound result itself.
 * @param {string} lang
 * @param {number} i
 * @param {string} form
 * @returns {string}
 */
function clientFunction(lang, i, form) {
  const whole = i === 4;
  if (lang === 'js') {
    const call = `http.get(\`/things${i}/\${id}\`)`;
    const body = { bound: `const res = await ${call};\n  return res.data;`, destructured: `const { data } = await ${call};\n  return data;`, paren: `return (await ${call}).data;`, then: `return ${call}.then((res) => res.data);` }[form];
    return `export async function get${i}(id) {\n  ${whole ? `const res = await ${call};\n  return res;` : body}\n}\n`;
  }
  if (lang === 'py') {
    const call = `client.get(f"/things${i}/{id}")`;
    return `async def get_${i}(id):\n    ${whole ? `res = await ${call}\n    return res` : form === 'paren' ? `return (await ${call}).text` : `res = await ${call}\n    return res.text`}\n\n`;
  }
  if (lang === 'cs') {
    const call = `_http.GetAsync($"/things${i}/{id}")`;
    return `  public async Task<HttpContent> Get${i}(int id)\n  {\n    ${whole ? `var res = await ${call};\n    return res;` : form === 'paren' ? `return (await ${call}).Content;` : `var res = await ${call};\n    return res.Content;`}\n  }\n`;
  }
  const call = `sqlx::query_as::<_, Thing>("SELECT id, name FROM things${i} WHERE id = $1").bind(id).fetch_one(pool).await?`;
  return `pub async fn get_${i}(pool: &PgPool, id: i64) -> Result<String, sqlx::Error> {\n    ${whole ? `let row = ${call};\n    Ok(row)` : form === 'paren' ? `Ok(${call}.name)` : `let row = ${call};\n    Ok(row.name)`}\n}\n`;
}

/**
 * Eight client functions of one language over three files, written by clientFunction, with the shared client or pool,
 * the files the language needs and, where a file can go unloaded, one that loads the three, as the rest of an app would.
 * @param {string} lang
 * @param {string} form
 * @returns {{file: string, text: string}[]}
 */
function clientFiles(lang, form) {
  const bodies = [0, 1, 2].map((k) => [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => i % 3 === k).map((i) => clientFunction(lang, i, form)).join('\n'));
  if (lang === 'js') return [...bodies.map((body, k) => ({ file: `client/src/api/a${k}.js`, text: `import { http } from './http';\n\n${body}` })), { file: 'client/src/api/http.js', text: "import axios from 'axios';\nexport const http = axios.create({ baseURL: '/api' });\n" }, { file: 'client/src/api/index.js', text: "import * as a0 from './a0';\nimport * as a1 from './a1';\nimport * as a2 from './a2';\n\nexport default { a0, a1, a2 };\n" }];
  if (lang === 'py') return [...bodies.map((body, k) => ({ file: `app/api/a${k}.py`, text: `from app.http import client\n\n\n${body}` })), { file: 'app/__init__.py', text: '' }, { file: 'app/api/__init__.py', text: 'from app.api.a0 import get_0\nfrom app.api.a1 import get_1\nfrom app.api.a2 import get_2\n' }, { file: 'app/http.py', text: 'import httpx\n\nclient = httpx.AsyncClient()\n' }];
  if (lang === 'cs') return bodies.map((body, k) => ({ file: `Api/Client${k}.cs`, text: `using System.Net.Http;\nusing System.Threading.Tasks;\n\npublic class Client${k}\n{\n  private readonly HttpClient _http;\n  public Client${k}(HttpClient http) { _http = http; }\n\n${body}}\n` }));
  return [...bodies.map((body, k) => ({ file: `src/a${k}.rs`, text: `use sqlx::PgPool;\n\nuse crate::models::Thing;\n\n${body}` })), { file: 'src/models.rs', text: 'pub struct Thing {\n    pub id: i64,\n    pub name: String,\n}\n' }, { file: 'src/main.rs', text: 'mod a0;\nmod a1;\nmod a2;\nmod models;\n\nfn main() {}\n' }];
}

/**
 * A handler that reads every order, through the shared reader or by its own port call, and sends them mapped.
 * @param {string} lang
 * @param {number} i
 * @param {boolean} direct
 * @returns {string}
 */
function listHandler(lang, i, direct) {
  if (lang === 'js') return `router.get('/r${i}', async (req, res) => {\n  ${direct ? "const result = await pool.query('SELECT id, total FROM orders');\n  const rows = result.rows;" : 'const rows = await repo.listOrders();'}\n  res.json(rows.map((row) => ({ id: row.id, total: row.total })));\n});`;
  if (lang === 'py') return `@router.get("/r${i}")\ndef list_${i}(session: Session):\n    rows = ${direct ? 'session.query(Order).all()' : 'list_orders(session)'}\n    return [{"id": row.id, "total": row.total} for row in rows]`;
  if (lang === 'cs') return `  [HttpGet("r${i}")]\n  public async Task<IActionResult> List${i}()\n  {\n    var orders = await ${direct ? '_db.Orders.ToListAsync()' : '_repo.All()'};\n    return Ok(orders.Select(order => new OrderDto { Id = order.Id, Total = order.Total }));\n  }\n`;
  return `#[get("/r${i}")]\npub async fn list_${i}(State(pool): State<PgPool>) -> Result<Json<Vec<OrderView>>, AppError> {\n    let rows = ${direct ? 'sqlx::query_as::<_, Order>("SELECT id, total FROM orders").fetch_all(&pool).await?' : 'repo::list_orders(&pool).await?'};\n    Ok(Json(rows.into_iter().map(OrderView::from).collect()))\n}`;
}

/**
 * A handler that reads every order through the shared reader and sends them, keeping them first in a module-level
 * value or a field of an instance when asked.
 * @param {string} lang
 * @param {number} i
 * @param {boolean} keep
 * @returns {string}
 */
function ownerHandler(lang, i, keep) {
  if (lang === 'js') return `router.get('/r${i}', async (req, res) => {\n  const rows = await repo.listOrders();\n${keep ? '  cache.orders = rows;\n' : ''}  res.json(rows.map((row) => ({ id: row.id, total: row.total })));\n});`;
  if (lang === 'py') return `@router.get("/r${i}")\ndef list_${i}(session: Session):\n    rows = list_orders(session)\n${keep ? '    CACHE["orders"] = rows\n' : ''}    return [{"id": row.id, "total": row.total} for row in rows]`;
  if (lang === 'cs') return `  [HttpGet("r${i}")]\n  public async Task<IActionResult> List${i}()\n  {\n    var orders = await _repo.All();\n${keep ? '    _cache = orders;\n' : ''}    return Ok(orders.Select(order => new OrderDto { Id = order.Id, Total = order.Total }));\n  }\n`;
  if (keep) return `pub struct OrderCache {\n    pub rows: Vec<Order>,\n}\n\nimpl OrderCache {\n    #[get("/r${i}")]\n    pub async fn list_${i}(&mut self, State(pool): State<PgPool>) -> Result<Json<Vec<OrderView>>, AppError> {\n        let rows = repo::list_orders(&pool).await?;\n        self.rows = rows;\n        Ok(Json(self.rows.iter().map(|row| OrderView { id: row.id, total: row.total }).collect()))\n    }\n}`;
  return `#[get("/r${i}")]\npub async fn list_${i}(State(pool): State<PgPool>) -> Result<Json<Vec<OrderView>>, AppError> {\n    let rows = repo::list_orders(&pool).await?;\n    Ok(Json(rows.into_iter().map(OrderView::from).collect()))\n}`;
}

/**
 * A handler that reads every order by its own port call and sends them mapped, with the error handling its
 * language's other handlers do around the call, or with none when asked.
 * @param {string} lang
 * @param {number} i
 * @param {boolean} bare
 * @returns {string}
 */
function edgeHandler(lang, i, bare) {
  if (lang === 'js') {
    const work = "const result = await pool.query('SELECT id, total FROM orders');\n    res.json(result.rows.map((row) => ({ id: row.id, total: row.total })));";
    return `router.get('/r${i}', async (req, res, next) => {\n  ${bare ? work.replace('\n    ', '\n  ') : `try {\n    ${work}\n  } catch (error) {\n    next(error);\n  }`}\n});`;
  }
  if (lang === 'py') {
    const work = 'result = await session.execute(text("SELECT id, total FROM orders"))\n    rows = result.all()';
    return `@router.get("/r${i}")\nasync def list_${i}(session: AsyncSession):\n    ${bare ? work : `try:\n        ${work.replace('\n    ', '\n        ')}\n    except Exception as error:\n        raise HTTPException(status_code=500) from error`}\n    return [{"id": row.id, "total": row.total} for row in rows]`;
  }
  if (lang === 'cs') {
    const work = 'var orders = await _db.Orders.ToListAsync();\n      return Ok(orders.Select(order => new OrderDto { Id = order.Id, Total = order.Total }));';
    return `  [HttpGet("r${i}")]\n  public async Task<IActionResult> List${i}()\n  {\n    ${bare ? work.replace('\n      ', '\n    ') : `try\n    {\n      ${work}\n    }\n    catch (DbUpdateException)\n    {\n      return StatusCode(500);\n    }`}\n  }\n`;
  }
  return `#[get("/r${i}")]\npub async fn list_${i}(State(pool): State<PgPool>) -> Result<Json<Vec<OrderView>>, AppError> {\n    let rows = sqlx::query_as::<_, Order>("SELECT id, total FROM orders").fetch_all(&pool).await${bare ? '' : '.map_err(AppError::from)'}?;\n    Ok(Json(rows.into_iter().map(OrderView::from).collect()))\n}`;
}

/**
 * A handler that reads one user by the id in its route and sends some of its fields, the password hash too when
 * asked.
 * @param {string} lang
 * @param {number} i
 * @param {boolean} leak
 * @returns {string}
 */
function shapeHandler(lang, i, leak) {
  if (lang === 'js') return `router.get('/r${i}/:id', async (req, res) => {\n  const result = await pool.query('SELECT id, name, password_hash FROM users WHERE id = $1', [req.params.id]);\n  const user = result.rows[0];\n  res.json({ id: user.id, name: user.name${leak ? ', passwordHash: user.password_hash' : ''} });\n});`;
  if (lang === 'py') return `@router.get("/r${i}/{user_id}")\ndef get_${i}(user_id: int, session: Session):\n    user = session.query(User).filter_by(id=user_id).one()\n    return {"id": user.id, "name": user.name${leak ? ', "password_hash": user.password_hash' : ''}}`;
  if (lang === 'cs') return `  [HttpGet("r${i}/{id}")]\n  public async Task<IActionResult> Get${i}(int id)\n  {\n    var user = await _db.Users.FirstOrDefaultAsync(item => item.Id == id);\n    return Ok(new { Id = user.Id, Name = user.Name${leak ? ', PasswordHash = user.PasswordHash' : ''} });\n  }\n`;
  return `#[get("/r${i}/:id")]\npub async fn get_${i}(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<${leak ? 'UserFull' : 'UserView'}>, AppError> {\n    let user = sqlx::query_as::<_, User>("SELECT id, name, password_hash FROM users WHERE id = $1").bind(id).fetch_one(&pool).await?;\n    Ok(Json(${leak ? 'UserFull { id: user.id, name: user.name, password_hash: user.password_hash }' : 'UserView { id: user.id, name: user.name }'}))\n}`;
}

/**
 * A handler that writes the order in the request body to the store, behind an authorization check when asked: a
 * middleware argument, a login dependency, an [Authorize] attribute or an authenticated-user extractor.
 * @param {string} lang
 * @param {number} i
 * @param {boolean} guarded
 * @returns {string}
 */
function writeHandler(lang, i, guarded) {
  if (lang === 'js') return `router.post('/r${i}'${guarded ? ', requireAuth' : ''}, async (req, res) => {\n  await pool.query('INSERT INTO orders (total) VALUES ($1)', [req.body.total]);\n  res.status(201).end();\n});`;
  if (lang === 'py') return `@router.post("/r${i}")\nasync def create_${i}(body: OrderIn, session: AsyncSession${guarded ? ', login=Depends(require_login)' : ''}):\n    await session.execute(text("INSERT INTO orders (total) VALUES (:total)"), {"total": body.total})\n    return {"saved": True}`;
  if (lang === 'cs') return `${guarded ? '  [Authorize]\n' : ''}  [HttpPost("r${i}")]\n  public async Task<IActionResult> Create${i}([FromBody] OrderRequest request)\n  {\n    _db.Orders.Add(new Order { Total = request.Total });\n    await _db.SaveChangesAsync();\n    return Ok();\n  }\n`;
  return `#[post("/r${i}")]\npub async fn create_${i}(State(pool): State<PgPool>, ${guarded ? 'user: AuthUser, ' : ''}Json(body): Json<NewOrder>) -> Result<StatusCode, AppError> {\n    sqlx::query("INSERT INTO orders (total) VALUES ($1)").bind(body.total).execute(&pool).await?;\n    Ok(StatusCode::CREATED)\n}`;
}

/**
 * Seven data records of one language, each with an id and a creation time, all but Invoice naming it the usual way.
 * @param {string} lang
 * @returns {{file: string, text: string}[]}
 */
function recordFiles(lang) {
  const names = ['Order', 'Customer', 'Invoice', 'Supplier', 'Product', 'Payment', 'Shipment'];
  const odd = (name) => name === 'Invoice';
  if (lang === 'js') return [{ file: 'src/models.ts', text: names.map((name) => `export interface ${name} {\n  id: number;\n  ${odd(name) ? 'dateCreated' : 'createdAt'}: string;\n}\n`).join('\n') }];
  if (lang === 'py') return [{ file: 'app/models.py', text: `from dataclasses import dataclass\n\n\n${names.map((name) => `@dataclass\nclass ${name}:\n    id: int\n    ${odd(name) ? 'date_created' : 'created_at'}: str\n`).join('\n\n')}` }];
  if (lang === 'cs') return [{ file: 'Models/Entities.cs', text: names.map((name) => `public class ${name}\n{\n    public int Id { get; set; }\n    public string ${odd(name) ? 'DateCreated' : 'CreatedAt'} { get; set; }\n}\n`).join('\n') }];
  return [{ file: 'src/models.rs', text: names.map((name) => `pub struct ${name} {\n    pub id: i64,\n    pub ${odd(name) ? 'date_created' : 'created_at'}: String,\n}\n`).join('\n') }];
}

module.exports = {
  async 'drifted-copy: two near-copies where one leaves out the validation the other does, in every language'() {
    for (const lang of LANGUAGES) {
      const result = await check(DRIFTED[lang]);
      const drifted = [...result.findings, ...result.review].filter((finding) => finding.rule === 'drifted-copy');
      assert.deepStrictEqual(drifted.map((finding) => `${finding.level} ${finding.function} ${finding.missing.join()}`), [`gate ${DRIFTED_COPIES[lang]} VALIDATE`], lang);
      const [finding] = drifted;
      assert.ok(finding.text.some((line) => line.includes('are near-copies') && line.includes(`but ${DRIFTED_COPIES[lang]} never does VALIDATE`)), `${lang}: ${finding.text.join('\n')}`);
      assert.strictEqual(finding.related.duplication.functions[0].function, DRIFTED_COPIES[lang], lang);
      assert.strictEqual(finding.related.duplicationGroup, 1, `${lang}: the finding names the duplication group of the pair`);
      assert.ok(result.tags.some((tag) => tag.duplicationGroup === 1 && tag.tag === 'drifted copy'), `${lang}: the duplication group is tagged`);
      assert.ok(result.eligible >= 2 && result.deviating >= 1, `${lang}: the pair is compared with no group of minGroup flows: ${result.eligible} ${result.deviating}`);
      assert.strictEqual(result.judgedGroups, 0, lang);
    }
  },

  async 'drifted-copy: an identical pair is compared and counts as eligible but makes no finding, and the rule can be turned off'() {
    const same = DRIFTED.js.map((source) => ({ ...source, text: source.text.replace("  if (typeof body.amount !== 'number') throw new Error('amount');\n", '') }));
    const result = await check(same);
    assert.deepStrictEqual([ruleTexts(result, 'drifted-copy'), result.eligible, result.deviating], [[], 4, 0], 'each copy has a store write and a response flow');
    const off = await check(DRIFTED.js, { rules: { 'drifted-copy': 'off' } });
    assert.deepStrictEqual([ruleTexts(off, 'drifted-copy'), off.deviating], [[], 0]);
    const review = await check(DRIFTED.js, { rules: { 'drifted-copy': 'review' } });
    assert.deepStrictEqual([ruleTexts(review, 'drifted-copy'), review.deviating], [['review createCreditNote VALIDATE'], 0]);
  },

  async 'drifted-copy: authorization written as middleware, a decorator, an attribute or an extractor parameter on one copy only, in every language'() {
    for (const lang of LANGUAGES) {
      assert.ok(AUTHORIZED_COPY[lang].every(([from]) => DRIFTED[lang].some((source) => source.text.includes(from))), `${lang}: every change applies`);
      const result = await check(authorizedCopy(lang));
      assert.deepStrictEqual(ruleTexts(result, 'drifted-copy'), [`review ${DRIFTED_COPIES[lang]} AUTHORIZE`], lang);
      const finding = result.review.find((item) => item.rule === 'drifted-copy');
      assert.strictEqual(finding.confidence, 'heuristic', `${lang}: authorization is read from names, so it never gates`);
      assert.ok(finding.text.some((line) => line.includes(`but ${DRIFTED_COPIES[lang]} never does AUTHORIZE`)), `${lang}: ${finding.text.join('\n')}`);
    }
    const open = authorizedCopy('cs').map((source) => ({ ...source, text: source.text.replace('  [HttpPost("credit-notes")]', '  [AllowAnonymous]\n  [HttpPost("credit-notes")]') }));
    assert.deepStrictEqual(ruleTexts(await check(open), 'drifted-copy'), [], 'a copy marked for anonymous access made a choice');
  },

  async 'same-data-different-route: the one handler that reads a table itself where the others use the shared reader, in every language'() {
    const expected = { js: '(callback to router.get)', py: 'list_3', cs: 'C0Controller.List3', rs: 'list_3' };
    for (const lang of LANGUAGES) {
      const result = await check(app(lang, 8, (i) => listHandler(lang, i, i === 3)));
      const found = [...result.findings, ...result.review].filter((finding) => finding.rule === 'same-data-different-route');
      assert.deepStrictEqual(found.map((finding) => `${finding.level} ${finding.function} ${finding.line > 0}`), [`review ${expected[lang]} true`], lang);
      assert.ok(found[0].extra[0].startsWith('by its own port call'), `${lang}: ${found[0].extra[0]}`);
      assert.ok(found[0].text.some((line) => /^7 of 8 functions that read \S+ reach it through /.test(line)), `${lang}: ${found[0].text.join('\n')}`);
      const consistent = await check(app(lang, 8, (i) => listHandler(lang, i, false)));
      assert.deepStrictEqual(ruleTexts(consistent, 'same-data-different-route'), [], `${lang}: one route, no finding`);
    }
  },

  async 'data-owner: the one handler that keeps the rows it reads where the others keep them local, in every language'() {
    const expected = { js: '(callback to router.get) kept in a module-level value', py: 'list_5 kept in a module-level value', cs: 'C2Controller.List5 kept in a field of an instance', rs: 'OrderCache::list_5 kept in a field of an instance' };
    for (const lang of LANGUAGES) {
      const result = await check(app(lang, 8, (i) => ownerHandler(lang, i, i === 5)));
      assert.deepStrictEqual(ruleTexts(result, 'data-owner'), [`review ${expected[lang]}`], lang);
      const finding = result.review.find((item) => item.rule === 'data-owner');
      assert.ok(finding.text.some((line) => line.startsWith('7 of 8 functions that read ') && line.includes('keep it in a local value')), `${lang}: ${finding.text.join('\n')}`);
    }
  },

  async 'edge-handling: the one entry that shows no error handling on a port where the others handle errors, for review, and none for a Rust entry that hands its failure on with ? where the others also convert it'() {
    const expected = { js: 'review (callback to router.get) HANDLE', py: 'review list_6 PROPAGATE', cs: 'review C0Controller.List6 HANDLE' };
    assert.deepStrictEqual(ruleTexts(await check(app('rs', 8, (i) => edgeHandler('rs', i, i === 6))), 'edge-handling'), [], 'rs: any way of handling a failure counts');
    for (const lang of LANGUAGES.filter((name) => name !== 'rs')) {
      const result = await check(app(lang, 8, (i) => edgeHandler(lang, i, i === 6)));
      const found = ruleTexts(result, 'edge-handling');
      assert.deepStrictEqual(found, [expected[lang]], lang);
      const finding = result.review.find((item) => item.rule === 'edge-handling');
      assert.ok(finding.text.some((line) => /^On port \S+, 7 of 8 functions show errors handled with /.test(line)), `${lang}: ${finding.text.join('\n')}`);
      const gated = await check(app(lang, 8, (i) => edgeHandler(lang, i, i === 6)), { rules: { 'edge-handling': 'off' } });
      assert.deepStrictEqual(ruleTexts(gated, 'edge-handling'), [], `${lang}: the rule level turns it off`);
    }
  },

  async 'edge-handling: the one client function that returns the whole result of an HTTP call where the others read a field from it, and none for a store read, whose result is the record itself'() {
    const expected = { js: 'review get4 unwrap', py: 'review get_4 unwrap', cs: 'review Client1.Get4 unwrap' };
    for (const form of UNWRAP_FORMS.rs) assert.deepStrictEqual(ruleTexts(await check(clientFiles('rs', form)), 'edge-handling'), [], `rs ${form}: a field of a record read from the store is no envelope`);
    for (const lang of LANGUAGES.filter((name) => name !== 'rs')) {
      for (const form of UNWRAP_FORMS[lang]) {
        const result = await check(clientFiles(lang, form));
        assert.deepStrictEqual(ruleTexts(result, 'edge-handling'), [expected[lang]], `${lang} ${form}`);
        const finding = result.review.find((item) => item.rule === 'edge-handling');
        assert.ok(finding.text.some((line) => /^On port \S+, 7 of 8 functions show a field read from what comes back, like \.data; \S+ shows what comes back used whole, with no field read from it\.$/.test(line)), `${lang} ${form}: ${finding.text.join('\n')}`);
        assert.strictEqual(result.eligible, 8, `${lang} ${form}: calls on the port that only return what comes back are compared on it`);
      }
    }
    const caller = [...clientFiles('js', 'bound'), { file: 'client/src/api/use.js', text: "import { get4 } from './a1';\n\nexport async function show(id) {\n  const res = await get4(id);\n  console.log(res.data);\n}\n" }];
    assert.deepStrictEqual(ruleTexts(await check(caller), 'edge-handling'), [], 'a caller that reads .data from what get4 hands back unwraps it');
  },

  'edge-handling: the shared fetch wrapper and a handler that awaits a reader returning the query promise show what they do'() {
    withRepo('js', null, (dir) => {
      const json = JSON.parse(run(dir, ['--all', '--json', ...SMALL_ARGS]).stdout);
      const edges = [...json.consistency.findings, ...json.consistency.review].filter((finding) => finding.rule === 'edge-handling').map((finding) => `${finding.function} ${[...finding.missing, ...finding.extra].join()}`).sort();
      assert.ok(!edges.includes('request PARSE'), `request parses what comes back in the flows it returns to its callers: ${edges}`);
      assert.ok(!edges.includes('(callback to router.get) await'), `GET /customers awaits listCustomers, which returns the query promise: ${edges}`);
      assert.deepStrictEqual(edges, ['(callback to router.delete) SWALLOW', 'OrderHistory > (callback to useEffect) await'], 'a null guard is asked only of a read known to give one record, the one handler that swallows the failure of its delete is rare in any group, and the customer read sent with no projection is reported once, by missing-step');
      assert.ok([...json.consistency.findings, ...json.consistency.review].some((finding) => finding.rule === 'missing-step' && finding.missing.includes('MAP') && finding.function === '(callback to router.get)'), 'missing-step reports the unprojected customer read');
    });
  },

  async 'edge-handling: a C# reader that returns the query Task to an action that awaits it counts as awaited'() {
    const repo = (bare) => ({ file: 'Api/Models.cs', text: `using System.Collections.Generic;\nusing System.Linq;\nusing System.Threading.Tasks;\nusing Microsoft.EntityFrameworkCore;\n\npublic class Order { public int Id { get; set; } public decimal Total { get; set; } }\npublic class OrderDto { public int Id { get; set; } public decimal Total { get; set; } }\npublic class ShopDb : DbContext { public DbSet<Order> Orders { get; set; } }\npublic class OrderRepo\n{\n  private readonly ShopDb _db;\n  public OrderRepo(ShopDb db) { _db = db; }\n${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (i === bare ? `  public Task<List<Order>> All${i}() { return _db.Orders.Where(o => o.Total > ${i}).ToListAsync(); }\n` : `  public async Task<List<Order>> All${i}() { return await _db.Orders.Where(o => o.Total > ${i}).ToListAsync(); }\n`)).join('')}}\n` });
    const actions = (blocking) => [0, 1, 2].map((k) => ({ file: `Api/C${k}Controller.cs`, text: `using System.Linq;\nusing System.Threading.Tasks;\nusing Microsoft.AspNetCore.Mvc;\n\n[ApiController]\n[Route("api/c${k}")]\npublic class C${k}Controller : ControllerBase\n{\n  private readonly OrderRepo _repo;\n  public C${k}Controller(OrderRepo repo) { _repo = repo; }\n\n${[0, 1, 2, 3, 4, 5, 6, 7].filter((i) => i % 3 === k).map((i) => `  [HttpGet("r${i}")]\n  public async Task<IActionResult> List${i}()\n  {\n    var orders = ${i === blocking ? `_repo.All${i}().Result` : `await _repo.All${i}()`};\n    return Ok(orders.Select(order => new OrderDto { Id = order.Id, Total = order.Total }));\n  }\n`).join('\n')}}\n` }));
    assert.deepStrictEqual(ruleTexts(await check([repo(4), ...actions(-1)]), 'edge-handling'), [], 'the action awaits the Task All4 returns');
    assert.deepStrictEqual(ruleTexts(await check([repo(4), ...actions(4)]), 'edge-handling'), ['review C1Controller.List4 await'], 'nobody awaits the Task, the action blocks on it');
  },

  async 'shape-drift: the one response of a user that also sends the password hash, in every language'() {
    const leaked = { js: 'passwordHash', py: 'password_hash', cs: 'PasswordHash', rs: 'password_hash' };
    const names = { js: '(callback to router.get)', py: 'get_2', cs: 'C2Controller.Get2', rs: 'get_2' };
    for (const lang of LANGUAGES) {
      const result = await check(app(lang, 8, (i) => shapeHandler(lang, i, i === 2)));
      assert.deepStrictEqual(ruleTexts(result, 'shape-drift'), [`review ${names[lang]} ${leaked[lang]}`], lang);
      const finding = result.review.find((item) => item.rule === 'shape-drift');
      assert.ok(finding.text.some((line) => line.startsWith(`It sends ${leaked[lang]}, which none of the other 7 functions`)), `${lang}: ${finding.text.join('\n')}`);
      const same = await check(app(lang, 8, (i) => shapeHandler(lang, i, false)));
      assert.deepStrictEqual(ruleTexts(same, 'shape-drift'), [], `${lang}: one shape, no finding`);
    }
  },

  async 'shape-drift: a synonym from the small table across different data, data where the other literal objects say items'() {
    const js = app('js', 9, (i) => `router.get('/r${i}', async (req, res) => {\n  const result = await pool.query('SELECT id FROM table${i}');\n  res.json({ ${i === 7 ? 'data' : 'items'}: result.rows.map((row) => ({ id: row.id })), total: result.rows.length });\n});`);
    const jsResult = await check(js);
    assert.deepStrictEqual(ruleTexts(jsResult, 'shape-drift'), ['review (callback to router.get) items, data']);
    assert.ok(jsResult.review.find((finding) => finding.rule === 'shape-drift').text.includes('It names data what 8 of 9 objects handed to response name items.'));
    const py = app('py', 9, (i) => `@router.get("/r${i}")\nasync def list_${i}(session: AsyncSession):\n    result = await session.execute(text("SELECT id FROM table${i}"))\n    rows = result.all()\n    return {"${i === 7 ? 'results' : 'items'}": [{"id": row.id} for row in rows], "total": len(rows)}`);
    assert.deepStrictEqual(ruleTexts(await check(py), 'shape-drift'), ['review list_7 items, results']);
    const same = app('js', 9, (i) => `router.get('/r${i}', async (req, res) => {\n  const rows = await repo.listOrders();\n  res.json({ ${i === 7 ? 'data' : 'items'}: rows.map((row) => ({ id: row.id })), total: rows.length });\n});`);
    assert.deepStrictEqual(ruleTexts(await check(same), 'shape-drift'), ['review (callback to router.get) items, data'], 'one data identity: reported once, by the field sets');
  },

  async 'field-vocabulary: the one record that names its creation time differently, in every language'() {
    const expected = { js: 'date_created', py: 'date_created', cs: 'date_created', rs: 'date_created' };
    for (const lang of LANGUAGES) {
      const result = await check(recordFiles(lang));
      assert.deepStrictEqual(ruleTexts(result, 'field-vocabulary'), [`review Invoice ${expected[lang]}`], lang);
      const finding = result.review.find((item) => item.rule === 'field-vocabulary');
      assert.deepStrictEqual([finding.confidence, finding.group, finding.usual.share], ['heuristic', 'record records', '6/7'], lang);
      assert.ok(finding.text.includes('6 of 7 call it created_at; Invoice calls it date_created.'), `${lang}: ${finding.text.join('\n')}`);
      const gated = await check(recordFiles(lang), { rules: { 'field-vocabulary': 'gate' } });
      assert.deepStrictEqual([gated.findings.length, ruleTexts(gated, 'field-vocabulary')], [0, [`review Invoice ${expected[lang]}`]], `${lang}: names only, so never gated`);
    }
  },

  async 'field-vocabulary: a record with the usual name and a related field beside it names the idea the usual way'() {
    const names = ['Order', 'Customer', 'Invoice', 'Supplier', 'Product', 'Payment', 'Shipment'];
    const audit = names.map((name) => `public class ${name}\n{\n    public int Id { get; set; }\n    public string ${name === 'Payment' ? 'DateCreated' : 'CreatedAt'} { get; set; }\n${['Order', 'Payment'].includes(name) ? '    public string CreatedBy { get; set; }\n' : ''}}\n`).join('\n');
    const result = await check([{ file: 'Models/Entities.cs', text: audit }]);
    assert.deepStrictEqual(ruleTexts(result, 'field-vocabulary'), ['review Payment date_created'], 'CreatedBy says who, not when');
    assert.ok(result.review[0].text.includes('6 of 7 call it created_at; Payment calls it date_created.'), result.review[0].text.join('\n'));
    const state = names.map((name, i) => `export interface ${name}State {\n  items: ${name}[];\n  ${i === 3 ? 'isFetching' : 'loading'}: boolean;\n${i === 1 ? '  saving: boolean;\n' : ''}  error: string | null;\n${i === 2 ? '  errorCode: number | null;\n' : ''}}\n`).join('\n') + names.map((name) => `export interface ${name} { id: number; }\n`).join('');
    assert.deepStrictEqual(ruleTexts(await check([{ file: 'src/state.ts', text: state }]), 'field-vocabulary'), ['review SupplierState is_fetching'], 'loading beside saving and error beside errorCode use the usual names');
  },

  async 'missing-authorization: the one write endpoint with no authorization where the others have it, in every language'() {
    const names = { js: '(callback to router.post)', py: 'create_4', cs: 'C1Controller.Create4', rs: 'create_4' };
    for (const lang of LANGUAGES) {
      const result = await check(app(lang, 8, (i) => writeHandler(lang, i, i !== 4)));
      assert.deepStrictEqual(ruleTexts(result, 'missing-authorization'), [`review ${names[lang]} AUTHORIZE`], lang);
      const finding = result.review.find((item) => item.rule === 'missing-authorization');
      assert.deepStrictEqual([finding.confidence, finding.usual.share], ['heuristic', '7/8'], lang);
      const open = await check(app(lang, 8, (i) => writeHandler(lang, i, false)));
      assert.deepStrictEqual(ruleTexts(open, 'missing-authorization'), [], `${lang}: no entry authorizes, so none is missing`);
      const assumed = await check(app(lang, 8, (i) => writeHandler(lang, i, i !== 4)), { assume: { AUTHORIZE: ['external'] } });
      assert.deepStrictEqual(ruleTexts(assumed, 'missing-authorization'), [], `${lang}: a global policy the config assumes covers it`);
    }
  },

  async 'review findings on code an ignore comment leaves out are suppressed with its reason and never vote'() {
    const marked = app('js', 8, (i) => `${i === 2 ? '// dry-check-ignore-consistency admin view\n' : ''}${shapeHandler('js', i, i === 2)}`);
    const result = await check(marked);
    assert.deepStrictEqual(ruleTexts(result, 'shape-drift'), ['suppressed (callback to router.get) passwordHash']);
    assert.deepStrictEqual(result.suppressed.find((finding) => finding.rule === 'shape-drift').suppressed, { reason: 'admin view' });
    const owners = await check(app('py', 8, (i) => `${i === 5 ? '# dry-check-ignore-consistency warm cache\n' : ''}${ownerHandler('py', i, i === 5)}`));
    assert.deepStrictEqual(ruleTexts(owners, 'data-owner'), ['suppressed list_5 kept in a module-level value']);
  },

  'the whole-codebase report ties the drifted copy to its duplication group in both reports'() {
    withRepo('py', null, (dir) => {
      fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: CORE }));
      const json = JSON.parse(run(dir, ['--all', '--json', ...SMALL_ARGS]).stdout);
      const drifted = json.consistency.findings.filter((finding) => finding.rule === 'drifted-copy');
      assert.deepStrictEqual(drifted.map((finding) => `${finding.function} ${finding.missing.join()} ${finding.related.duplicationGroup}`), ['create_customer TRANSACTION 1', 'create_order VALIDATE 1']);
      assert.deepStrictEqual(json.consistency.tags.map((tag) => `${tag.duplicationGroup} ${tag.tag}`), ['1 drifted copy', '1 drifted copy']);
      assert.deepStrictEqual(Object.keys(json.groups[0]), ['cost', 'kind', 'members', 'sharedSteps'], 'the duplication groups keep their JSON');
      const text = run(dir, ['--all', ...SMALL_ARGS]).stdout;
      assert.ok(text.includes('\n   consistency: drifted copy: create_order leaves out VALIDATE where the other copy does not (app/routers/orders.py:40, external.body -> store.write.create (one)).\n'), text);
      assert.ok(text.includes('\n2 notes shared with the duplication report:\n   duplication group 1: drifted copy: create_customer leaves out TRANSACTION'), text);
      assert.ok(text.includes('   The two functions are duplication group 1: share the code once and keep the step in it.'), text);
    });
  },

  'the whole-codebase report tags look-alike handlers as consistent but copied and as matching the usual handling'() {
    withRepo('cs', null, (dir) => {
      const json = JSON.parse(run(dir, ['--all', '--json', ...SMALL_ARGS]).stdout);
      assert.deepStrictEqual(json.consistency.tags.map((tag) => `${tag.duplicationGroup} ${tag.tag} ${tag.consistencyGroup}`), ['1 consistent but copied store.read -> response', '1 matches the usual handling store.read -> response']);
      const missingMap = [...json.consistency.findings, ...json.consistency.review].find((finding) => finding.function === 'CustomersController.Get' && finding.rule === 'missing-step');
      assert.deepStrictEqual([missingMap.related, missingMap.text[missingMap.text.length - 1]], [{ duplicationGroup: 1 }, 'The usual handling is copied in 2 places (duplication group 1): extract it and call it here.']);
      const text = run(dir, ['--all', ...SMALL_ARGS]).stdout;
      assert.ok(text.includes('\n   consistency: consistent but copied: NULL_GUARD, part of the usual way of store.read -> response, is done by near-copies OrdersController.Get, SuppliersController.Get; extract the shared handling.\n'), text);
      assert.ok(text.includes('\n   consistency: matches the usual handling of store.read -> response (C#, server side): NULL_GUARD > MAP.\n'), text);
      const only = JSON.parse(run(dir, ['--all', '--json', '--only', 'duplication']).stdout);
      assert.ok(!('consistency' in only) && !run(dir, ['--all', '--only', 'duplication']).stdout.includes('consistency:'), 'a duplication-only run shows no tags');
    });
  },

  'a branch comparison notes the drifted copy on the near-copy it lists'() {
    const original = fs.readFileSync(path.join(FIXTURES, 'py', 'app', 'routers', 'orders.py'), 'utf8');
    const thin = original.replace(/ {4}if not body\.lines:\n.*\n {4}created = repo\.insert_order\(body\)\n {4}view = to_order_view\(created\)\n {4}return view\n/, '    return repo.insert_order(body)\n');
    assert.notStrictEqual(thin, original);
    withRepo('py', { 'app/routers/orders.py': () => original }, (dir) => {
      fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: CORE }));
      const text = run(dir, ['fixture', ...SMALL_ARGS]).stdout;
      assert.ok(/\n {6}consistency: drifted copy, create_order leaves out VALIDATE where the other copy does not \(external\.body -> store\.write\.create \(one\)\)\n/.test(text), text);
      const json = JSON.parse(run(dir, ['fixture', '--json', ...SMALL_ARGS]).stdout);
      const match = json.findings.flatMap((item) => item.matches).find((item) => item.driftedCopies && item.driftedCopies.length);
      assert.ok(match, JSON.stringify(json.findings));
      assert.deepStrictEqual(match.driftedCopies.map((item) => `${item.function} ${[...item.missing, ...item.extra].join()}`).sort(), ['create_customer TRANSACTION', 'create_order VALIDATE']);
      assert.deepStrictEqual(json.consistency.tags, [], 'a branch comparison lists no duplication groups to tag');
      const only = JSON.parse(run(dir, ['fixture', '--json', '--only', 'duplication']).stdout);
      assert.ok(only.findings.every((item) => item.matches.every((each) => !('driftedCopies' in each))), 'a duplication-only run adds nothing to its matches');
    }, { 'app/routers/orders.py': () => thin });
  },

  'the new rules can be named in the config file'() {
    withRepo('cs', null, (dir) => {
      fs.writeFileSync(path.join(dir, '.drycheckrc.json'), JSON.stringify({ consistency: { rules: { 'drifted-copy': 'review', 'same-data-different-route': 'off', 'data-owner': 'review', 'shape-drift': 'off', 'field-vocabulary': 'off', 'missing-authorization': 'review', 'edge-handling:NULL_GUARD': 'gate' } } }));
      const result = run(dir, ['--all', '--json']);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(!JSON.parse(result.stdout).consistency.review.some((finding) => finding.rule === 'field-vocabulary'), 'field-vocabulary is off');
    });
  },
};
