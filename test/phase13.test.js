const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fingerprint } = require('../src/core');
const { prepare, languageOf, sourceFiles, flowOnlyFiles, extractFlow } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');

/**
 * The consistency input of some source texts: a component read for the consistency check only through extractFlow,
 * any other file through a full fingerprint.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<object[]>}
 */
async function inputsOf(sources) {
  await prepare(sources.map((source) => source.file));
  return sources.map(({ file, text }) => (flowOnlyFiles([file], false).length ? extractFlow(file, text) : fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow));
}

/**
 * The flows of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @param {object} [options] flow options, like recognizers
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources, options = {}) {
  return buildFlows(await inputsOf(sources), options);
}

/**
 * The port calls of some flows in short form: name, port, class, direction and the checks and cardinality a known
 * library gives.
 * @param {ReturnType<typeof buildFlows>} flows
 * @returns {string[]}
 */
function portCalls(flows) {
  return flows.portCalls.map((call) => `${call.name} ${call.port} ${call.class} ${call.direction || '-'}${call.cardinality ? ` ${call.cardinality}` : ''}${call.checks ? ` ${call.checks.join(',')}` : ''}`);
}

/**
 * The local flows of one function in short form: source, operations and sink.
 * @param {ReturnType<typeof buildFlows>} flows
 * @param {string} name the function's name
 * @returns {string[]}
 */
function localOf(flows, name) {
  return flows.functions.filter((fn) => fn.name === name).flatMap((fn) => fn.flows.map((flow) => `${flow.source.kind} ${flow.ops.map((op) => op.op).join('>') || '-'} ${flow.sink.kind}${flow.into ? ' into' : flow.nested ? ' nested' : ''}`));
}

const CLI = path.join(__dirname, '..', 'bin', 'dry-check.js');

/**
 * Runs a test body with a git repo in a temporary folder holding some source texts in one commit on branch main, and
 * removes the repo afterwards.
 * @param {{file: string, text: string}[]} sources
 * @param {(dir: string, run: (args: string[]) => object) => void} body run gives what dry-check prints with --json
 */
