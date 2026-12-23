const assert = require('assert');
const { fingerprint } = require('../src/core');
const { prepare, languageOf } = require('../src/extract');
const { buildFlows } = require('../src/flow/flows');
const { analyzeConsistency } = require('../src/consistency');
const { callChecksCaller } = require('../src/flow/identity');

/**
 * The flows of some source texts.
 * @param {{file: string, text: string}[]} sources
 * @returns {Promise<ReturnType<typeof buildFlows>>}
 */
async function flowsOf(sources) {
  await prepare(sources.map((source) => source.file));
  return buildFlows(sources.map(({ file, text }) => fingerprint(languageOf(file), file, text, new Map(), { consistency: true }).flow), {});
}

/**
 * The local flows of one function in short form: source, operations and sink.
 * @param {ReturnType<typeof buildFlows>} flows
 * @param {string} name the function's name
 * @returns {string[]}
 */
function localOf(flows, name) {
  return flows.functions.filter((fn) => fn.name === name).flatMap((fn) => fn.flows.map((flow) => `${flow.source.kind} ${flow.ops.map((op) => op.op).join('>') || '-'} ${flow.sink.kind}`));
}

const PY_MODELS = { file: 'app/models.py', text: 'class Team:\n    id: int\n    name: str\n' };
const PY_SERVICE = {
  file: 'app/service.py',
  text: [
    'from .models import Team',
    '',
    '',
    'def delete(*, db_session, team_id: int):',
    '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
    '    db_session.delete(team)',
    '    try:',
    '        db_session.commit()',
    '    except Exception:',
    '        pass',
    '',
    '',
    'def remove(*, db_session, team_id: int):',
    '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
    '    db_session.delete(team)',
    '    db_session.commit()',
    '',
  ].join('\n'),
};
const CS_SERVICE = {
  file: 'Api/TeamsService.cs',
  text: [
    'using Microsoft.EntityFrameworkCore;',
    '',
    'namespace Api;',
    '',
    'public class TeamsService',
    '{',
    '    private readonly AppDbContext _context;',
    '',
    '    public TeamsService(AppDbContext context)',
    '    {',
    '        _context = context;',
    '    }',
    '',
    '    public async Task Delete(int id)',
    '    {',
    '        var team = await _context.Teams.FirstOrDefaultAsync(t => t.Id == id);',
    '        _context.Teams.Remove(team);',
    '        try',
    '        {',
    '            await _context.SaveChangesAsync();',
    '        }',
    '        catch',
    '        {',
    '        }',
    '    }',
    '',
    '    public async Task Remove(int id)',
    '    {',
    '        var team = await _context.Teams.FirstOrDefaultAsync(t => t.Id == id);',
    '        _context.Teams.Remove(team);',
    '        await _context.SaveChangesAsync();',
    '    }',
    '}',
    '',
    'public class AppDbContext : DbContext',
    '{',
    '    public DbSet<Team> Teams { get; set; }',
    '}',
    '',
    'public class Team',
    '{',
    '    public int Id { get; set; }',
    '}',
    '',
  ].join('\n'),
};

/**
 * An Express route that deletes a row it reads by the id in the body, optionally after a call that checks the caller.
 * @param {string} name
 * @param {boolean} checked
 * @returns {string}
 */
function deleteRoute(name, checked) {
  return [
    `router.post('/${name}.delete', async (req, res) => {`,
    ...(checked ? ['  requireAuth(req);'] : []),
    `  const { rows } = await pool.query('SELECT * FROM ${name} WHERE id = $1', [req.body.id]);`,
    `  await pool.query('DELETE FROM ${name} WHERE id = $1', [rows[0].id]);`,
    '  res.json({ success: true });',
    '});',
    '',
  ].join('\n');
}

const JS_AUTH = { file: 'server/auth.js', text: "function requireAuth(req) {\n  if (!req.user) throw new Error('unauthorized');\n}\n\nmodule.exports = { requireAuth };\n" };
const JS_DB = { file: 'server/db.js', text: "const { Pool } = require('pg');\n\nconst pool = new Pool();\n\nmodule.exports = { pool };\n" };

/**
 * A route file of the Express app with delete routes, each checked or not.
 * @param {string} file
 * @param {[string, boolean][]} routes
 * @returns {{file: string, text: string}}
 */
