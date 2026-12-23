const assert = require('assert');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');

/**
 * The flows of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources) {
  await prepare(sources.map((source) => source.file));
  return buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow), {});
}

const CLIENT_CASES = {
  js: [
    { file: 'server/client.js', text: "class GitHubClient {\n  async ensureAuthenticated() {\n    this.token = await fetch('/token');\n  }\n\n  async listRepos(org) {\n    await this.ensureAuthenticated();\n    return fetch(`/orgs/${org}`);\n  }\n}\n\nmodule.exports = { GitHubClient };\n" },
    { file: 'server/routes.js', text: "const express = require('express');\nconst { GitHubClient } = require('./client');\nconst router = express.Router();\n\nrouter.post('/repos.sync', async (req, res) => {\n  const client = new GitHubClient();\n  const repos = await client.listRepos(req.body.org);\n  res.json(repos);\n});\n\nmodule.exports = router;\n" },
  ],
  py: [
    { file: 'app/client.py', text: "import httpx\n\n\nclass GitHubClient:\n    def _authenticate(self):\n        self.token = httpx.get('/token').json()\n\n    def list_repos(self, org: str):\n        self._authenticate()\n        return httpx.get(f'/orgs/{org}').json()\n" },
    { file: 'app/views.py', text: "from fastapi import APIRouter\nfrom .client import GitHubClient\n\nrouter = APIRouter()\n\n\n@router.post('/repos/sync')\ndef sync_repos(org: str):\n    client = GitHubClient()\n    repos = client.list_repos(org)\n    return repos\n" },
  ],
  cs: [
    { file: 'Api/GitHubClient.cs', text: 'namespace Api;\n\npublic class GitHubClient\n{\n    private readonly HttpClient _http;\n    public GitHubClient(HttpClient http) { _http = http; }\n\n    private async Task Authorize()\n    {\n        await _http.GetAsync("/token");\n    }\n\n    public async Task<string> ListRepos(string org)\n    {\n        await Authorize();\n        return await _http.GetStringAsync($"/orgs/{org}");\n    }\n}\n' },
    { file: 'Api/ReposController.cs', text: 'using Microsoft.AspNetCore.Mvc;\n\nnamespace Api;\n\n[ApiController]\n[Route("api/repos")]\npublic class ReposController : ControllerBase\n{\n    private readonly GitHubClient _client;\n    private readonly IAuthorizationService _authorizationService;\n    public ReposController(GitHubClient client, IAuthorizationService a) { _client = client; _authorizationService = a; }\n\n    private async Task RequireAdmin()\n    {\n        await _authorizationService.AuthorizeAsync(User, "admin");\n    }\n\n    [HttpPost("sync")]\n    public async Task<IActionResult> Sync(string org)\n    {\n        var repos = await _client.ListRepos(org);\n        return Ok(repos);\n    }\n\n    [HttpPost("purge")]\n    public async Task<IActionResult> Purge()\n    {\n        await RequireAdmin();\n        return Ok();\n    }\n}\n' },
  ],
  rs: [
    { file: 'src/client.rs', text: 'pub struct GitHubClient { token: String }\n\nimpl GitHubClient {\n    pub async fn authenticate(&mut self) {\n        self.token = reqwest::get("/token").await.unwrap().text().await.unwrap();\n    }\n\n    pub async fn list_repos(&mut self, org: &str) -> String {\n        self.authenticate().await;\n        reqwest::get(format!("/orgs/{}", org)).await.unwrap().text().await.unwrap()\n    }\n}\n' },
    { file: 'src/routes.rs', text: 'use axum::Json;\nuse crate::client::GitHubClient;\n\npub async fn sync_repos(Json(org): Json<String>) -> Json<String> {\n    let mut client = GitHubClient { token: String::new() };\n    Json(client.list_repos(&org).await)\n}\n\npub fn router() -> axum::Router {\n    axum::Router::new().route("/repos/sync", axum::routing::post(sync_repos))\n}\n' },
  ],
};

const HELPER_CASES = {
  js: [
    { file: "server/permissions.js", text: "class Permissions {\n  checkPermission(user, role) {\n    if (!user || !user.roles.includes(role)) throw new Error('forbidden');\n  }\n\n  requireAdmin(user) {\n    this.checkPermission(user, 'admin');\n  }\n}\n\nmodule.exports = { permissions: new Permissions(), Permissions };\n" },
    { file: "server/routes.js", text: "const express = require('express');\nconst { Permissions } = require('./permissions');\nconst db = require('./db');\nconst router = express.Router();\nconst permissions = new Permissions();\n\nrouter.delete('/docs/:id', async (req, res) => {\n  permissions.requireAdmin(req.user);\n  await db.query('DELETE FROM docs WHERE id = $1', [req.params.id]);\n  res.json({ ok: true });\n});\n\nmodule.exports = router;\n" },
  ],
  py: [
    { file: "app/perms.py", text: "from fastapi import HTTPException\n\n\nclass PermissionService:\n    def check_permission(self, user, action: str):\n        if action not in user.permissions:\n            raise HTTPException(status_code=403)\n\n    def ensure_owner(self, user, doc):\n        self.check_permission(user, 'own')\n" },
    { file: "app/views.py", text: "from fastapi import APIRouter\nfrom .perms import PermissionService\nfrom .db import session\n\nrouter = APIRouter()\n\n\n@router.delete('/docs/{doc_id}')\ndef delete_doc(doc_id: int, user):\n    perms = PermissionService()\n    doc = session.get(Doc, doc_id)\n    perms.ensure_owner(user, doc)\n    session.delete(doc)\n    session.commit()\n" },
  ],
  cs: [
    { file: "Api/BaseApiController.cs", text: "using Microsoft.AspNetCore.Mvc;\n\nnamespace Api;\n\npublic class BaseApiController : ControllerBase\n{\n    protected readonly IAuthorizationService _authorizationService;\n    public BaseApiController(IAuthorizationService a) { _authorizationService = a; }\n\n    protected async Task EnsureAdmin()\n    {\n        await CheckPermission(\"admin\");\n    }\n\n    private async Task CheckPermission(string policy)\n    {\n        var result = await _authorizationService.AuthorizeAsync(User, policy);\n        if (!result.Succeeded) throw new UnauthorizedAccessException();\n    }\n}\n" },
    { file: "Api/OrdersController.cs", text: "using Microsoft.AspNetCore.Mvc;\n\nnamespace Api;\n\n[ApiController]\n[Route(\"api/orders\")]\npublic class OrdersController : BaseApiController\n{\n    private readonly AppDb _db;\n    public OrdersController(AppDb db, IAuthorizationService a) : base(a) { _db = db; }\n\n    [HttpDelete(\"{id}\")]\n    public async Task<IActionResult> Delete(int id)\n    {\n        await EnsureAdmin();\n        var order = await _db.Orders.FindAsync(id);\n        _db.Orders.Remove(order);\n        await _db.SaveChangesAsync();\n        return Ok();\n    }\n}\n" },
  ],
  rs: [
    { file: "src/authz.rs", text: "pub struct Authz;\n\nimpl Authz {\n    pub fn check_permission(&self, user: &User, perm: &str) -> Result<(), Error> {\n        if user.perms.contains(perm) { Ok(()) } else { Err(Error::Forbidden) }\n    }\n\n    pub fn ensure_admin(&self, user: &User) -> Result<(), Error> {\n        self.check_permission(user, \"admin\")\n    }\n}\n" },
    { file: "src/routes.rs", text: "use axum::Json;\nuse crate::authz::Authz;\n\npub async fn delete_doc(user: User, Json(id): Json<i64>) -> Result<Json<()>, Error> {\n    let authz = Authz;\n    authz.ensure_admin(&user)?;\n    sqlx::query(\"DELETE FROM docs WHERE id = $1\").bind(id).execute(&pool).await?;\n    Ok(Json(()))\n}\n\npub fn router() -> axum::Router {\n    axum::Router::new().route(\"/docs\", axum::routing::delete(delete_doc))\n}\n" },
  ],
  'py-base': [
    { file: "app/base.py", text: "from fastapi import HTTPException\n\n\nclass BaseView:\n    def check_permission(self, user, action: str):\n        if action not in user.permissions:\n            raise HTTPException(status_code=403)\n\n    def require_staff(self, user):\n        self.check_permission(user, 'staff')\n" },
    { file: "app/views.py", text: "from fastapi import APIRouter\nfrom .base import BaseView\nfrom .db import session\n\nrouter = APIRouter()\n\n\nclass DocView(BaseView):\n    @router.delete('/docs/{doc_id}')\n    def delete_doc(self, doc_id: int, user):\n        self.require_staff(user)\n        doc = session.get(Doc, doc_id)\n        session.delete(doc)\n        session.commit()\n" },
  ],
};

module.exports = {
  async 'a client class logging in for its own outgoing calls is no check of the entry caller, in all four languages'() {
    const checks = {};
    for (const [lang, sources] of Object.entries(CLIENT_CASES)) {
      const flows = await flowsOf(sources);
      for (const fn of flows.functions.filter((item) => item.entry)) checks[`${lang} ${fn.name}`] = fn.marks.filter((mark) => mark.includes(' > '));
    }
    assert.deepStrictEqual(checks, {
      'js (callback to router.post)': [],
      'py sync_repos': [],
      'cs ReposController.Sync': [],
      'cs ReposController.Purge': ['RequireAdmin > _authorizationService.AuthorizeAsync'],
      'rs sync_repos': [],
    });
  },

  async 'a helper object handed the caller, and a helper the entry class inherits, still check the caller, in all four languages'() {
    const checks = {};
    for (const [lang, sources] of Object.entries(HELPER_CASES)) {
      const flows = await flowsOf(sources);
      for (const fn of flows.functions.filter((item) => item.entry)) checks[`${lang} ${fn.name}`] = fn.marks.filter((mark) => mark.includes(' > '));
    }
    assert.deepStrictEqual(checks, {
      'js (callback to router.delete)': ['permissions.requireAdmin > this.checkPermission'],
      'py delete_doc': ['perms.ensure_owner > self.check_permission'],
      'cs OrdersController.Delete': ['EnsureAdmin > CheckPermission'],
      'rs delete_doc': ['authz.ensure_admin > self.check_permission'],
      'py-base DocView.delete_doc': ['self.require_staff > self.check_permission'],
    });
  },
};