function withSources(sources, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-check-phase13-'));
  try {
    for (const { file, text } of sources) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git(['init', '-q', '-b', 'main']);
    git(['add', '-A']);
    git(['-c', 'user.name=dry-check', '-c', 'user.email=dry-check@example.invalid', 'commit', '-q', '-m', 'sources']);
    body(dir, (args) => {
      const result = spawnSync(process.execPath, [CLI, ...args, '--json'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
      assert.ok(result.status === 0 || result.status === 1, result.stderr);
      return JSON.parse(result.stdout);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const VUE_API = { file: 'src/orders/api.js', text: "import API from '@/api';\n\nexport default {\n  getAll(options) {\n    return API.get('/orders', { params: options });\n  },\n};\n" };
const VUE_BASE = { file: 'src/api.js', text: "import axios from 'axios';\n\nconst instance = axios.create({ baseURL: '/api/v1' });\n\nexport default instance;\n" };
const VUE_COMPONENT = {
  file: 'src/orders/OrderList.vue',
  text: '<template>\n  <div v-for="order in items">{{ order.name }}</div>\n</template>\n\n<script>\nimport OrderApi from "@/orders/api"\n\nexport default {\n  data() {\n    return { items: [] }\n  },\n  created() {\n    OrderApi.getAll({}).then((response) => {\n      this.items = response.data.items\n    })\n  },\n}\n</script>\n',
};

module.exports = {
  async 'components and global usings are read for the consistency check only, outside skipped folders and tests'() {
    const listed = ['src/App.vue', 'src/a.svelte', 'src/a.js', 'node_modules/x/y.vue', 'src/__tests__/a.vue', 'Api/GlobalUsings.cs', 'Api/bin/GlobalUsings.cs', 'Api/Program.cs'];
    assert.deepStrictEqual(flowOnlyFiles(listed, false), ['src/App.vue', 'src/a.svelte', 'Api/GlobalUsings.cs']);
    assert.deepStrictEqual(sourceFiles(listed, false), ['src/a.js', 'Api/Program.cs'], 'the duplication check reads no component and no GlobalUsings.cs');
  },

  async 'a Vue component gives the functions of its script block at their own lines and no fingerprints'() {
    await prepare([VUE_COMPONENT.file]);
    const flow = extractFlow(VUE_COMPONENT.file, VUE_COMPONENT.text);
    assert.deepStrictEqual(flow.functions.map((fn) => `${fn.name}@${fn.startLine}`), ['data@9', 'created@12', 'created > (callback to OrderApi.getAll({}).then)@13']);
    const full = fingerprint(languageOf(VUE_COMPONENT.file), VUE_COMPONENT.file, VUE_COMPONENT.text, new Map(), { flowOnly: true });
    assert.deepStrictEqual([full.units.length, full.sequences.length, full.lines], [0, 0, 0]);
  },

  async 'a method of a Vue component reaches the API module it imports, which counts as loaded, through to the HTTP call'() {
    const flows = await flowsOf([VUE_BASE, VUE_API, VUE_COMPONENT]);
    const traced = flows.traced.filter((flow) => flow.via.some((hop) => hop.function === 'created'));
    assert.deepStrictEqual(traced.map((flow) => `${flow.source.kind} ${flow.via.map((hop) => hop.function).join(' > ')} ${flow.sink.kind} ${flow.resolved}`), ['net.in getAll > created held true']);
    assert.strictEqual(flows.functions.find((fn) => fn.name === 'getAll').script, false);
  },

  async 'dry-check reads components for the flows, the whole-codebase check and a branch, and never for duplication'() {
    withSources([VUE_BASE, VUE_API, VUE_COMPONENT], (dir, run) => {
      assert.ok(run(['--flows']).functions.some((fn) => fn.file === VUE_COMPONENT.file && fn.name === 'created'));
      assert.strictEqual(run(['--all', '--only', 'duplication']).counts.files, 2);
      assert.ok(run(['--all', '--only', 'consistency']).consistency);
      execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: dir, stdio: 'ignore' });
      assert.ok(run(['main', '--only', 'consistency']).consistency);
    });
  },

  async 'a C# global using reaches every file of its project, so a DbContext there is read through Entity Framework'() {
    const sources = [
      { file: 'Api/Data/ShopContext.cs', text: 'namespace Api.Data;\n\npublic class Order\n{\n    public int Id { get; set; }\n    public string Name { get; set; }\n}\n\npublic class ShopContext : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n' },
      { file: 'Api/Services/Orders.cs', text: 'using Api.Data;\n\nnamespace Api.Services;\n\npublic class Orders\n{\n    private readonly ShopContext _db;\n\n    public Orders(ShopContext db)\n    {\n        _db = db;\n    }\n\n    public async Task<List<Order>> All()\n    {\n        return await _db.Orders.ToListAsync();\n    }\n}\n' },
    ];
    const without = await flowsOf(sources);
    const withGlobal = await flowsOf([{ file: 'Api/GlobalUsings.cs', text: 'global using Microsoft.EntityFrameworkCore;\n' }, ...sources]);
    assert.ok(!without.recognizers.names.includes('data-access'));
    assert.ok(withGlobal.recognizers.names.includes('data-access'));
    assert.deepStrictEqual(withGlobal.portCalls.map((call) => `${call.name} ${call.class} ${call.evidence.includes('known')}`), ['ToListAsync store true']);
  },

  async 'a call on an interface the codebase\'s DbContext implements is an Entity Framework store call'() {
    const flows = await flowsOf([
      { file: 'App/GlobalUsings.cs', text: 'global using Microsoft.EntityFrameworkCore;\n' },
      { file: 'App/Interfaces/IAppDbContext.cs', text: 'namespace App.Interfaces;\n\npublic interface IAppDbContext\n{\n    DbSet<Order> Orders { get; }\n\n    Task<int> SaveChangesAsync(CancellationToken token);\n}\n' },
      { file: 'App/Data/AppDbContext.cs', text: 'using App.Interfaces;\n\nnamespace App.Data;\n\npublic class AppDbContext : DbContext, IAppDbContext\n{\n    public DbSet<Order> Orders => Set<Order>();\n}\n\npublic class Order\n{\n    public int Id { get; set; }\n}\n' },
      { file: 'App/Orders/CreateOrder.cs', text: 'using App.Interfaces;\n\nnamespace App.Orders;\n\npublic class CreateOrderHandler\n{\n    private readonly IAppDbContext _context;\n\n    public async Task<int> Handle(Order order, CancellationToken token)\n    {\n        _context.Orders.Add(order);\n        await _context.SaveChangesAsync(token);\n        return order.Id;\n    }\n}\n' },
    ]);
    assert.deepStrictEqual(flows.portCalls.filter((call) => call.file === 'App/Orders/CreateOrder.cs').map((call) => `${call.name} ${call.class} ${call.evidence.includes('known')}`), ['Add store true', 'SaveChangesAsync store true']);
  },

  async 'a URL whose path a caller completes is an HTTP call'() {
    const flows = await flowsOf([{ file: 'src/agent.js', text: "import superagent from 'superagent';\n\nconst API_ROOT = 'https://api.example.com';\n\nconst requests = {\n  get: (url) => superagent.get(`${API_ROOT}${url}`).then((res) => res.body),\n};\n\nexport const Orders = { all: () => requests.get('/orders') };\n" }]);
    assert.deepStrictEqual(flows.portCalls.map((call) => `${call.name} ${call.class}`), ['then http']);
  },

  async 'a handler bound through a call made on a verb call, like web::get().to(home), serves that route'() {
    const flows = await flowsOf([{ file: 'src/startup.rs', text: 'use actix_web::{web, App, HttpResponse, HttpServer};\n\nasync fn home() -> HttpResponse {\n    HttpResponse::Ok().finish()\n}\n\npub fn run() {\n    HttpServer::new(|| App::new().route("/", web::get().to(home)).route("/login", web::post().to(login)));\n}\n\nasync fn login() -> HttpResponse {\n    HttpResponse::Ok().finish()\n}\n' }]);
    assert.deepStrictEqual(flows.functions.filter((fn) => fn.entry).map((fn) => `${fn.name} ${fn.entry.verb} ${fn.entry.path}`), ['home GET /', 'login POST /login']);
  },

  async 'a Rust handler serves the route its utoipa attribute declares'() {
    const flows = await flowsOf([{ file: 'src/controllers/crates.rs', text: 'use axum::Json;\nuse utoipa_axum::router::OpenApiRouter;\n\n#[utoipa::path(\n    get,\n    path = "/api/v1/crates/{name}",\n    tag = "crates",\n)]\npub async fn find_crate(Path(name): Path<String>) -> Json<String> {\n    Json(name)\n}\n' }]);
    assert.deepStrictEqual(flows.functions.filter((fn) => fn.entry).map((fn) => `${fn.name} ${fn.entry.verb} ${fn.entry.path}`), ['find_crate GET /api/v1/crates/:p']);
  },

  async 'messaging: a request sent through a mediator reaches the Handle method of its handler, and a minimal API MapGet(Handler) serves the group route'() {
    const flows = await flowsOf([
      { file: 'Api/Features/Articles/Details.cs', text: 'using MediatR;\n\nnamespace Api.Features.Articles;\n\npublic class Details\n{\n    public record Query(string Slug) : IRequest<Article>;\n\n    public class QueryHandler : IRequestHandler<Query, Article>\n    {\n        public async Task<Article> Handle(Query message, CancellationToken token)\n        {\n            return message.Slug;\n        }\n    }\n}\n' },
      { file: 'Api/Features/Comments/Details.cs', text: 'using MediatR;\n\nnamespace Api.Features.Comments;\n\npublic class Details\n{\n    public record Query(string Slug) : IRequest<Comment>;\n\n    public class QueryHandler : IRequestHandler<Query, Comment>\n    {\n        public async Task<Comment> Handle(Query message, CancellationToken token)\n        {\n            return message.Slug;\n        }\n    }\n}\n' },
      { file: 'Api/Features/Articles/ArticlesController.cs', text: 'using MediatR;\nusing Microsoft.AspNetCore.Mvc;\n\nnamespace Api.Features.Articles;\n\n[Route("articles")]\npublic class ArticlesController : Controller\n{\n    private readonly IMediator _mediator;\n\n    [HttpGet("{slug}")]\n    public Task<Article> Get(string slug) => _mediator.Send(new Details.Query(slug));\n}\n' },
      { file: 'Api/Endpoints/Items.cs', text: 'using MediatR;\nusing Microsoft.AspNetCore.Builder;\n\nnamespace Api.Endpoints;\n\npublic class Items\n{\n    public static void Map(RouteGroupBuilder group)\n    {\n        group.MapGet(GetItems);\n    }\n\n    public static async Task<Item[]> GetItems(ISender sender, ItemsQuery query) => await sender.Send(query);\n}\n' },
    ]);
    assert.ok(flows.recognizers.names.includes('messaging'));
    const traced = flows.traced.filter((flow) => flow.via[0].function === 'ArticlesController.Get');
    assert.ok(traced.some((flow) => flow.via.some((hop) => hop.file === 'Api/Features/Articles/Details.cs' && hop.function === 'Details.QueryHandler.Handle')), traced.map((flow) => flow.via.map((hop) => `${hop.file}:${hop.function}`).join(' > ')).join('\n'));
    assert.ok(!traced.some((flow) => flow.via.some((hop) => hop.file === 'Api/Features/Comments/Details.cs')));
    assert.deepStrictEqual(flows.functions.filter((fn) => fn.entry).map((fn) => `${fn.name} ${fn.entry.verb} ${fn.entry.path}`), ['ArticlesController.Get GET /articles/:p', 'Items.GetItems GET /']);
  },

  async 'a route a mocking library binds for tests, like MSW http.get(path, handler), is no entry'() {
    const flows = await flowsOf([
      { file: 'packages/api-mock/utils/http.ts', text: "import { createOpenApiHttp } from 'openapi-msw';\n\nexport const http = createOpenApiHttp();\n" },
      { file: 'packages/api-mock/handlers/crates.ts', text: "import { http } from '../utils/http';\n\nexport default http.get('/api/v1/crates/{name}', ({ params }) => {\n  return Response.json({ name: params.name });\n});\n" },
      { file: 'server/routes.ts', text: "import express from 'express';\n\nconst router = express.Router();\n\nrouter.get('/api/v1/crates/:name', (req, res) => {\n  res.json({ name: req.params.name });\n});\n\nexport default router;\n" },
    ]);
    assert.deepStrictEqual(flows.functions.filter((fn) => fn.entry).map((fn) => fn.file), ['server/routes.ts']);
  },

  async 'koa: request parts read from the context are request data, one a validating middleware sets is validated, and ctx.body is the response'() {
    const flows = await flowsOf([
      { file: 'server/middlewares/validate.ts', text: "import type { Next } from 'koa';\n\nexport default function validate(schema) {\n  return async function validateMiddleware(ctx, next) {\n    ctx.input = { ...ctx.input, ...schema.parse(ctx.request) };\n    return next();\n  };\n}\n" },
      { file: 'server/routes/docs.ts', text: "import Router from '@koa/router';\nimport validate from '../middlewares/validate';\n\nconst router = new Router();\n\nrouter.post('docs.create', validate(Schema), async (ctx) => {\n  const { title } = ctx.input.body;\n  ctx.body = { data: { title } };\n});\n\nrouter.post('docs.raw', async (ctx) => {\n  const { title } = ctx.request.body;\n  ctx.body = { data: { title } };\n});\n\nexport default router;\n" },
    ]);
    const routes = flows.functions.filter((fn) => fn.entry);
    assert.deepStrictEqual(routes.map((fn) => `${fn.entry.path} ${fn.flows.map((flow) => `${flow.source.kind} ${flow.ops.map((op) => op.op).join('>')} ${flow.sink.kind}`).join(' | ')}`), [
      '/docs.create external.body VALIDATE>MAP response',
      '/docs.raw external.body MAP response',
    ]);
    assert.strictEqual(routes[0].flows[0].ops[0].by, 'parse', 'the validation is the parse the middleware does');
  },

  async 'sequelize: model calls are store calls on the model, wherever it is imported from, and a method a model writes over links to it'() {
    const flows = await flowsOf([
      { file: 'server/models/base.ts', text: "import { Model } from 'sequelize-typescript';\n\nexport class IdModel extends Model {}\n" },
      { file: 'server/models/Doc.ts', text: "import { IdModel } from './base';\n\nexport class Doc extends IdModel<\n  DocAttributes,\n  DocCreation\n> {\n  static async findByPk(id) {\n    return this.findOne({ where: { id } });\n  }\n}\n" },
      { file: 'server/models/index.ts', text: "export { Doc } from './Doc';\n" },
      { file: 'server/jobs.ts', text: "import { Doc } from './models';\n\nexport async function archive(id) {\n  const doc = await Doc.findByPk(id);\n  const one = await Doc.findOne({ where: { id }, rejectOnEmpty: true });\n  const [total, all] = await Promise.all([Doc.count(), Doc.scope('x').findAll({ where: {} })]);\n  doc.archived = true;\n  await doc.save();\n  return [one, total, all];\n}\n\nexport function query() {\n  return Doc.scope('x');\n}\n" },
    ]);
    assert.deepStrictEqual(portCalls(flows), [
      'findOne server/models/Doc.ts#Doc store read one',
      'findOne server/models/Doc.ts#Doc store read one NULL_GUARD',
      'count server/models/Doc.ts#Doc store read',
      'findAll server/models/Doc.ts#Doc store read',
      'save server/models/Doc.ts#Doc store write',
    ]);
    assert.ok(flows.portCalls.filter((call) => call.file === 'server/jobs.ts' && ['count', 'findAll'].includes(call.name)).every((call) => call.evidence.includes('awaited')), 'calls inside an awaited Promise.all are awaited');
    assert.ok(localOf(flows, 'archive').some((flow) => flow.startsWith('store.read NULL_GUARD')), 'rejectOnEmpty checks for a missing record');
  },

  async 'aiosql: a method of the queries object runs a SQL query, read or written as its name says'() {
    const flows = await flowsOf([
      { file: 'app/db/queries.py', text: 'import aiosql\n\nqueries = aiosql.from_path("sql", "asyncpg")\n' },
      { file: 'app/db/repo.py', text: 'from app.db.queries import queries\n\n\nasync def get_user(conn, name):\n    return await queries.get_user_by_name(conn, name=name)\n\n\nasync def add_user(conn, name):\n    await queries.create_new_user(conn, name=name)\n' },
    ]);
    assert.deepStrictEqual(portCalls(flows), ['get_user_by_name app/db/queries.py#queries store read', 'create_new_user app/db/queries.py#queries store write']);
  },

  async 'no port: super(), a method of the object a function runs on, a function written in place and a module loaded with import()'() {
    const py = await flowsOf([{ file: 'app/repo.py', text: 'class Base:\n    def __init__(self, conn):\n        self.conn = conn\n\n\nclass Repo(Base):\n    async def __init__(self, conn):\n        await super().__init__(conn)\n' }]);
    const js = await flowsOf([{ file: 'src/List.vue', text: "<script>\nexport default {\n  methods: {\n    async load() {\n      await this.fetchData();\n      (function () { track(); })();\n      const editor = await import('./editor');\n      return editor;\n    },\n  },\n}\n</script>\n" }]);
    assert.deepStrictEqual([portCalls(py), portCalls(js)], [[], []]);
  },

  async 'a read that goes on only when the value is there, like team?.name or team?.Name, guards that read in JavaScript and C#'() {
    const js = await flowsOf([{ file: 'src/teams.js', text: "import axios from 'axios';\n\nexport async function teamName(id) {\n  const res = await axios.get(`/api/teams/${id}`);\n  const team = res.data;\n  return team?.name;\n}\n" }]);
    const cs = await flowsOf([{ file: 'Api/Teams.cs', text: 'public class Teams\n{\n    private readonly HttpClient _http;\n\n    public async Task<string> TeamName(int id)\n    {\n        var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n        return team?.Name;\n    }\n}\n\npublic class Team\n{\n    public string Name { get; set; }\n}\n' }]);
    assert.ok(localOf(js, 'teamName').some((flow) => flow.startsWith('net.in') && flow.includes('NULL_GUARD')), localOf(js, 'teamName').join('\n'));
    assert.ok(localOf(cs, 'Teams.TeamName').some((flow) => flow.startsWith('net.in') && flow.includes('NULL_GUARD')), localOf(cs, 'Teams.TeamName').join('\n'));
  },

  async 'a choice whose test compares a null-safe read of a value, like a?.id === b.id ? a : c, guards the value it picks'() {
    const text = (test) => `import axios from 'axios';\n\nexport async function teamName(share) {\n  const res = await axios.get(\`/api/teams/\${share.teamId}\`);\n  const found = res.data;\n  const team = ${test} ? found : share.team;\n  return team.name;\n}\n`;
    const equal = await flowsOf([{ file: 'src/teams.ts', text: text('found?.id === share.teamId') }]);
    const unequal = await flowsOf([{ file: 'src/teams.ts', text: text('found?.id !== share.teamId') }]);
    const guarded = (flows) => localOf(flows, 'teamName').some((flow) => flow.startsWith('net.in') && flow.includes('NULL_GUARD'));
    assert.deepStrictEqual([guarded(equal), guarded(unequal)], [true, false], localOf(equal, 'teamName').join('\n'));
  },

  async 'a value handed to the parameter a TypeScript function asserts, like authorize(user, action, target): asserts target, is null guarded'() {
    const flows = await flowsOf([
      { file: 'server/policies.ts', text: "class CanCan {\n  public authorize = (performer: User, action: string, target: Model | null): asserts target => {\n    if (!target) {\n      throw new Error('denied');\n    }\n  };\n}\n\nconst cancan = new CanCan();\n\nexport const authorize: typeof cancan.authorize = cancan.authorize;\n" },
      { file: 'server/stars.ts', text: "import axios from 'axios';\nimport { authorize } from './policies';\n\nexport async function starName(user: User, id: string) {\n  const res = await axios.get(`/api/stars/${id}`);\n  const star = res.data;\n  authorize(user, 'read', star);\n  return star.name;\n}\n" },
    ]);
    assert.ok(localOf(flows, 'starName').some((flow) => flow.startsWith('net.in') && flow.includes('NULL_GUARD')), localOf(flows, 'starName').join('\n'));
  },

  async 'then gives back what the function it is handed gives back, so a callback that only keeps the response hands nothing back'() {
    const settings = { file: 'src/auth/settings.js', text: "import store from '@/store';\nimport UserApi from './api';\n\nfunction load() {\n  return UserApi.getUserInfo().then(function (response) {\n    return store.commit('SET_USER', response.data);\n  });\n}\n\nfunction name() {\n  return UserApi.getUserInfo().then((response) => response.data.name);\n}\n\nexport default { load, name };\n" };
    const api = { file: 'src/auth/api.js', text: "import API from '@/api';\n\nexport default {\n  getUserInfo() {\n    return API.get('/auth/me');\n  },\n};\n" };
    const flows = await flowsOf([VUE_BASE, api, settings]);
    const returned = (name) => flows.traced.some((flow) => flow.via[flow.via.length - 1].function === name && flow.sink.kind === 'return');
    assert.deepStrictEqual([returned('load'), returned('name')], [false, true]);
  },

  async 'a value only searched for, like the pattern of text.replace(pattern, url), does not go on into what the method gives back'() {
    const text = (pattern, replacement) => `import axios from 'axios';\n\nexport async function signed(html, id) {\n  const res = await axios.get(\`/api/attachments/\${id}\`);\n  const attachment = res.data;\n  return html.replace(${pattern}, ${replacement});\n}\n`;
    const searched = await flowsOf([{ file: 'src/sign.js', text: text('attachment.url', "'x'") }]);
    const put = await flowsOf([{ file: 'src/sign.js', text: text("'x'", 'attachment.url') }]);
    const returned = (flows) => localOf(flows, 'signed').some((flow) => flow.startsWith('net.in') && flow.includes(' return'));
    assert.deepStrictEqual([returned(searched), returned(put)], [false, true], localOf(put, 'signed').join('\n'));
  },

  async 'a loop that binds a part of each element through a pattern, like for (const { week } of rows), reads a field of it'() {
    const text = (binding, value) => `const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nasync function save(entry) {\n  await pool.query('INSERT INTO rollups (week) VALUES ($1)', [entry]);\n}\n\nasync function roll() {\n  const rows = await pool.query('SELECT week FROM insights');\n  for (const ${binding} of rows) {\n    await save({ week: ${value} });\n  }\n}\n\nmodule.exports = { roll };\n`;
    const picked = await flowsOf([{ file: 'server/roll.js', text: text('{ week }', 'week') }]);
    const whole = await flowsOf([{ file: 'server/roll.js', text: text('row', 'row') }]);
    assert.deepStrictEqual([localOf(picked, 'roll').filter((flow) => flow.startsWith('store.read')), localOf(whole, 'roll').filter((flow) => flow.startsWith('store.read'))], [['store.read MAP call'], ['store.read - call nested']]);
  },

  async 'a value put into a record the code holds is marked into, one put into a literal object only nested'() {
    const flows = await flowsOf([{ file: 'server/routes/notes.js', text: "const express = require('express');\nconst { pool } = require('../db');\n\nconst router = express.Router();\n\nrouter.post('/notes/:id', async (req, res) => {\n  const note = await pool.query('SELECT * FROM notes WHERE id = $1', [req.params.id]);\n  note.text = req.body.text;\n  res.json({ data: note });\n});\n\nmodule.exports = router;\n" }, { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" }]);
    const local = localOf(flows, '(callback to router.post)');
    assert.ok(local.includes('external.body MAP response into'), local.join('\n'));
    assert.ok(local.some((flow) => flow.startsWith('store.read') && flow.endsWith('response nested')), local.join('\n'));
  },

  async 'a value written into a field of a literal object made in the function is nested, not into, so its missing projection is reported'() {
    const head = "const express = require('express');\nconst { pool } = require('../db');\n\nconst router = express.Router();\n\n";
    const route = (name, send) => `router.get('/${name}/:id', async (req, res) => {\n  const row = await pool.query('SELECT * FROM ${name} WHERE id = $1', [req.params.id]);\n${send}\n});\n`;
    const usual = (name) => route(name, '  res.json({ id: row.id, title: row.title });');
    const sources = [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/routes/a.js', text: `${head}${['orders', 'invoices', 'customers', 'products'].map(usual).join('\n')}\nmodule.exports = router;\n` },
    ];
    const findings = [];
    for (const send of ['  const out = {};\n  out.user = row;\n  res.json(out);', '  res.json({ user: row });']) {
      const b = { file: 'server/routes/b.js', text: `${head}${['carts', 'reviews', 'shipments'].map(usual).join('\n')}\n${route('users', send)}\nmodule.exports = router;\n` };
      const flows = await flowsOf([...sources, b]);
      const users = flows.functions.filter((fn) => fn.file === b.file).pop();
      assert.ok(users.flows.every((flow) => !flow.into), users.flows.map((flow) => JSON.stringify(flow.ops)).join('\n'));
      withSources([...sources, b], (dir, run) => {
        const { consistency } = run(['--all', '--only', 'consistency']);
        findings.push([...consistency.findings, ...consistency.review].filter((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP')).length);
      });
    }
    assert.deepStrictEqual(findings, [1, 1]);
  },

  async 'a value written into what a function of the codebase gives back is into only when that function gives back a record it got, not a literal it makes'() {
    const head = "const express = require('express');\nconst { pool } = require('../db');\nconst { envelope, load } = require('../envelope');\n\nconst router = express.Router();\n\n";
    const route = (name, send) => `router.get('/${name}/:id', async (req, res) => {\n  const row = await pool.query('SELECT * FROM ${name} WHERE id = $1', [req.params.id]);\n${send}\n});\n`;
    const usual = (name) => route(name, '  res.json({ id: row.id, title: row.title });');
    const sources = [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/envelope.js', text: "const { pool } = require('./db');\n\nfunction envelope() {\n  return { ok: true };\n}\n\nasync function load(id) {\n  return pool.query('SELECT * FROM accounts WHERE id = $1', [id]);\n}\n\nmodule.exports = { envelope, load };\n" },
      { file: 'server/routes/a.js', text: `${head}${['orders', 'invoices', 'customers', 'products'].map(usual).join('\n')}\nmodule.exports = router;\n` },
    ];
    const results = [];
    for (const made of ['envelope()', 'await load(req.params.id)']) {
      const b = { file: 'server/routes/b.js', text: `${head}${['carts', 'reviews', 'shipments', 'users', 'tags'].map(usual).join('\n')}\n${route('teams', `  const out = ${made};\n  out.team = row;\n  res.json(out);`)}\nmodule.exports = router;\n` };
      const flows = await flowsOf([...sources, b]);
      const teams = flows.functions.filter((fn) => fn.file === b.file).pop();
      const row = teams.flows.find((flow) => flow.source.kind === 'store.read' && flow.source.line === 33);
      withSources([...sources, b], (dir, run) => {
        const { consistency } = run(['--all', '--only', 'consistency']);
        const map = [...consistency.findings, ...consistency.review].filter((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP'));
        results.push([Boolean(row.into), map.some((item) => item.data.identity === 'store:teams')]);
      });
    }
    assert.deepStrictEqual(results, [[false, true], [true, false]]);
  },

  async 'into is decided by where the record comes from: a value put into anything made fresh still owes its projection, one put into a record the code got does not'() {
    const head = "const express = require('express');\nconst { pool } = require('../db');\nconst h = require('../helpers');\n\nconst router = express.Router();\n\n";
    const route = (name, send) => `router.get('/${name}/:id', async (req, res) => {\n  const row = await pool.query('SELECT * FROM ${name} WHERE id = $1', [req.params.id]);\n${send}\n});\n`;
    const usual = (name) => route(name, '  res.json({ id: row.id, title: row.title });');
    const helpers = "const { pool } = require('./db');\n\nconst base = { ok: true };\n\nfunction makeOut() {\n  const o = { ok: true, at: Date.now() };\n  return o;\n}\n\nfunction copyBase() {\n  return Object.assign({}, base);\n}\n\nfunction spreadBase() {\n  return { ...base, at: 1 };\n}\n\nfunction envelope() {\n  return { ok: true };\n}\n\nfunction wrap(o) {\n  return o;\n}\n\nasync function load(id) {\n  return pool.query('SELECT * FROM accounts WHERE id = $1', [id]);\n}\n\nclass Envelope {\n  constructor() {\n    this.ok = true;\n  }\n}\n\nclass TeamView {\n  constructor(row) {\n    this.id = row.id;\n    this.title = row.title;\n  }\n}\n\nclass Holder {\n  constructor(row) {\n    this.team = row;\n  }\n}\n\nmodule.exports = { makeOut, copyBase, spreadBase, envelope, wrap, load, Envelope, TeamView, Holder };\n";
    const sources = [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/helpers.js', text: helpers },
      { file: 'server/routes/a.js', text: `${head}${['orders', 'invoices', 'customers', 'products'].map(usual).join('\n')}\nmodule.exports = router;\n` },
    ];
    const field = (made) => `  const out = ${made};\n  out.team = row;\n  res.json(out);`;
    const cases = {
      'literal written in place': field('{}'),
      'helper returning a literal (cal3-r7/envelope, cal3-vr6/into)': field('h.envelope()'),
      'helper returning a local literal': field('h.makeOut()'),
      'helper returning Object.assign of a fresh base': field('h.copyBase()'),
      'helper returning a spread of a fresh base': field('h.spreadBase()'),
      'Object.assign of a fresh base in place': field('Object.assign({}, { ok: true })'),
      'spread of request input': field('{ ...req.query }'),
      'new instance of a codebase class, field written (cal3-v7 V4)': field('new h.Envelope()'),
      'new instance of a codebase class built with the row (cal3-v7 V5)': '  res.json(new h.Envelope(row));',
      'constructor that keeps the row whole': '  res.json(new h.Holder(row));',
      'helper handing back the fresh literal it was handed': field('h.wrap({})'),
      'helper returning a port read (cal3-r7/heldhelper)': field('await h.load(req.params.id)'),
      'helper handing back a port read it was handed': field('h.wrap(await h.load(req.params.id))'),
      'field of a port read': '  const account = await h.load(req.params.id);\n  const out = account.settings;\n  out.team = row;\n  res.json(out);',
      'constructor that reads fields of the row': '  res.json(new h.TeamView(row));',
    };
    const results = {};
    for (const [name, send] of Object.entries(cases)) {
      const b = { file: 'server/routes/b.js', text: `${head}${['carts', 'reviews', 'shipments', 'users', 'tags'].map(usual).join('\n')}\n${route('teams', send)}\nmodule.exports = router;\n` };
      const flows = await flowsOf([...sources, b]);
      const teams = flows.functions.filter((fn) => fn.file === b.file).pop();
      const row = teams.flows.find((flow) => flow.source.kind === 'store.read' && flow.identity.includes('store:teams'));
      const { findings, review } = analyzeConsistency({ flows });
      const reported = [...findings, ...review].some((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP') && item.data.identity === 'store:teams');
      results[name] = `${row.into ? 'into' : row.nested ? 'nested' : row.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain'} ${reported ? 'reported' : 'quiet'}`;
    }
    const fresh = 'nested reported';
    assert.deepStrictEqual(results, {
      'literal written in place': fresh,
      'helper returning a literal (cal3-r7/envelope, cal3-vr6/into)': fresh,
      'helper returning a local literal': fresh,
      'helper returning Object.assign of a fresh base': fresh,
      'helper returning a spread of a fresh base': fresh,
      'Object.assign of a fresh base in place': fresh,
      'spread of request input': fresh,
      'new instance of a codebase class, field written (cal3-v7 V4)': fresh,
      'new instance of a codebase class built with the row (cal3-v7 V5)': fresh,
      'constructor that keeps the row whole': fresh,
      'helper handing back the fresh literal it was handed': fresh,
      'helper returning a port read (cal3-r7/heldhelper)': 'into quiet',
      'helper handing back a port read it was handed': 'into quiet',
      'field of a port read': 'into quiet',
      'constructor that reads fields of the row': 'mapped quiet',
    });
  },

  async 'into is decided the same way in Python, C# and Rust: a new instance is fresh, a parameter is a record the code got'() {
    const cases = [
      { file: 'app/teams.py', text: 'import requests\n\n\nclass Envelope:\n    def __init__(self):\n        self.ok = True\n\n\ndef fresh(id):\n    team = requests.get(f"https://api.example.com/teams/{id}").json()\n    out = Envelope()\n    out.team = team\n    return out\n\n\ndef held(account, id):\n    team = requests.get(f"https://api.example.com/teams/{id}").json()\n    account.team = team\n    return account\n\n\ndef built(id):\n    team = requests.get(f"https://api.example.com/teams/{id}").json()\n    return Envelope(team)\n' },
      { file: 'Api/Teams.cs', text: 'public class Envelope\n{\n    public Team Team { get; set; }\n}\n\npublic class Team\n{\n    public string Name { get; set; }\n}\n\npublic class Teams\n{\n    private readonly HttpClient _http;\n\n    public async Task<Envelope> Fresh(int id)\n    {\n        var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n        var env = new Envelope();\n        env.Team = team;\n        return env;\n    }\n\n    public async Task<Account> Held(Account account, int id)\n    {\n        var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n        account.Team = team;\n        return account;\n    }\n\n    public async Task<Envelope> Built(int id)\n    {\n        var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n        return new Envelope(team);\n    }\n}\n' },
      { file: 'src/teams.rs', text: 'use sqlx::PgPool;\n\npub struct Team {\n    pub name: String,\n}\n\npub struct Envelope {\n    pub ok: bool,\n    pub team: Team,\n}\n\nimpl Envelope {\n    pub fn new(team: Team) -> Self {\n        Envelope { ok: true, team }\n    }\n}\n\npub async fn fresh(pool: &PgPool, id: i64, blank: Team) -> Envelope {\n    let team = sqlx::query_as!(Team, "SELECT * FROM teams WHERE id = $1", id).fetch_one(pool).await.unwrap();\n    let mut env = Envelope::new(blank);\n    env.team = team;\n    env\n}\n\npub async fn held(pool: &PgPool, id: i64, mut account: Account) -> Account {\n    let team = sqlx::query_as!(Team, "SELECT * FROM teams WHERE id = $1", id).fetch_one(pool).await.unwrap();\n    account.team = team;\n    account\n}\n' },
    ];
    const marks = {};
    for (const source of cases) {
      const flows = await flowsOf([source]);
      for (const fn of flows.functions) for (const flow of fn.flows.filter((item) => ['net.in', 'store.read'].includes(item.source.kind))) marks[`${source.file} ${fn.name}`] = flow.into ? 'into' : flow.nested ? 'nested' : 'plain';
    }
    assert.deepStrictEqual(marks, {
      'app/teams.py fresh': 'nested',
      'app/teams.py held': 'into',
      'app/teams.py built': 'nested',
      'Api/Teams.cs Teams.Fresh': 'nested',
      'Api/Teams.cs Teams.Held': 'into',
      'Api/Teams.cs Teams.Built': 'nested',
      'src/teams.rs fresh': 'nested',
      'src/teams.rs held': 'into',
    });
  },

  async 'a constructor call projects only by the constructors of the class it makes, found through imports and the classes it extends, not by a class of the same name elsewhere'() {
    const head = "const express = require('express');\nconst { pool } = require('../db');\nconst h = require('../helpers');\n\nconst router = express.Router();\n\n";
    const route = (name, send) => `router.get('/${name}/:id', async (req, res) => {\n  const row = await pool.query('SELECT * FROM ${name} WHERE id = $1', [req.params.id]);\n${send}\n});\n`;
    const usual = (name) => route(name, '  res.json({ id: row.id, title: row.title });');
    const helpers = "const { pool } = require('./db');\n\nclass Envelope {\n  constructor() {\n    this.ok = true;\n  }\n\n  self() {\n    return this;\n  }\n\n  static make() {\n    return new Envelope();\n  }\n}\n\nclass Base {\n  constructor(r) {\n    this.raw = r;\n  }\n}\n\nclass Projects {\n  constructor(r) {\n    this.id = r.id;\n    this.title = r.title;\n  }\n}\n\nclass Bare {}\n\nclass Inherits extends Base {}\n\nclass Narrow extends Projects {}\n\nclass Keeps {\n  constructor(r) {\n    this.id = r.id;\n    this.raw = r;\n  }\n}\n\nfunction wrap(o = {}) {\n  return o;\n}\n\nfunction second(a, b) {\n  return b;\n}\n\nasync function load(id) {\n  return pool.query('SELECT * FROM accounts WHERE id = $1', [id]);\n}\n\nmodule.exports = { Envelope, Projects, Bare, Inherits, Narrow, Keeps, wrap, second, load };\n";
    const other = "class Bare {\n  constructor(r) {\n    this.id = r.id;\n    this.title = r.title;\n  }\n}\n\nclass Inherits {\n  constructor(r) {\n    this.id = r.id;\n  }\n}\n\nclass Narrow {\n  constructor(r) {\n    this.raw = r;\n  }\n}\n\nmodule.exports = { Bare, Inherits, Narrow };\n";
    const sources = [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/helpers.js', text: helpers },
      { file: 'server/other/views.js', text: other },
      { file: 'server/routes/a.js', text: `${head}${['orders', 'invoices', 'customers', 'products'].map(usual).join('\n')}\nmodule.exports = router;\n` },
    ];
    const field = (made) => `  const out = ${made};\n  out.team = row;\n  res.json(out);`;
    const cases = {
      'class with no constructor, another file declares one of the name that projects (cal4-v1/dupname)': '  res.json(new h.Bare(row));',
      'class inheriting a constructor that keeps the row, another file declares one that projects (cal4-v1/dupinherit)': '  res.json(new h.Inherits(row));',
      'class inheriting a constructor that projects, another file declares one that keeps': '  res.json(new h.Narrow(row));',
      'constructor that also keeps the row whole': '  res.json(new h.Keeps(row));',
      'method handing back a fresh instance it runs on (cal4-v1/selfret)': field('new h.Envelope().self()'),
      'static factory returning a new instance (cal4-v1/staticmake)': field('h.Envelope.make()'),
      'helper handing back its default literal (cal4-v1/defaultparam)': field('h.wrap()'),
      'helper handing back the fresh one of two arguments (cal4-v1/secondfresh)': field('h.second(await h.load(req.params.id), {})'),
      'helper handing back the port read of two arguments (cal4-v1/secondheld)': field('h.second({}, await h.load(req.params.id))'),
      'spread of a port read (cal4-v1/spreadheld)': '  const acc = await h.load(req.params.id);\n  const out = { ...acc };\n  out.team = row;\n  res.json(out);',
    };
    const results = {};
    for (const [name, send] of Object.entries(cases)) {
      const b = { file: 'server/routes/b.js', text: `${head}${['carts', 'reviews', 'shipments', 'users', 'tags'].map(usual).join('\n')}\n${route('teams', send)}\nmodule.exports = router;\n` };
      const flows = await flowsOf([...sources, b]);
      const teams = flows.functions.filter((fn) => fn.file === b.file).pop();
      const row = teams.flows.find((flow) => flow.source.kind === 'store.read' && flow.identity.includes('store:teams'));
      const { findings, review } = analyzeConsistency({ flows });
      const reported = [...findings, ...review].some((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP') && item.data.identity === 'store:teams');
      results[name] = `${row.into ? 'into' : row.nested ? 'nested' : row.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain'} ${reported ? 'reported' : 'quiet'}`;
    }
    const fresh = 'nested reported';
    assert.deepStrictEqual(results, {
      'class with no constructor, another file declares one of the name that projects (cal4-v1/dupname)': fresh,
      'class inheriting a constructor that keeps the row, another file declares one that projects (cal4-v1/dupinherit)': fresh,
      'class inheriting a constructor that projects, another file declares one that keeps': 'mapped quiet',
      'constructor that also keeps the row whole': fresh,
      'method handing back a fresh instance it runs on (cal4-v1/selfret)': fresh,
      'static factory returning a new instance (cal4-v1/staticmake)': fresh,
      'helper handing back its default literal (cal4-v1/defaultparam)': fresh,
      'helper handing back the fresh one of two arguments (cal4-v1/secondfresh)': fresh,
      'helper handing back the port read of two arguments (cal4-v1/secondheld)': 'into quiet',
      'spread of a port read (cal4-v1/spreadheld)': fresh,
    });
  },

  async 'in Python and C# the class a constructor call makes is the imported or visible one, and a method called on a fresh instance gives back a fresh value'() {
    const get = '    team = requests.get(f"https://api.example.com/teams/{id}").json()\n';
    const env = 'class Envelope:\n    def __init__(self):\n        self.ok = True\n\n    def me(self):\n        return self\n\n    @staticmethod\n    def make():\n        return Envelope()\n\n\ndef load(id):\n    return requests.get(f"https://api.example.com/accounts/{id}").json()\n\n\n';
    const keeps = 'from dataclasses import dataclass\n\n\n@dataclass\nclass TeamView:\n    team: object\n';
    const reads = 'class TeamView:\n    def __init__(self, row):\n        self.id = row.id\n';
    const cs = (ns, body) => `namespace ${ns}\n{\n    public class TeamView\n    {\n${body}\n    }\n}\n`;
    const csReads = '        public int Id { get; }\n        public TeamView(Team row)\n        {\n            Id = row.Id;\n        }';
    const csKeeps = '        public Team Team { get; }\n        public TeamView(Team row)\n        {\n            Team = row;\n        }';
    const csTeams = (using) => ({ file: 'Api/Teams.cs', text: `using ${using};\n\nnamespace Api\n{\n    public class Team\n    {\n        public int Id { get; set; }\n    }\n\n    public class Teams\n    {\n        private readonly HttpClient _http;\n\n        public async Task<TeamView> Built(int id)\n        {\n            var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n            return new TeamView(team);\n        }\n    }\n}\n` });
    const cases = {
      'imported dataclass keeps, an unrelated class of the name reads fields (cal4-v1 pyDup)': [{ file: 'app/teams.py', text: `import requests\nfrom app.views import TeamView\n\n\ndef built(id):\n${get}    return TeamView(team)\n` }, { file: 'app/views.py', text: keeps }, { file: 'legacy/views.py', text: reads }],
      'imported class reads fields, an unrelated dataclass of the name keeps': [{ file: 'app/teams.py', text: `import requests\nfrom app.views import TeamView\n\n\ndef built(id):\n${get}    return TeamView(team)\n` }, { file: 'app/views.py', text: reads }, { file: 'legacy/views.py', text: keeps }],
      'method on a fresh instance with no variable (cal4-v1 pySelfChain)': [{ file: 'app/teams.py', text: `import requests\n\n\n${env}def built(id):\n${get}    out = Envelope().me()\n    out.team = team\n    return out\n` }],
      'method on a variable set to a fresh instance (cal4-v1 pySelfVar)': [{ file: 'app/teams.py', text: `import requests\n\n\n${env}def built(id):\n${get}    holder = Envelope()\n    out = holder.me()\n    out.team = team\n    return out\n` }],
      'static factory (cal4-v1 pyStatic)': [{ file: 'app/teams.py', text: `import requests\n\n\n${env}def built(id):\n${get}    out = Envelope.make()\n    out.team = team\n    return out\n` }],
      'method on a parameter': [{ file: 'app/teams.py', text: `import requests\n\n\n${env}def built(account, id):\n${get}    out = account.me()\n    out.team = team\n    return out\n` }],
      'visible C# class reads fields, a class of the name in another namespace keeps': [csTeams('Api.Views'), { file: 'Api/Views/TeamView.cs', text: cs('Api.Views', csReads) }, { file: 'Legacy/TeamView.cs', text: cs('Legacy', csKeeps) }],
      'visible C# class keeps, a class of the name in another namespace reads fields': [csTeams('Legacy'), { file: 'Api/Views/TeamView.cs', text: cs('Api.Views', csReads) }, { file: 'Legacy/TeamView.cs', text: cs('Legacy', csKeeps) }],
    };
    const marks = {};
    for (const [name, sources] of Object.entries(cases)) {
      const flows = await flowsOf(sources);
      const flow = flows.functions.filter((fn) => /^(built|Teams\.Built)$/.test(fn.name)).flatMap((fn) => fn.flows).find((item) => item.source.kind === 'net.in' && item.source.line === sources[0].text.split('\n').findIndex((line) => line.includes('teams/{id}')) + 1);
      marks[name] = flow.into ? 'into' : flow.nested ? 'nested' : flow.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain';
    }
    assert.deepStrictEqual(marks, {
      'imported dataclass keeps, an unrelated class of the name reads fields (cal4-v1 pyDup)': 'nested',
      'imported class reads fields, an unrelated dataclass of the name keeps': 'mapped',
      'method on a fresh instance with no variable (cal4-v1 pySelfChain)': 'nested',
      'method on a variable set to a fresh instance (cal4-v1 pySelfVar)': 'nested',
      'static factory (cal4-v1 pyStatic)': 'nested',
      'method on a parameter': 'into',
      'visible C# class reads fields, a class of the name in another namespace keeps': 'mapped',
      'visible C# class keeps, a class of the name in another namespace reads fields': 'nested',
    });
  },

  async 'a value made by a call from a field of the data, like new URL(body.url), holds that part of it, so putting it into a literal object maps'() {
    const text = (value) => `const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nasync function save(entry) {\n  await pool.query('INSERT INTO links (url) VALUES ($1)', [entry]);\n}\n\nasync function copy() {\n  const row = await pool.query('SELECT url FROM drafts');\n  const url = String(${value});\n  await save({ url });\n}\n\nmodule.exports = { copy };\n`;
    const part = await flowsOf([{ file: 'server/copy.js', text: text('row.url') }]);
    const whole = await flowsOf([{ file: 'server/copy.js', text: text('row') }]);
    assert.deepStrictEqual([localOf(part, 'copy').filter((flow) => flow.startsWith('store.read')), localOf(whole, 'copy').filter((flow) => flow.startsWith('store.read'))], [['store.read MAP call'], ['store.read - call nested']]);
  },

  async 'a name a barrel file exports again, and a path alias two files end with, are followed to the file that defines them'() {
    const flows = await flowsOf([
      { file: 'server/models/base/Model.ts', text: "import { Model as SequelizeModel } from 'sequelize-typescript';\n\nclass Model extends SequelizeModel {}\n\nexport default Model;\n" },
      { file: 'server/models/Integration.ts', text: "import Model from './base/Model';\n\nclass Integration<T = unknown> extends Model {}\n\nexport default Integration;\n" },
      { file: 'server/models/index.ts', text: "export { default as Integration } from './Integration';\n" },
      { file: 'app/models/base/Model.ts', text: 'export default abstract class Model {}\n' },
      { file: 'app/models/Integration.ts', text: "import Model from '~/models/base/Model';\n\nclass Integration extends Model {}\n\nexport default Integration;\n" },
      { file: 'server/routes/integrations.ts', text: "import { Integration } from '@server/models';\n\nexport async function info(id: string) {\n  return Integration.findByPk(id);\n}\n" },
    ]);
    assert.deepStrictEqual(portCalls(flows).filter((call) => call.startsWith('findByPk')), ['findByPk server/models/Integration.ts#Integration store read one']);
  },

  async 'the teams route that sends the row in a fresh value is reported in C#, Rust and Python: a class named with its namespace, a tuple struct, a dataclass over a projecting base, a method of a module-level instance'() {
    const usual = ['orders', 'invoices', 'customers', 'products', 'carts', 'reviews', 'shipments', 'users', 'tags'];
    const csRoute = (res, expr) => `    [HttpGet("${res}/{id}")]\n    public async Task<IActionResult> Get${res}(int id)\n    {\n        var item = await _http.GetFromJsonAsync<Record>($"/api/${res}/{id}");\n        return Ok(${expr});\n    }\n`;
    const csController = (name, routes) => `using Microsoft.AspNetCore.Mvc;\nusing App.Views;\n\nnamespace Api\n{\n    [Route("api")]\n    public class ${name} : Controller\n    {\n        private readonly HttpClient _http;\n\n${routes.map(([res, expr]) => csRoute(res, expr)).join('\n')}    }\n}\n`;
    const csView = (ns, body) => `namespace ${ns}\n{\n    public class TeamView\n    {\n        public object Data { get; }\n        public TeamView(Api.Record row)\n        {\n            ${body}\n        }\n    }\n}\n`;
    const cs = (expr) => [
      { file: 'Api/Record.cs', text: 'namespace Api\n{\n    public class Record\n    {\n        public int Id { get; set; }\n        public string Name { get; set; }\n    }\n}\n' },
      { file: 'Api/AController.cs', text: csController('AController', usual.slice(0, 5).map((res) => [res, 'new { item.Id, item.Name }'])) },
      { file: 'Api/BController.cs', text: csController('BController', [...usual.slice(5).map((res) => [res, 'new { item.Id, item.Name }']), ['teams', expr]]) },
      { file: 'App/Views/TeamView.cs', text: csView('App.Views', 'Data = row.Id;') },
      { file: 'App/Legacy/TeamView.cs', text: csView('App.Legacy', 'Data = row;') },
    ];
    const rsHandler = (res, expr) => `pub async fn get_${res}(Path(id): Path<i64>) -> Json<serde_json::Value> {\n    let item: Record = reqwest::get(format!("https://api.example.com/${res}/{}", id)).await?.json().await?;\n    Json(${expr})\n}\n`;
    const rsHead = 'use axum::{extract::Path, routing::get, Json, Router};\nuse crate::views::TeamView;\nuse crate::Record;\n\n';
    const rs = (expr) => [
      { file: 'src/a.rs', text: rsHead + usual.slice(0, 5).map((res) => rsHandler(res, 'Summary { id: item.id, name: item.name.clone() }')).join('\n') },
      { file: 'src/b.rs', text: `${rsHead}${usual.slice(5).map((res) => rsHandler(res, 'Summary { id: item.id, name: item.name.clone() }')).join('\n')}\n${rsHandler('teams', expr)}` },
      { file: 'src/views.rs', text: 'use crate::Record;\n\npub struct TeamView(pub Record);\n\nimpl TeamView {\n    pub fn new(row: Record) -> Self {\n        TeamView(Record { id: row.id, name: String::new() })\n    }\n}\n' },
      { file: 'src/main.rs', text: `mod a;\nmod b;\nmod views;\n\npub struct Summary {\n    pub id: i64,\n    pub name: String,\n}\n\npub struct Record {\n    pub id: i64,\n    pub name: String,\n}\n\npub fn app() -> Router {\n    Router::new()\n${[...usual.slice(0, 5).map((res) => `        .route("/${res}/:id", get(a::get_${res}))`), ...usual.slice(5).map((res) => `        .route("/${res}/:id", get(b::get_${res}))`), '        .route("/teams/:id", get(b::get_teams))'].join('\n')}\n}\n` },
    ];
    const pyHead = 'import requests\nfrom fastapi import APIRouter\n\nfrom app.envelope import DEFAULT, TeamView\n\nrouter = APIRouter()\n\n';
    const pyRoute = (res, body) => `\n@router.get("/${res}/{id}")\ndef get_${res}(id: int):\n    item = requests.get(f"https://api.example.com/${res}/{id}").json()\n${body}`;
    const pyEnvelope = 'from dataclasses import dataclass\n\n\nclass Envelope:\n    def __init__(self):\n        self.ok = True\n\n    def me(self):\n        return self\n\n\nclass Base:\n    def __init__(self, row):\n        self.id = row.id\n\n\n@dataclass\nclass TeamView(Base):\n    team: object\n\n\nclass Narrow(Base):\n    pass\n\n\nDEFAULT = Envelope()\n';
    const py = (body) => [
      { file: 'app/a.py', text: pyHead + usual.slice(0, 5).map((res) => pyRoute(res, '    return {"id": item.id, "name": item.name}\n')).join('\n') },
      { file: 'app/b.py', text: `${pyHead}${usual.slice(5).map((res) => pyRoute(res, '    return {"id": item.id, "name": item.name}\n')).join('\n')}\n${pyRoute('teams', body)}` },
      { file: 'app/envelope.py', text: pyEnvelope },
      { file: 'app/__init__.py', text: '' },
    ];
    const cases = {
      'C# class named with the namespace whose class keeps the row, beside a using of one that projects (cal4-v2/csq)': cs('new App.Legacy.TeamView(item)'),
      'C# class named with the namespace whose class projects': cs('new App.Views.TeamView(item)'),
      'Rust tuple struct called with the row, beside a projecting new (cal4-v2/rsq)': rs('TeamView(item)'),
      'Rust projecting new': rs('TeamView::new(item)'),
      'Python dataclass over a base whose constructor projects (cal3/cases3 pyDataclassInherit)': py('    return TeamView(item)\n'),
      'Python class that inherits the projecting constructor': py('    return Narrow(item)\n').map((source) => ({ ...source, text: source.text.replace('DEFAULT, TeamView', 'DEFAULT, Narrow') })),
      'Python method of a module-level fresh instance (cal4-v2/pyq)': py('    out = DEFAULT.me()\n    out.team = item\n    return out\n'),
      'Python module-level fresh instance read on its own': py('    out = DEFAULT\n    out.team = item\n    return out\n'),
    };
    const results = {};
    for (const [name, sources] of Object.entries(cases)) {
      const flows = await flowsOf(sources);
      const teams = flows.functions.find((fn) => /get_?teams$/i.test(fn.name.split('.').pop()));
      const row = teams.flows.find((flow) => flow.source.kind === 'net.in');
      const { findings, review } = analyzeConsistency({ flows });
      const reported = [...findings, ...review].some((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP') && item.file === teams.file && item.line === row.source.line);
      results[name] = `${row.into ? 'into' : row.nested ? 'nested' : row.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain'} ${reported ? 'reported' : 'quiet'}`;
    }
    assert.deepStrictEqual(results, {
      'C# class named with the namespace whose class keeps the row, beside a using of one that projects (cal4-v2/csq)': 'nested reported',
      'C# class named with the namespace whose class projects': 'mapped quiet',
      'Rust tuple struct called with the row, beside a projecting new (cal4-v2/rsq)': 'nested reported',
      'Rust projecting new': 'mapped quiet',
      'Python dataclass over a base whose constructor projects (cal3/cases3 pyDataclassInherit)': 'nested reported',
      'Python class that inherits the projecting constructor': 'mapped quiet',
      'Python method of a module-level fresh instance (cal4-v2/pyq)': 'nested reported',
      'Python module-level fresh instance read on its own': 'nested reported',
    });
  },

  async 'where a value comes from decides into the same way in all four languages: the constructors a call runs, the object a method runs on, a module-level value'() {
    const pyGet = '    team = requests.get(f"https://api.example.com/teams/{id}").json()\n';
    const pyEnv = 'class Envelope:\n    def __init__(self):\n        self.ok = True\n\n    def me(self):\n        return self\n\n\n';
    const pyRecv = (head, body, before = '') => `import requests\n${head}\n\n${pyEnv}${before}def built(id):\n${pyGet}${body}    out.team = team\n    return out\n`;
    const pyBase = '\n\nclass Base:\n    def __init__(self, row):\n        self.id = row.id\n';
    const pyView = (head, expr) => `import requests\nfrom dataclasses import dataclass\nimport dataclasses\n${head}\n\n\ndef built(id):\n${pyGet}    return ${expr}\n`;
    const db = { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" };
    const jsRecv = (head, body) => `const { pool } = require('./db');\n${head}\nclass Envelope {\n  self() {\n    return this;\n  }\n}\n\nasync function built(id) {\n  const row = await pool.query('SELECT * FROM teams WHERE id = $1', [id]);\n${body}  out.team = row;\n  return out;\n}\n\nmodule.exports = { built };\n`;
    const jsClass = (body) => `const { pool } = require('./db');\n\nclass Teams {\n  self() {\n    return this;\n  }\n\n  async built(id) {\n    const row = await pool.query('SELECT * FROM teams WHERE id = $1', [id]);\n${body}    out.team = row;\n    return out;\n  }\n}\n\nmodule.exports = { Teams };\n`;
    const csGet = '            var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n';
    const csEnv = { file: 'Api/Envelope.cs', text: 'namespace Api\n{\n    public class Envelope\n    {\n        public object Team { get; set; }\n\n        public Envelope Me()\n        {\n            return this;\n        }\n    }\n}\n' };
    const csTeams = (usings, params, body, result) => ({ file: 'Api/Teams.cs', text: `${usings}\nnamespace Api\n{\n    public class Team\n    {\n        public int Id { get; set; }\n    }\n\n    public class Teams\n    {\n        private readonly HttpClient _http;\n\n        public async Task<object> Built(int id${params})\n        {\n${csGet}${body}            return ${result};\n        }\n    }\n}\n` });
    const csView = (ns, keeps) => `namespace ${ns}\n{\n    public class TeamView\n    {\n        public object Data { get; }\n        public TeamView(Team row)\n        {\n            ${keeps ? 'Data = row;' : 'Data = row.Id;'}\n        }\n    }\n}\n`;
    const csBased = (decl) => ({ file: 'Api/TeamView.cs', text: `namespace Api\n{\n    public class Base\n    {\n        public int Id { get; }\n        public Base(Team row)\n        {\n            Id = row.Id;\n        }\n    }\n\n    ${decl}\n}\n` });
    const rs = (struct, expr) => ({ file: 'src/teams.rs', text: `pub struct Team {\n    pub id: i64,\n}\n\n${struct}\n\npub async fn built(id: i64) -> TeamView {\n    let team: Team = reqwest::get(format!("https://api.example.com/teams/{}", id)).await.unwrap().json().await.unwrap();\n    ${expr}\n}\n` });
    const rsProjNew = 'pub struct TeamView(pub Team);\n\nimpl TeamView {\n    pub fn new(row: Team) -> Self {\n        TeamView(Team { id: row.id })\n    }\n}\n';
    const rsKeepNew = 'pub struct TeamView {\n    pub team: Team,\n}\n\nimpl TeamView {\n    pub fn new(row: Team) -> Self {\n        TeamView { team: row }\n    }\n}\n';
    const cases = {
      'C# class named with another namespace than the using (cal4-v2 csQualifiedOther)': [csTeams('using App.Views;', '', '', 'new App.Legacy.TeamView(team)'), { file: 'App/Views/TeamView.cs', text: csView('App.Views', false) }, { file: 'App/Legacy/TeamView.cs', text: csView('App.Legacy', true) }],
      'C# class named with its namespace, no using (cal4-v2 csQualifiedOnly)': [csTeams('', '', '', 'new App.Legacy.TeamView(team)'), { file: 'App/Views/TeamView.cs', text: csView('App.Views', false) }, { file: 'App/Legacy/TeamView.cs', text: csView('App.Legacy', true) }],
      'C# class the using brings in (cal4-v2 csUsing)': [csTeams('using App.Views;', '', '', 'new TeamView(team)'), { file: 'App/Views/TeamView.cs', text: csView('App.Views', false) }, { file: 'App/Legacy/TeamView.cs', text: csView('App.Legacy', true) }],
      'C# record with a parameter list over a projecting base': [csTeams('', '', '', 'new TeamView(team)'), csBased('public record TeamView(Team Row) : Base(Row);')],
      'C# class with a primary constructor over a projecting base': [csTeams('', '', '', 'new TeamView(team)'), csBased('public class TeamView(Team row) : Base(row) { }')],
      'C# method returning this on a fresh instance': [csTeams('', '', '            var env = new Envelope().Me();\n            env.Team = team;\n', 'env'), csEnv],
      'C# method returning this on a parameter': [csTeams('', ', Envelope given', '            var env = given.Me();\n            env.Team = team;\n', 'env'), csEnv],
      'Rust tuple struct with a projecting new (cal4-v2 rsTupleWithProjNew)': [rs(rsProjNew, 'TeamView(team)')],
      'Rust tuple struct alone (cal4-v2 rsTupleBare)': [rs('pub struct TeamView(pub Team);\n', 'TeamView(team)')],
      'Rust projecting new (cal4-v2 rsNewProj)': [rs(rsProjNew, 'TeamView::new(team)')],
      'Rust new that keeps the row': [rs(rsKeepNew, 'TeamView::new(team)')],
      'Python dataclass over a projecting base (cal4-v2 pyDataclassInherit)': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\n@dataclass\nclass TeamView(Base):\n    team: object\n`, 'TeamView(team)') }],
      'Python dataclass over a projecting base, by keyword (cal4-v2 pyDataclassInheritKw)': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\n@dataclass\nclass TeamView(Base):\n    team: object\n`, 'TeamView(team=team)') }],
      'Python dataclasses.dataclass over a projecting base': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\n@dataclasses.dataclass\nclass TeamView(Base):\n    team: object\n`, 'TeamView(team)') }],
      'Python dataclass with init=False over a projecting base': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\n@dataclass(init=False)\nclass TeamView(Base):\n    team: object = None\n`, 'TeamView(team)') }],
      'Python dataclass with its own projecting __init__': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\n@dataclass\nclass TeamView(Base):\n    team: object\n\n    def __init__(self, row):\n        self.team = row.id\n`, 'TeamView(team)') }],
      'Python plain class over a projecting base (cal4-v2 pyPlainInherit)': [{ file: 'app/teams.py', text: pyView(`${pyBase}\n\nclass TeamView(Base):\n    pass\n`, 'TeamView(team)') }],
      'Python module-level fresh instance read on its own (cal4-v2 pyModuleDirect)': [{ file: 'app/teams.py', text: pyRecv('', '    out = DEFAULT\n', 'DEFAULT = Envelope()\n\n\n') }],
      'Python method of a module-level fresh instance (cal4-v2 pyModuleMethod)': [{ file: 'app/teams.py', text: pyRecv('', '    out = DEFAULT.me()\n', 'DEFAULT = Envelope()\n\n\n') }],
      'Python method of an imported module-level fresh instance (cal4-v2 pyRecvModuleImported)': [{ file: 'app/teams.py', text: `import requests\nfrom app import env\n\n\ndef built(id):\n${pyGet}    out = env.DEFAULT.me()\n    out.team = team\n    return out\n` }, { file: 'app/env.py', text: `${pyEnv}DEFAULT = Envelope()\n` }],
      'Python method of a port read (cal4-v2 pyRecvHeld)': [{ file: 'app/teams.py', text: pyRecv('', '    out = load(id).me()\n', 'def load(id):\n    return requests.get(f"https://api.example.com/accounts/{id}").json()\n\n\n') }],
      'Python method of a parameter': [{ file: 'app/teams.py', text: pyRecv('', '    out = id.me()\n') }],
      'JavaScript module-level fresh instance read on its own (cal4-v2 jsModuleDirect)': [db, { file: 'server/teams.js', text: jsRecv('', '  const out = DEFAULT;\n').replace('async function built', 'const DEFAULT = new Envelope();\n\nasync function built') }],
      'JavaScript method of a module-level fresh instance (cal4-v2 jsModuleMethod)': [db, { file: 'server/teams.js', text: jsRecv('', '  const out = DEFAULT.self();\n').replace('async function built', 'const DEFAULT = new Envelope();\n\nasync function built') }],
      'JavaScript method returning this on a port read (cal4-v2 jsRecvAwaitHeld)': [db, { file: 'server/teams.js', text: jsRecv('', '  const out = (await load(id)).self();\n').replace('async function built', "async function load(id) {\n  return pool.query('SELECT * FROM accounts WHERE id = $1', [id]);\n}\n\nasync function built") }],
      'JavaScript method of the object the method runs on': [db, { file: 'server/teams.js', text: jsClass('    const out = this.self();\n') }],
      'JavaScript the object the method runs on read on its own': [db, { file: 'server/teams.js', text: jsClass('    const out = this;\n') }],
    };
    const marks = {};
    for (const [name, sources] of Object.entries(cases)) {
      const flows = await flowsOf(sources);
      const flow = flows.functions.filter((fn) => /^(built|Teams\.Built|Teams\.built)$/.test(fn.name)).flatMap((fn) => fn.flows).find((item) => ['net.in', 'store.read'].includes(item.source.kind) && item.identity.some((id) => id.includes('teams')));
      marks[name] = flow.into ? 'into' : flow.nested ? 'nested' : flow.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain';
    }
    assert.deepStrictEqual(marks, {
      'C# class named with another namespace than the using (cal4-v2 csQualifiedOther)': 'nested',
      'C# class named with its namespace, no using (cal4-v2 csQualifiedOnly)': 'nested',
      'C# class the using brings in (cal4-v2 csUsing)': 'mapped',
      'C# record with a parameter list over a projecting base': 'nested',
      'C# class with a primary constructor over a projecting base': 'nested',
      'C# method returning this on a fresh instance': 'nested',
      'C# method returning this on a parameter': 'into',
      'Rust tuple struct with a projecting new (cal4-v2 rsTupleWithProjNew)': 'nested',
      'Rust tuple struct alone (cal4-v2 rsTupleBare)': 'nested',
      'Rust projecting new (cal4-v2 rsNewProj)': 'mapped',
      'Rust new that keeps the row': 'nested',
      'Python dataclass over a projecting base (cal4-v2 pyDataclassInherit)': 'nested',
      'Python dataclass over a projecting base, by keyword (cal4-v2 pyDataclassInheritKw)': 'nested',
      'Python dataclasses.dataclass over a projecting base': 'nested',
      'Python dataclass with init=False over a projecting base': 'mapped',
      'Python dataclass with its own projecting __init__': 'mapped',
      'Python plain class over a projecting base (cal4-v2 pyPlainInherit)': 'mapped',
      'Python module-level fresh instance read on its own (cal4-v2 pyModuleDirect)': 'nested',
      'Python method of a module-level fresh instance (cal4-v2 pyModuleMethod)': 'nested',
      'Python method of an imported module-level fresh instance (cal4-v2 pyRecvModuleImported)': 'nested',
      'Python method of a port read (cal4-v2 pyRecvHeld)': 'into',
      'Python method of a parameter': 'into',
      'JavaScript module-level fresh instance read on its own (cal4-v2 jsModuleDirect)': 'nested',
      'JavaScript method of a module-level fresh instance (cal4-v2 jsModuleMethod)': 'nested',
      'JavaScript method returning this on a port read (cal4-v2 jsRecvAwaitHeld)': 'into',
      'JavaScript method of the object the method runs on': 'into',
      'JavaScript the object the method runs on read on its own': 'into',
    });
  },

  async 'a callback parameter holds what the callback runs on, a class decorator leaves the constructors unknown, and a bare call runs on the caller only in C# (cal4-v3)'() {
    const jsHead = (extra) => `const express = require("express");\nconst { pool } = require("../db");\n${extra}\nconst router = express.Router();\n\n`;
    const jsRoute = (res, body) => `router.get("/${res}/:id", async (req, res) => {\n  const row = await pool.query("SELECT * FROM ${res} WHERE id = $1", [req.params.id]);\n${body}});\n`;
    const jsProjected = '  res.json({ id: row.id, title: row.title });\n';
    const helpers = "const TEMPLATES = [{ kind: 'team', ok: true }, { kind: 'user', ok: true }];\n\nfunction pick(kind) {\n  return TEMPLATES.filter((t) => t.kind === kind)[0];\n}\n\nfunction envelope() {\n  this.ok = true;\n  return this;\n}\n\nmodule.exports = { pick, envelope, TEMPLATES };\n";
    const js = (body) => [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/helpers.js', text: helpers },
      { file: 'server/routes/a.js', text: `${jsHead('')}${['orders', 'invoices', 'customers', 'products'].map((r) => jsRoute(r, jsProjected)).join('\n')}\nmodule.exports = router;\n` },
      { file: 'server/routes/b.js', text: `${jsHead('const { pick, envelope, TEMPLATES } = require("../helpers");\n')}${['carts', 'reviews', 'shipments', 'users', 'tags'].map((r) => jsRoute(r, jsProjected)).join('\n')}\n${jsRoute('teams', body)}\nmodule.exports = router;\n` },
    ];
    const pyHead = 'import requests\nfrom fastapi import APIRouter\n\nfrom app.views import TeamView\n\nrouter = APIRouter()\n\n';
    const pyRoute = (res, body) => `\n@router.get("/${res}/{id}")\ndef get_${res}(id: int):\n    item = requests.get(f"https://api.example.com/${res}/{id}").json()\n${body}`;
    const pyProjected = '    return {"id": item.id, "name": item.name}\n';
    const py = (decorator) => [
      { file: 'app/__init__.py', text: '' },
      { file: 'app/views.py', text: `import attr\nfrom attrs import define\n\n\nclass Base:\n    def __init__(self, row):\n        self.id = row.id\n        self.name = row.name\n\n\n${decorator}\nclass TeamView(Base):\n    team: object\n` },
      { file: 'app/a.py', text: pyHead + ['orders', 'invoices', 'customers', 'products', 'carts'].map((r) => pyRoute(r, pyProjected)).join('\n') },
      { file: 'app/b.py', text: `${pyHead}${['reviews', 'shipments', 'users', 'tags'].map((r) => pyRoute(r, pyProjected)).join('\n')}\n${pyRoute('teams', '    return TeamView(item)\n')}` },
    ];
    const reports = {
      'JavaScript helper picking an element of a module-level literal array by a callback (cal4-v3 jsCbHelper)': js('  const out = pick("team");\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript element of a module-level literal array picked by a callback in place (cal4-v3 jsCbInPlace)': js('  const out = TEMPLATES.filter((t) => t.ok)[0];\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript element of a local literal array picked by a callback (cal4-v3 jsCbLocal)': js('  const list = [{ ok: true }];\n  const out = list.filter((t) => t.ok)[0];\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript bare call of a function returning this (cal4-v3 jsBareThis)': js('  const out = envelope();\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript literal written in place (cal4-v3 jsLiteralControl)': js('  const out = { ok: true };\n  out.team = row;\n  res.json(out);\n'),
      'Python attrs class over a projecting base (cal4-v3 pyAttrs)': py('@attr.s(auto_attribs=True)'),
      'Python attrs define over a projecting base (cal4-v3 pyAttrsDefine)': py('@define'),
      'Python plain class over a projecting base': py(''),
    };
    const results = {};
    for (const [name, sources] of Object.entries(reports)) {
      const flows = await flowsOf(sources);
      const routes = flows.functions.filter((fn) => fn.file === sources[sources.length - 1].file);
      const row = routes.flatMap((fn) => fn.flows).filter((flow) => ['net.in', 'store.read'].includes(flow.source.kind)).sort((a, b) => b.source.line - a.source.line)[0];
      const teams = routes.find((fn) => fn.flows.includes(row));
      const { findings, review } = analyzeConsistency({ flows });
      const reported = [...findings, ...review].some((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP') && item.file === teams.file && item.line === row.source.line);
      results[name] = `${row.into ? 'into' : row.nested ? 'nested' : row.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain'} ${reported ? 'reported' : 'quiet'}`;
    }
    assert.deepStrictEqual(results, {
      'JavaScript helper picking an element of a module-level literal array by a callback (cal4-v3 jsCbHelper)': 'nested reported',
      'JavaScript element of a module-level literal array picked by a callback in place (cal4-v3 jsCbInPlace)': 'nested reported',
      'JavaScript element of a local literal array picked by a callback (cal4-v3 jsCbLocal)': 'nested reported',
      'JavaScript bare call of a function returning this (cal4-v3 jsBareThis)': 'nested reported',
      'JavaScript literal written in place (cal4-v3 jsLiteralControl)': 'nested reported',
      'Python attrs class over a projecting base (cal4-v3 pyAttrs)': 'nested reported',
      'Python attrs define over a projecting base (cal4-v3 pyAttrsDefine)': 'nested reported',
      'Python plain class over a projecting base': 'mapped quiet',
    });

    const jsGet = "  const res = await fetch(`https://api.example.com/teams/${id}`);\n  const team = await res.json();\n";
    const jsWhole = (head, body) => `${head}\n\nasync function built(id, given) {\n${jsGet}${body}}\n\nmodule.exports = { built };\n`;
    const jsFn = (head, body) => jsWhole(head, `${body}  out.team = team;\n  return out;\n`);
    const mark = (handed) => jsWhole('', `  const mark = (list) => list.forEach((t) => {\n    t.team = team;\n    send(t);\n  });\n  mark(${handed});\n`);
    const templates = "const TEMPLATES = [{ kind: 'team', ok: true }, { kind: 'user', ok: true }];\n";
    const tsView = (decorator) => `class Base {\n  constructor(row) {\n    this.id = row.id;\n  }\n}\n\n${decorator}\nclass TeamView extends Base {}\n\nexport async function built(id: number) {\n${jsGet}  return new TeamView(team);\n}\n`;
    const csTeams = (body) => ({ file: 'Api/Teams.cs', text: `using System.Net.Http;\nusing System.Net.Http.Json;\nusing System.Threading.Tasks;\n\nnamespace Api\n{\n    public class Team\n    {\n        public int Id { get; set; }\n    }\n\n    public class Teams\n    {\n        private readonly HttpClient _http;\n        public object Team { get; set; }\n\n        public Teams Me()\n        {\n            return this;\n        }\n\n        public async Task<object> Built(int id)\n        {\n            var team = await _http.GetFromJsonAsync<Team>($"/api/teams/{id}");\n${body}            return env;\n        }\n    }\n}\n` });
    const cases = {
      'JavaScript callback over a module-level literal array, in a helper (cal4-v3 jsCallbackHelper)': [{ file: 'src/teams.js', text: jsFn(`${templates}\nfunction pick(kind) {\n  return TEMPLATES.filter((t) => t.kind === kind)[0];\n}`, "  const out = pick('team');\n") }],
      'JavaScript callback over a module-level literal array, or a literal (cal4-v3 jsCallbackHelperOr)': [{ file: 'src/teams.js', text: jsFn(`${templates}\nfunction pick(kind) {\n  return TEMPLATES.find((t) => t.kind === kind) || { ok: false };\n}`, "  const out = pick('team');\n") }],
      'JavaScript callback over a module-level literal array, in place (cal4-v3 jsCallbackInPlace)': [{ file: 'src/teams.js', text: jsFn(templates, '  const out = TEMPLATES.filter((t) => t.ok)[0];\n') }],
      'JavaScript callback over a local literal array (cal4-v3 jsCallbackLocalLiteral)': [{ file: 'src/teams.js', text: jsFn('', '  const list = [{ ok: true }];\n  const out = list.filter((t) => t.ok)[0];\n') }],
      'JavaScript callback that hands its element back, over a local literal array': [{ file: 'src/teams.js', text: jsFn('', '  const list = [{ ok: true }];\n  let out;\n  list.forEach((t) => { out = t; });\n') }],
      'JavaScript callback over a port read (cal4-v3 jsCallbackOnHeld)': [{ file: 'src/teams.js', text: jsFn('', "  const res2 = await fetch('https://api.example.com/accounts');\n  const accounts = await res2.json();\n  const out = accounts.filter((t) => t.ok)[0];\n") }],
      'JavaScript callback that hands its element back, over a parameter used only for calls on it': [{ file: 'src/teams.js', text: jsFn('', '  let out;\n  given.forEach((t) => { out = t; });\n') }],
      'JavaScript callback that hands its element back, over a parameter read as data': [{ file: 'src/teams.js', text: jsFn('', '  let out;\n  if (!given.length) return null;\n  given.forEach((t) => { out = t; });\n') }],
      'JavaScript bare call of a function returning this (cal4-v3 jsThisInFunction)': [{ file: 'src/teams.js', text: jsFn('function envelope() {\n  this.ok = true;\n  return this;\n}', '  const out = envelope();\n') }],
      'JavaScript function bound to a name whose callback writes into elements of a parameter it is called with': [{ file: 'src/teams.js', text: mark('given') }],
      'JavaScript function bound to a name whose callback writes into elements of a literal array it is called with': [{ file: 'src/teams.js', text: mark('[{ ok: true }]') }],
      'JavaScript method whose function cannot be told, on a parameter used only for calls on it': [{ file: 'src/teams.js', text: jsFn('', '  const out = given.copy();\n') }],
      'JavaScript method whose function cannot be told, on a parameter read as data': [{ file: 'src/teams.js', text: jsFn('', '  if (!given.id) return null;\n  const out = given.copy();\n') }],
      'JavaScript method whose function cannot be told, on an element of a port read (cal4-r10 jsRecvIndex)': [{ file: 'src/teams.js', text: jsFn('', "  const res2 = await fetch('https://api.example.com/accounts');\n  const rows = await res2.json();\n  const out = rows[0].self();\n") }],
      'JavaScript method whose function cannot be told, on an element of a literal array': [{ file: 'src/teams.js', text: jsFn('', '  const out = [{ ok: true }][0].self();\n') }],
      'TypeScript decorated class over a projecting base': [{ file: 'src/teams.ts', text: tsView('@sealed') }],
      'TypeScript plain class over a projecting base': [{ file: 'src/teams.ts', text: tsView('') }],
      'C# bare call of a method returning this': [csTeams('            var env = Me();\n            env.Team = team;\n')],
      'C# callback over a local list of fresh instances': [csTeams('            var list = new List<Teams> { new Teams() };\n            var env = list.First(t => t.Team == null);\n            env.Team = team;\n')],
    };
    const marks = {};
    for (const [name, sources] of Object.entries(cases)) {
      const flows = await flowsOf(sources);
      const flow = flows.functions.filter((fn) => /^(built|Teams\.Built)$/.test(fn.name)).flatMap((fn) => fn.flows).find((item) => item.source.kind === 'net.in' && item.source.line === Math.min(...flows.functions.filter((fn) => /^(built|Teams\.Built)$/.test(fn.name)).flatMap((fn) => fn.flows).filter((other) => other.source.kind === 'net.in').map((other) => other.source.line)));
      marks[name] = flow.into ? 'into' : flow.nested ? 'nested' : flow.ops.some((op) => op.op === 'MAP') ? 'mapped' : 'plain';
    }
    assert.deepStrictEqual(marks, {
      'JavaScript callback over a module-level literal array, in a helper (cal4-v3 jsCallbackHelper)': 'nested',
      'JavaScript callback over a module-level literal array, or a literal (cal4-v3 jsCallbackHelperOr)': 'nested',
      'JavaScript callback over a module-level literal array, in place (cal4-v3 jsCallbackInPlace)': 'nested',
      'JavaScript callback over a local literal array (cal4-v3 jsCallbackLocalLiteral)': 'nested',
      'JavaScript callback that hands its element back, over a local literal array': 'nested',
      'JavaScript callback over a port read (cal4-v3 jsCallbackOnHeld)': 'into',
      'JavaScript callback that hands its element back, over a parameter used only for calls on it': 'nested',
      'JavaScript callback that hands its element back, over a parameter read as data': 'into',
      'JavaScript bare call of a function returning this (cal4-v3 jsThisInFunction)': 'nested',
      'JavaScript function bound to a name whose callback writes into elements of a parameter it is called with': 'into',
      'JavaScript function bound to a name whose callback writes into elements of a literal array it is called with': 'nested',
      'JavaScript method whose function cannot be told, on a parameter used only for calls on it': 'nested',
      'JavaScript method whose function cannot be told, on a parameter read as data': 'into',
      'JavaScript method whose function cannot be told, on an element of a port read (cal4-r10 jsRecvIndex)': 'into',
      'JavaScript method whose function cannot be told, on an element of a literal array': 'nested',
      'TypeScript decorated class over a projecting base': 'nested',
      'TypeScript plain class over a projecting base': 'mapped',
      'C# bare call of a method returning this': 'into',
      'C# callback over a local list of fresh instances': 'nested',
    });
  },

  async 'a method out of view gives back a got record only from data and when it is handed no fresh record, and a callback runs on an accumulator as well as elements (cal4-v4)'() {
    const jsHead = 'const express = require("express");\nconst { pool } = require("../db");\n\nconst router = express.Router();\n\n';
    const jsRoute = (res, body) => `router.post("/${res}/:id", async (req, res) => {\n  const row = await pool.query("SELECT * FROM ${res} WHERE id = $1", [req.params.id]);\n${body}});\n`;
    const jsProjected = '  res.json({ id: row.id, title: row.title });\n';
    const js = (body) => [
      { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" },
      { file: 'server/routes/a.js', text: `${jsHead}${['orders', 'invoices', 'customers', 'products'].map((r) => jsRoute(r, jsProjected)).join('\n')}\nmodule.exports = router;\n` },
      { file: 'server/routes/b.js', text: `${jsHead}${['carts', 'reviews', 'shipments', 'users', 'tags'].map((r) => jsRoute(r, jsProjected)).join('\n')}\n${jsRoute('teams', body)}\nmodule.exports = router;\n` },
    ];
    const pyHead = 'import requests\nfrom fastapi import APIRouter, Depends\n\nfrom app.deps import get_mapper\n\nrouter = APIRouter()\n\n';
    const pyRoute = (res, body) => `\n@router.get("/${res}/{id}")\ndef get_${res}(id: int, mapper=Depends(get_mapper)):\n    item = requests.get(f"https://api.example.com/${res}/{id}").json()\n${body}`;
    const pyProjected = '    return {"id": item.id, "name": item.name}\n';
    const py = (body) => [
      { file: 'app/__init__.py', text: '' },
      { file: 'app/deps.py', text: 'from mapperlib import Mapper\n\n\ndef get_mapper():\n    return Mapper()\n' },
      { file: 'app/a.py', text: pyHead + ['orders', 'invoices', 'customers', 'products', 'carts'].map((r) => pyRoute(r, pyProjected)).join('\n') },
      { file: 'app/b.py', text: `${pyHead}${['reviews', 'shipments', 'users', 'tags'].map((r) => pyRoute(r, pyProjected)).join('\n')}\n${pyRoute('teams', body)}` },
    ];
    const reports = {
      'JavaScript reduce from a fresh seed whose callback adds to it (cal4-v4 jsReduceEnvelope)': js('  const out = req.body.ids.reduce((acc, i) => {\n    acc.count += 1;\n    return acc;\n  }, { count: 0 });\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript reduce giving back its fresh seed (cal4-v4 jsReduceSum)': js('  const out = req.body.ids.reduce((acc, i) => acc, { count: 0 });\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript element of what map builds (cal4-v4 jsMapIndex)': js('  const out = req.body.ids.map((i) => ({ id: i }))[0];\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript method of a field of the request object (cal4-v4 jsParamMethod)': js('  const out = req.app.get("template");\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript reduce from a fresh seed over a port read (cal4-v4 jsReduceOverRows)': js('  const extra = await pool.query("SELECT * FROM members");\n  const out = extra.reduce((acc, m) => {\n    acc.count += 1;\n    return acc;\n  }, { count: 0 });\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript literal (cal4-v4 jsReduceCtl)': js('  const out = { count: req.body.ids.length };\n  out.team = row;\n  res.json(out);\n'),
      'JavaScript element of a port read found by a callback': js('  const extra = await pool.query("SELECT * FROM members");\n  const out = extra.rows.find((m) => m.ok);\n  out.team = row;\n  res.json(out);\n'),
      'Python method of an injected mapper (cal4-v4 pyMapperParam)': py('    out = mapper.envelope()\n    out.team = item\n    return out\n'),
      'Python reduce giving back its fresh seed (cal4-v4 pyReduce)': py('    out = functools.reduce(lambda acc, x: acc, [1], {"ok": True})\n    out.team = item\n    return out\n'),
      'Python constructor of a library class (cal4-v4 pyMapperCtl)': py('    out = types.SimpleNamespace(ok=True)\n    out.team = item\n    return out\n'),
    };
    const results = {};
    for (const [name, sources] of Object.entries(reports)) {
      const flows = await flowsOf(sources);
      const routes = flows.functions.filter((fn) => fn.file === sources[sources.length - 1].file);
      const last = Math.max(...routes.flatMap((fn) => fn.flows).filter((flow) => ['net.in', 'store.read'].includes(flow.source.kind)).map((flow) => flow.source.line));
      const teams = routes.find((fn) => fn.flows.some((flow) => flow.source.line === last));
      const row = teams.flows.filter((flow) => ['net.in', 'store.read'].includes(flow.source.kind)).sort((a, b) => a.source.line - b.source.line)[0];
      const { findings, review } = analyzeConsistency({ flows });
      const reported = [...findings, ...review].some((item) => item.rule === 'missing-step' && item.key.endsWith('| MAP') && item.file === teams.file && item.line === row.source.line);
      results[name] = `${row.into ? 'into' : row.nested ? 'nested' : 'plain'} ${reported ? 'reported' : 'quiet'}`;
    }
    assert.deepStrictEqual(results, {
      'JavaScript reduce from a fresh seed whose callback adds to it (cal4-v4 jsReduceEnvelope)': 'nested reported',
      'JavaScript reduce giving back its fresh seed (cal4-v4 jsReduceSum)': 'nested reported',
      'JavaScript element of what map builds (cal4-v4 jsMapIndex)': 'nested reported',
      'JavaScript method of a field of the request object (cal4-v4 jsParamMethod)': 'nested reported',
      'JavaScript reduce from a fresh seed over a port read (cal4-v4 jsReduceOverRows)': 'nested reported',
      'JavaScript literal (cal4-v4 jsReduceCtl)': 'nested reported',
      'JavaScript element of a port read found by a callback': 'into quiet',
      'Python method of an injected mapper (cal4-v4 pyMapperParam)': 'nested reported',
      'Python reduce giving back its fresh seed (cal4-v4 pyReduce)': 'nested reported',
      'Python constructor of a library class (cal4-v4 pyMapperCtl)': 'nested reported',
    });

    const jsGet = "  const res = await fetch(`https://api.example.com/teams/${id}`);\n  const team = await res.json();\n";
    const jsAcc = "  const res2 = await fetch('https://api.example.com/accounts');\n  const accounts = await res2.json();\n";
    const jsFn = (body, params = 'id') => [{ file: 'src/teams.js', text: `async function built(${params}) {\n${jsGet}${body}}\n\nmodule.exports = { built };\n` }];
    const jsOut = (body, params) => jsFn(`${body}  out.team = team;\n  return out;\n`, params);
    const pyGet = '    team = requests.get(f"https://api.example.com/teams/{id}").json()\n';
    const pyFn = (body, params = 'id') => [{ file: 'app/teams.py', text: `import requests\n\n\nclass Account:\n    id: int\n    name: str\n\n\ndef built(${params}):\n${pyGet}${body}    out.team = team\n    return out\n` }];
    const csFn = (members, params, body) => [{ file: 'Api/Svc.cs', text: `using System.Net.Http;\nusing System.Net.Http.Json;\nusing System.Threading.Tasks;\nusing AutoMapper;\n\nnamespace App.Api\n{\n    public class Row { public int Id { get; set; } public string Title { get; set; } public Row Team { get; set; } }\n    public class TeamDto { public Row Team { get; set; } }\n    public class Svc\n    {\n${members}        public async Task<object> Built(${params})\n        {\n            var team = await http.GetFromJsonAsync<Row>($"https://api.example.com/teams/{id}");\n${body}            return dto;\n        }\n    }\n}\n` }];
    const rsFn = (params, body) => [{ file: 'src/teams.rs', text: `use serde::Deserialize;\n\n#[derive(Deserialize)]\npub struct Row { pub id: i64, pub title: String }\n\npub async fn built(client: &reqwest::Client, id: i64${params}) -> Out {\n    let team: Row = client.get(format!("https://api.example.com/teams/{}", id)).send().await.unwrap().json().await.unwrap();\n${body}    out\n}\n` }];
    const cases = {
      'JavaScript reduce over a port read whose callback writes into the accumulator (cal4-v4 jsReduceAccOnHeld)': jsFn(`${jsAcc}  const out = accounts.reduce((acc, a) => {\n    acc.team = team;\n    return acc;\n  }, {});\n  return out;\n`),
      'JavaScript reduce over a literal array whose callback writes into the accumulator (cal4-v4 jsReduceAccOnLiteral)': jsFn('  const list = [1, 2];\n  const out = list.reduce((acc, a) => {\n    acc.team = team;\n    return acc;\n  }, {});\n  return out;\n'),
      'JavaScript reduce from a seed set to a literal, over a port read': jsOut(`${jsAcc}  const seed = { count: 0 };\n  const out = accounts.reduce((acc, a) => acc, seed);\n`),
      'JavaScript reduce with no seed over a port read': jsOut(`${jsAcc}  const out = accounts.reduce((acc, a) => acc);\n`),
      'JavaScript method of a parameter used only for calls on it (cal4-v4 jsParamFactory)': jsOut('  const out = factory.create();\n', 'id, factory'),
      'JavaScript method of a parameter handed a literal (cal4-v4 jsParamBuilderChain)': jsOut('  const out = builder.envelope({ ok: true });\n', 'id, builder'),
      'JavaScript method of a plain value parameter (cal4-v4 jsParamStringMethod)': jsOut('  const out = name.trim();\n', 'id, name'),
      'JavaScript element of what map builds from a port read (cal4-v4 jsMapLiteralOnHeld)': jsOut(`${jsAcc}  const out = accounts.map((a) => ({ id: a.id }))[0];\n`),
      'JavaScript element of what map reads from a port read': jsOut(`${jsAcc}  const out = accounts.map((a) => a.owner)[0];\n`),
      'JavaScript element of a port read found by a callback': jsOut(`${jsAcc}  const out = accounts.find((a) => a.id === id);\n`),
      'JavaScript method out of view on a port read (cal4-v4 jsToJSONOnHeld)': jsOut(`${jsAcc}  const out = accounts.toJSON();\n`),
      'JavaScript function bound to a name handed a literal (cal4-v4 jsNamedFillFresh)': jsFn('  const fill = (o) => {\n    o.team = team;\n    return o;\n  };\n  const out = fill({ ok: true });\n  return out;\n'),
      'JavaScript function bound to a name handed a port read (cal4-v4 jsNamedFillHeld)': jsFn(`${jsAcc}  const fill = (o) => {\n    o.team = team;\n    return o;\n  };\n  const out = fill(accounts);\n  return out;\n`),
      'Python method of a parameter used only for calls on it (cal4-v4 pyParamMapper)': pyFn('    out = mapper.to_view()\n', 'id, mapper'),
      'Python factory method of a parameter (cal4-v4 pyParamSession)': pyFn('    out = factory.make_envelope()\n', 'id, factory'),
      'Python method out of view on a port read (cal4-v4 pyCopyOnHeld)': pyFn('    account = requests.get("https://api.example.com/account").json()\n    out = account.copy()\n'),
      'Python method out of view on a parameter typed as a declared record': pyFn('    out = account.copy()\n', 'id, account: Account'),
      'C# method of a mapper parameter (cal4-v4 csParamMapper)': csFn('', 'HttpClient http, IMapper mapper, int id', '            var dto = mapper.Map<TeamDto>(new Row());\n            dto.Team = team;\n'),
      'C# method of a mapper field (cal4-v4 csFieldMapper)': csFn('        private readonly IMapper _mapper;\n', 'HttpClient http, int id', '            var dto = _mapper.Map<TeamDto>(new Row());\n            dto.Team = team;\n'),
      'C# Aggregate from a fresh seed whose callback writes into the accumulator (cal4-v4 csAggregateAcc)': csFn('', 'HttpClient http, int id', '            var list = await http.GetFromJsonAsync<List<Row>>("https://api.example.com/rows");\n            var dto = list.Aggregate(new TeamDto(), (acc, r) => { acc.Team = team; return acc; });\n'),
      'C# method out of view on a parameter typed as a declared record': csFn('', 'HttpClient http, Row row, int id', '            var dto = row.Clone();\n            dto.Team = team;\n'),
      'Rust method of a builder parameter (cal4-v4 rsParamBuilder)': rsFn(', builder: &Builder', '    let mut out = builder.build();\n    out.team = team;\n'),
      'Rust fold from a fresh seed whose closure writes into the accumulator (cal4-v4 rsFoldAcc)': rsFn(', rows: Vec<Row>', '    let out = rows.iter().fold(Out::default(), |mut acc, r| { acc.team = team.clone(); acc });\n'),
      'Rust element of a parameter typed as a list of a declared record': rsFn(', rows: Vec<Row>', '    let mut out = rows.into_iter().next().unwrap();\n    out.team = team;\n'),
    };
    const marks = {};
    for (const [name, sources] of Object.entries(cases)) {
      const flows = await flowsOf(sources);
      const built = flows.functions.filter((fn) => /^(built|Svc\.Built)$/.test(fn.name)).flatMap((fn) => fn.flows).filter((flow) => flow.source.kind === 'net.in');
      const flow = built.find((item) => item.source.line === Math.min(...built.map((other) => other.source.line)));
      marks[name] = flow.into ? 'into' : flow.nested ? 'nested' : 'plain';
    }
    assert.deepStrictEqual(marks, {
      'JavaScript reduce over a port read whose callback writes into the accumulator (cal4-v4 jsReduceAccOnHeld)': 'nested',
      'JavaScript reduce over a literal array whose callback writes into the accumulator (cal4-v4 jsReduceAccOnLiteral)': 'nested',
      'JavaScript reduce from a seed set to a literal, over a port read': 'nested',
      'JavaScript reduce with no seed over a port read': 'into',
      'JavaScript method of a parameter used only for calls on it (cal4-v4 jsParamFactory)': 'nested',
      'JavaScript method of a parameter handed a literal (cal4-v4 jsParamBuilderChain)': 'nested',
      'JavaScript method of a plain value parameter (cal4-v4 jsParamStringMethod)': 'nested',
      'JavaScript element of what map builds from a port read (cal4-v4 jsMapLiteralOnHeld)': 'nested',
      'JavaScript element of what map reads from a port read': 'into',
      'JavaScript element of a port read found by a callback': 'into',
      'JavaScript method out of view on a port read (cal4-v4 jsToJSONOnHeld)': 'into',
      'JavaScript function bound to a name handed a literal (cal4-v4 jsNamedFillFresh)': 'nested',
      'JavaScript function bound to a name handed a port read (cal4-v4 jsNamedFillHeld)': 'into',
      'Python method of a parameter used only for calls on it (cal4-v4 pyParamMapper)': 'nested',
      'Python factory method of a parameter (cal4-v4 pyParamSession)': 'nested',
      'Python method out of view on a port read (cal4-v4 pyCopyOnHeld)': 'into',
      'Python method out of view on a parameter typed as a declared record': 'into',
      'C# method of a mapper parameter (cal4-v4 csParamMapper)': 'nested',
      'C# method of a mapper field (cal4-v4 csFieldMapper)': 'nested',
      'C# Aggregate from a fresh seed whose callback writes into the accumulator (cal4-v4 csAggregateAcc)': 'nested',
      'C# method out of view on a parameter typed as a declared record': 'into',
      'Rust method of a builder parameter (cal4-v4 rsParamBuilder)': 'nested',
      'Rust fold from a fresh seed whose closure writes into the accumulator (cal4-v4 rsFoldAcc)': 'nested',
      'Rust element of a parameter typed as a list of a declared record': 'into',
    });
  },
};