function routeFile(file, routes) {
  const head = "const express = require('express');\nconst { pool } = require('./db');\nconst { requireAuth } = require('./auth');\n\nconst router = express.Router();\n\n";
  return { file, text: `${head}${routes.map(([name, checked]) => deleteRoute(name, checked)).join('\n')}\nmodule.exports = router;\n` };
}

module.exports = {
  async 'a swallowed failure of the call that completes a write, handed nothing, is done to the written data, in Python and C#'() {
    const py = await flowsOf([PY_MODELS, PY_SERVICE]);
    assert.deepStrictEqual(localOf(py, 'delete'), ['store.read FILTER>SWALLOW store.write.delete'], 'except: pass around session.commit() swallows the failure of the delete it sends');
    assert.deepStrictEqual(localOf(py, 'remove'), ['store.read FILTER store.write.delete'], 'a commit with nothing around it adds no step');
    const cs = await flowsOf([CS_SERVICE]);
    assert.deepStrictEqual(localOf(cs, 'TeamsService.Delete'), ['store.read SWALLOW store.write.delete'], 'an empty catch around SaveChangesAsync() swallows the failure of the Remove it sends');
    assert.deepStrictEqual(localOf(cs, 'TeamsService.Remove'), ['store.read - store.write.delete']);
  },

  async 'only the first call that sends a staged write completes it, and a cancellation token handed to it is no data'() {
    const py = await flowsOf([PY_MODELS, { file: 'app/service.py', text: [
      'from .models import Team',
      '',
      '',
      'def delete_both(*, db_session, team_id: int, other_id: int):',
      '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
      '    db_session.delete(team)',
      '    db_session.commit()',
      '    other = db_session.query(Team).filter(Team.id == other_id).one_or_none()',
      '    db_session.delete(other)',
      '    try:',
      '        db_session.commit()',
      '    except Exception:',
      '        pass',
      '',
      '',
      'def delete_close(*, db_session, team_id: int):',
      '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
      '    db_session.delete(team)',
      '    db_session.commit()',
      '    try:',
      '        db_session.close()',
      '    except Exception:',
      '        pass',
      '',
    ].join('\n') }]);
    assert.deepStrictEqual(localOf(py, 'delete_both'), ['store.read FILTER store.write.delete', 'store.read FILTER>SWALLOW store.write.delete'], 'each delete is sent by the first commit after it');
    assert.deepStrictEqual(localOf(py, 'delete_close'), ['store.read FILTER store.write.delete'], 'a close after the commit sends nothing the delete staged');
    const cs = await flowsOf([{ ...CS_SERVICE, text: CS_SERVICE.text.replace('public async Task Delete(int id)', 'public async Task Delete(int id, CancellationToken cancellationToken)').replace('await _context.SaveChangesAsync();\n        }', 'await _context.SaveChangesAsync(cancellationToken);\n        }') }]);
    assert.deepStrictEqual(localOf(cs, 'TeamsService.Delete'), ['store.read SWALLOW store.write.delete']);
  },

  async 'an entry that calls a function named for checking the caller shows authorization, and one without it is listed'() {
    const sources = [JS_AUTH, JS_DB, routeFile('server/a.js', [['pins', true], ['stars', true], ['emojis', true]]), routeFile('server/b.js', [['keys', true], ['groups', true], ['shares', false]])];
    const flows = await flowsOf(sources);
    const marks = (path) => flows.functions.find((fn) => fn.entry && fn.entry.path === path).marks;
    assert.ok(marks('/pins.delete').includes('requireAuth'), 'the call in the body is a mark of the entry');
    assert.ok(!marks('/shares.delete').includes('requireAuth'));
    const result = analyzeConsistency({ flows, options: {} });
    const found = [...result.findings, ...result.review].filter((finding) => finding.rule === 'missing-authorization').map((finding) => `${finding.file}:${finding.line} ${finding.usual.share}`);
    assert.deepStrictEqual(found, ['server/b.js:22 5/6']);
  },

  async 'a call in an entry that only names an auth word in its object or does no check shows no authorization'() {
    const lines = [
      '  const hash = authService.hashPassword(req.body.password);',
      "  const token = jwt.sign({ id: req.body.id }, 'secret');",
      '  await OAuthClient.findAll();',
      '  await paymentGateway.authorize(req.body.amount);',
      "  await mailer.authenticate('smtp-key');",
      "  await github.authenticate({ type: 'token', token: 'x' });",
      '  const url = paymentGateway.authorizeUrl();',
      "  if (isAuthEnabled()) { console.log(':~: on'); }",
      '  const onLogin = isLoginPage(req.path);',
    ];
    for (const line of lines) {
      const b = routeFile('server/b.js', [['keys', true], ['groups', true], ['shares', false]]);
      b.text = b.text.replace("router.post('/shares.delete', async (req, res) => {\n", (head) => `${head}${line}\n`);
      const flows = await flowsOf([JS_AUTH, JS_DB, routeFile('server/a.js', [['pins', true], ['stars', true], ['emojis', true]]), b]);
      assert.deepStrictEqual(flows.functions.find((fn) => fn.entry && fn.entry.path === '/shares.delete').marks, [], line);
      const result = analyzeConsistency({ flows, options: {} });
      assert.deepStrictEqual([...result.findings, ...result.review].filter((finding) => finding.rule === 'missing-authorization').map((finding) => `${finding.file} ${finding.usual.share}`), ['server/b.js 5/6'], line);
    }
  },

  async 'a call to a helper of the codebase that checks the caller shows authorization, whatever the helper is named'() {
    const helpers = { file: 'server/helpers.js', text: "const { requireAuth } = require('./auth');\n\nfunction loadOwner(req) {\n  requireAuth(req);\n  return req.user;\n}\n\nfunction authorizeUpload(req) {\n  return req.body.size < 100;\n}\n\nmodule.exports = { loadOwner, authorizeUpload };\n" };
    const withLine = (source, path, line) => ({ ...source, text: source.text.replace(`router.post('${path}', async (req, res) => {\n`, (head) => `${head}${line}\n`) });
    const a = routeFile('server/a.js', [['pins', false], ['stars', false], ['emojis', false]]);
    const b = routeFile('server/b.js', [['keys', false], ['groups', false], ['shares', false]]);
    const guarded = ['/pins.delete', '/stars.delete', '/emojis.delete'].reduce((source, path) => withLine(source, path, '  loadOwner(req);'), { ...a, text: a.text.replace("const { pool } = require('./db');", "const { pool } = require('./db');\nconst { loadOwner, authorizeUpload } = require('./helpers');") });
    const mixed = withLine(withLine(withLine({ ...b, text: b.text.replace("const { pool } = require('./db');", "const { pool } = require('./db');\nconst { loadOwner, authorizeUpload } = require('./helpers');") }, '/keys.delete', '  loadOwner(req);'), '/groups.delete', '  loadOwner(req);'), '/shares.delete', '  authorizeUpload(req);');
    const flows = await flowsOf([JS_AUTH, JS_DB, helpers, guarded, mixed]);
    const marks = (path) => flows.functions.find((fn) => fn.entry && fn.entry.path === path).marks;
    assert.deepStrictEqual(marks('/pins.delete'), ['loadOwner > requireAuth']);
    assert.deepStrictEqual(marks('/shares.delete'), [], 'a helper named for authorizing that checks no caller is no check');
    const result = analyzeConsistency({ flows, options: {} });
    assert.deepStrictEqual([...result.findings, ...result.review].filter((finding) => finding.rule === 'missing-authorization').map((finding) => `${finding.file} ${finding.usual.share}`), ['server/b.js 5/6']);
  },

  'a call checks the caller when its name starts with a word of checking and names what it checks, in itself or in its object'() {
    const call = (path, receiver = null, construct = false) => ({ name: path[path.length - 1], receiver, path, construct });
    const takes = [call(['requireAuth']), call(['check'], 'AuthCheck::default()'), call(['jwt', 'verify']), call(['verifyJwt']), call(['check_permission']), call(['check_permission_for_project']), call(['checkUserPermissions']), call(['_authorizationService', 'AuthorizeAsync']), call(['req', 'isAuthenticated']), call(['authorize']), call(['this', 'authorize']), call(['authenticate'])];
    assert.deepStrictEqual(takes.map(callChecksCaller), takes.map(() => true));
    const leaves = [call(['authService', 'hashPassword']), call(['jwt', 'sign']), call(['loginHistory', 'record']), call(['get_current_user']), call(['OAuthClient', 'findAll']), call(['verifyOAuthIntent']), call(['record_auth_error']), call(['login', 'to_lowercase']), call(['AuthCheck', 'default'], null, true), call(['AuthenticateResponse'], null, true), call(['Guard', 'Against', 'Null']), call(['join'], 'db_session.query(ParticipantRole)'), call(['User', 'FindFirst']), call(['check'], 'roles'), call(['require'])];
    assert.deepStrictEqual(leaves.map(callChecksCaller), leaves.map(() => false));
  },

  'a call named only for authorizing or authenticating checks the caller only when its object says so, and a name that ends in another thing checks nothing'() {
    const call = (path) => ({ name: path[path.length - 1], receiver: null, path, construct: false });
    const leaves = [call(['paymentGateway', 'authorize']), call(['mailer', 'authenticate']), call(['github', 'authenticate']), call(['crud', 'authenticate']), call(['GitHub', 'authenticateAsUser']), call(['ctx', 'github_oauth', 'authorize_url']), call(['paymentGateway', 'authorizeUrl']), call(['isAuthEnabled']), call(['isLoginPage']), call(['ensureLoginFormShown']), call(['oauth', 'authorize'])];
    assert.deepStrictEqual(leaves.map(callChecksCaller), leaves.map(() => false));
    const takes = [call(['auth', 'authorize']), call(['authService', 'authenticate']), call(['_authorizationService', 'AuthorizeAsync'])];
    assert.deepStrictEqual(takes.map(callChecksCaller), takes.map(() => true));
  },

  async 'a call that does work of its own, or is not run after the write, does not complete it, in C#, Python and Rust'() {
    const cs = await flowsOf([{ ...CS_SERVICE, text: CS_SERVICE.text.replace('public async Task Delete(int id)', 'public async Task Delete(int id, ILogger logger)').replace('await _context.SaveChangesAsync();\n        }\n        catch\n        {\n        }', 'await _context.Database.MigrateAsync(logger);\n        }\n        catch\n        {\n        }\n        await _context.SaveChangesAsync();') }]);
    assert.deepStrictEqual(localOf(cs, 'TeamsService.Delete'), ['store.read - store.write.delete'], 'a call handed a logger does work of its own; the save after it completes the delete');
    const py = await flowsOf([PY_MODELS, { file: 'app/service.py', text: [
      'from uuid import UUID',
      'from .models import Team',
      '',
      '',
      'def delete_merge(*, db_session, team_id: int, other: UUID):',
      '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
      '    db_session.delete(team)',
      '    try:',
      '        db_session.merge(other)',
      '    except Exception:',
      '        pass',
      '',
      '',
      'def delete_branch(*, db_session, team_id: int, dry: bool):',
      '    team = db_session.query(Team).filter(Team.id == team_id).one_or_none()',
      '    if dry:',
      '        db_session.delete(team)',
      '        return team',
      '    try:',
      '        db_session.commit()',
      '    except Exception:',
      '        pass',
      '',
    ].join('\n') }]);
    assert.deepStrictEqual(localOf(py, 'delete_merge'), ['store.read FILTER store.write.delete'], 'merge(other) writes data of its own');
    assert.deepStrictEqual(localOf(py, 'delete_branch'), ['store.read FILTER store.write.delete', 'store.read FILTER return'], 'the commit is not run after a delete whose branch returns');
    const rs = await flowsOf([{ file: 'src/teams.rs', text: [
      'use diesel::prelude::*;',
      'use diesel_async::{AsyncPgConnection, RunQueryDsl};',
      '',
      'pub struct Team { pub id: i32, pub name: String }',
      '',
      'pub async fn delete_team(conn: &mut AsyncPgConnection, id: i32) -> QueryResult<()> {',
      '    let team: Team = teams::table.find(id).first(conn).await?;',
      '    diesel::delete(teams::table.find(team.id)).execute(conn).await?;',
      '    let _ = diesel::sql_query("VACUUM").execute(conn).await;',
      '    Ok(())',
      '}',
      '',
    ].join('\n') }]);
    assert.deepStrictEqual(localOf(rs, 'delete_team'), ['store.read PROPAGATE store.write.delete'], 'a SQL text run on the connection is a statement of its own');
  },
};
