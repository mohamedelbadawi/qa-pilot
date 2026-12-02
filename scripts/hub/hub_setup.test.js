'use strict';
// Offline tests for the hub's project registry, setup actions, background tasks and
// bug filing from a run — fake Jira (injected fetch), fake `claude` and fake commands
// (injected spawn). No network, no real Claude, no browser.
// Run: node scripts/hub/hub_setup.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

process.env.QA_PILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-home-'));
for (const n of ['JIRA_EMAIL', 'JIRA_API_TOKEN']) delete process.env[n];
const { createHub } = require('./server.js');
const { checkFolder } = require('./lib/registry.js');
const setup = require('./lib/setup.js');

let passed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.stack || e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(25); } throw new Error('timed out'); }
const SECRET = 'SENTINEL-SECRET-VALUE-778899';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// fake child process: `claude auth status`, `claude -p` (bug drafts), git/npm/node commands
function fakeSpawn(calls) {
  return (bin, args, opts) => {
    calls.push({ bin, args, cwd: opts.cwd });
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {};
    if (args[0] === 'show' && args[1] !== '--kill') { // playwright-cli show: a long-running dashboard server
      setImmediate(() => c.stdout.write('Listening on http://localhost:55123\n'));
      c.kill = () => { c.stdout.end(); setImmediate(() => c.emit('close', 0)); };
      return c;
    }
    setImmediate(() => {
      let code = 0;
      if (args[0] === 'auth' && args[1] === 'status') c.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', email: 'qa@example.com' }));
      else if (args[0] === '-p') {
        const out = (ev) => c.stdout.write(`${JSON.stringify(ev)}\n`);
        out({ type: 'system', subtype: 'init', model: 'fake' });
        out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, structured_output: { bugs: [
          { defectId: '1', title: 'Review length not enforced', summary: 'Over-long reviews are accepted', steps: ['Open product 1', 'Type 1001 chars', 'Submit'], expected: 'Rejected', actual: 'Accepted', severity: 'Major', priority: 'High', attachments: ['executions/execu_2026-12-02_09-00-00/browser-sessions/s/screenshots/s5.png', '/etc/passwd'], testConfig: 'Chrome' },
        ] } });
      } else if (/init\.js$/.test(args[0] || '')) { c.stdout.write('[created] config/project.json\n'); fs.mkdirSync(path.join(opts.cwd, 'config'), { recursive: true }); fs.writeFileSync(path.join(opts.cwd, 'config', 'project.json'), '{"defaultEnvironment":"qc"}'); fs.writeFileSync(path.join(opts.cwd, '.gitignore'), '.env\n'); }
      else if (bin === 'git') { fs.mkdirSync(path.join(opts.cwd, '.git'), { recursive: true }); c.stdout.write('Initialized empty Git repository\n'); }
      else if (/npm/.test(bin) && args[0] === 'install') { code = 1; c.stderr.write('npm ERR! network\n'); }
      c.stdout.end(); setImmediate(() => c.emit('close', code));
    });
    return c;
  };
}

// fake Jira for create-bug.js
const BUG_META = { total: 5, fields: [
  { fieldId: 'summary', name: 'Summary', required: true }, { fieldId: 'description', name: 'Description' }, { fieldId: 'environment', name: 'Environment' },
  { fieldId: 'priority', name: 'Priority', allowedValues: [{ name: 'Highest' }, { name: 'High' }, { name: 'Medium' }, { name: 'Low' }] },
  { fieldId: 'customfield_10050', name: 'Severity', allowedValues: [{ value: 'Critical' }, { value: 'Major' }, { value: 'Minor' }] },
] };
function fakeJira() {
  const calls = [];
  const routes = [
    { match: '/rest/api/3/issue/PROJ-9?', json: { key: 'PROJ-9', fields: { issuetype: { name: 'Story' }, summary: 'Reviews', status: { name: 'Ready' } } } },
    { match: '/rest/api/3/issue/PROJ-71?', json: { key: 'PROJ-71', fields: { issuetype: { name: 'Task' }, summary: 'length', status: { name: 'To Do' } } } },
    { method: 'POST', match: '/search/jql', json: { issues: [] } },
    { match: '/issue/createmeta/PROJ/issuetypes/10003', json: BUG_META },
    { match: '/issue/createmeta/PROJ/issuetypes', json: { issueTypes: [{ id: '10001', name: 'Story' }, { id: '10003', name: 'Bug' }] } },
    { match: '/rest/api/3/field', json: [{ id: 'customfield_10050', name: 'Severity' }, { id: 'priority', name: 'Priority' }] },
    { match: '/rest/api/3/user/search', json: [{ accountId: 'acc-7', emailAddress: 'qa.engineer@example.com' }] },
    { match: '/rest/api/3/issueLinkType', json: { issueLinkTypes: [{ name: 'Relates' }] } },
    { method: 'POST', match: '/attachments', json: [{ id: '9001', filename: 's5.png' }] },
    { method: 'POST', match: '/rest/api/3/issueLink', status: 201, text: '' },
    { method: 'POST', match: '/rest/api/3/issue', json: { key: 'PROJ-88' } },
  ];
  const fn = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || 'GET' }; calls.push(call);
    for (const r of routes) {
      if ((r.method || 'GET') !== call.method || !call.url.includes(r.match)) continue;
      const status = r.status || 200;
      return { ok: status < 300, status, text: async () => (r.text !== undefined ? r.text : JSON.stringify(r.json)) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };
  fn.calls = calls; return fn;
}
function png() {
  const b = Buffer.alloc(2048); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(400, 16); b.writeUInt32BE(300, 20);
  return b;
}

function req(base, method, p, { body, token } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(new URL(p, base), { method, headers: { ...(token ? { 'X-Hub-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* */ } resolve({ status: res.statusCode, json: j, text: d }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}

(async () => {
  await test('folder rules: absolute only; never root, home, system or plugin folders', async () => {
    assert.throws(() => checkFolder('relative/x'), /full folder path/);
    assert.throws(() => checkFolder('/'), /root/);
    assert.throws(() => checkFolder(os.homedir()), /home folder/);
    assert.throws(() => checkFolder('/usr/local/x'), /system folder/);
    assert.throws(() => checkFolder(path.join(setup.PLUGIN_ROOT, 'x'), { pluginRoot: setup.PLUGIN_ROOT }), /plugin itself/);
    const d = tmp('qa-pilot-ok-');
    assert.strictEqual(checkFolder(d), path.resolve(d));
  });

  const calls = [];
  const jira = fakeJira();
  const fakePrepare = (root) => ({ runDir: 'executions/execu_rerun', session: 'run-1-ab', sessionDir: 'executions/execu_rerun/browser-sessions/run-1-ab', drivers: ['browser'], environment: 'qc', portalUrl: null, userHandles: [], loginMode: 'fresh' });
  const hub = createHub({ port: 0, spawn: fakeSpawn(calls), fetch: jira, home: tmp('qa-pilot-fakehome-'), prepareRun: fakePrepare, browser: { async open() {}, async reset() {}, async close() {} } });
  const base = new URL(await hub.listen()).origin;
  const T = hub.token;
  let PID;

  await test('projects: create a new folder project, list it, refuse duplicates silently', async () => {
    const parent = tmp('qa-pilot-parent-');
    const r = await req(base, 'POST', '/api/projects', { token: T, body: { path: path.join(parent, 'shop-qa'), create: true } });
    assert.strictEqual(r.status, 201, r.text);
    PID = r.json.id;
    assert.ok(fs.existsSync(path.join(parent, 'shop-qa')));
    assert.strictEqual(r.json.summary.initialized, false);
    const again = await req(base, 'POST', '/api/projects', { token: T, body: { path: path.join(parent, 'shop-qa') } });
    assert.strictEqual(again.json.id, PID);
    const list = await req(base, 'GET', '/api/projects', { token: T });
    assert.strictEqual(list.json.projects.length, 1);
    assert.strictEqual((await req(base, 'POST', '/api/projects', { token: T, body: { path: '/etc/x', create: true } })).status, 400);
    assert.strictEqual((await req(base, 'GET', '/api/p/nope/overview', { token: T })).status, 404);
  });

  const P = (p) => `/api/p/${PID}${p}`;
  const root = () => hub.registry.get(PID).path;

  await test('init task: git init + init.js run in the project folder and stream to listeners', async () => {
    assert.strictEqual((await req(base, 'POST', P('/tasks/init'), { token: T })).status, 202);
    await until(async () => { const s = await req(base, 'GET', P('/setup'), { token: T }); return s.json.tasks.init && s.json.tasks.init.status === 'done'; });
    const s = (await req(base, 'GET', P('/setup'), { token: T })).json;
    assert.strictEqual(s.status.initialized, true);
    assert.strictEqual(s.status.git, true);
    assert.ok(s.tasks.init.lines.some((l) => /\[created\]/.test(l)));
    assert.ok(calls.some((c) => c.bin === 'git' && c.cwd === root()));
    assert.strictEqual((await req(base, 'POST', P('/tasks/rm-rf'), { token: T })).status, 404, 'only known tasks run');
  });

  await test('a failing task reports failed with the reason', async () => {
    await req(base, 'POST', P('/tasks/browser'), { token: T });
    await until(async () => { const s = await req(base, 'GET', P('/setup'), { token: T }); return s.json.tasks.browser && s.json.tasks.browser.status === 'failed'; });
    const t = (await req(base, 'GET', P('/setup'), { token: T })).json.tasks.browser;
    assert.match(t.error, /exited with code 1/);
    assert.ok(t.lines.some((l) => /npm ERR/.test(l)));
  });

  await test('quick settings merge into config and environment, keeping other keys', async () => {
    const r = await req(base, 'PUT', P('/quick-settings'), { token: T, body: { name: 'Shop', portalUrl: 'https://shop.example.org', defaultEnvironment: 'qc', jira: { site: 'example', project: 'proj', assignee: 'qa.engineer@example.com', bugLinkType: 'Relates' } } });
    assert.strictEqual(r.status, 200, r.text);
    const cfg = JSON.parse(fs.readFileSync(path.join(root(), 'config', 'project.json'), 'utf8'));
    assert.deepStrictEqual(cfg.jira, { site: 'example', project: 'PROJ', assignee: 'qa.engineer@example.com', bugLinkType: 'Relates' });
    assert.strictEqual(cfg.defaultEnvironment, 'qc');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root(), 'environments', 'qc.json'), 'utf8')).portalUrl, 'https://shop.example.org');
    assert.strictEqual((await req(base, 'PUT', P('/quick-settings'), { token: T, body: { portalUrl: 'javascript:alert(1)' } })).status, 400);
    assert.strictEqual((await req(base, 'PUT', P('/quick-settings'), { token: T, body: { defaultEnvironment: '../x' } })).status, 400);
  });

  await test('secrets: written to .env (0600), reported only as set, never returned or emitted', async () => {
    fs.appendFileSync(path.join(root(), '.env'), 'OTHER=keep-me\n');
    const r = await req(base, 'PUT', P('/secrets'), { token: T, body: { name: 'JIRA_API_TOKEN', value: SECRET } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json, { name: 'JIRA_API_TOKEN', set: true, gitignored: true });
    await req(base, 'PUT', P('/secrets'), { token: T, body: { name: 'JIRA_EMAIL', value: 'qa.engineer@example.com' } });
    const env = fs.readFileSync(path.join(root(), '.env'), 'utf8');
    assert.match(env, new RegExp(`^JIRA_API_TOKEN=${SECRET}$`, 'm'));
    assert.match(env, /^OTHER=keep-me$/m);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(root(), '.env')).mode & 0o777, 0o600);
    const s = await req(base, 'GET', P('/setup'), { token: T });
    assert.ok(!s.text.includes(SECRET));
    assert.strictEqual(s.json.secrets.find((x) => x.name === 'JIRA_API_TOKEN').set, true);
    assert.strictEqual((await req(base, 'PUT', P('/secrets'), { token: T, body: { name: 'bad name', value: 'x' } })).status, 400);
    assert.strictEqual((await req(base, 'PUT', P('/secrets'), { token: T, body: { name: 'X', value: 'a\nINJECT=1' } })).status, 400);
    // a value with spaces is quoted and still reads back exactly
    await req(base, 'PUT', P('/secrets'), { token: T, body: { name: 'TEST_PW', value: 'p w#1' } });
    const pc = require(path.join(setup.PLUGIN_ROOT, 'scripts', 'lib', 'project_config.js'));
    assert.strictEqual(pc.parseEnvValue(fs.readFileSync(path.join(root(), '.env'), 'utf8'), 'TEST_PW'), 'p w#1');
  });

  await test('Jira connection test uses the saved settings and secrets', async () => {
    const r = await req(base, 'POST', P('/jira-test'), { token: T });
    assert.strictEqual(r.json.ok, true, r.text);
    assert.strictEqual(r.json.project, 'PROJ');
    assert.ok(!r.text.includes(SECRET));
  });

  await test('permissions merge into .claude/settings.json without dropping existing rules', async () => {
    fs.mkdirSync(path.join(root(), '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root(), '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(make:*)'] }, model: 'x' }));
    const r = await req(base, 'POST', P('/permissions'), { token: T });
    assert.ok(r.json.added > 5);
    const s = JSON.parse(fs.readFileSync(path.join(root(), '.claude', 'settings.json'), 'utf8'));
    assert.ok(s.permissions.allow.includes('Bash(make:*)') && s.permissions.allow.includes('Bash(node:*)'));
    assert.strictEqual(s.model, 'x');
    assert.strictEqual((await req(base, 'POST', P('/permissions'), { token: T })).json.added, 0, 'idempotent');
  });

  await test('Claude status is read from `claude auth status` (plan, not tokens)', async () => {
    const r = await req(base, 'GET', '/api/claude', { token: T });
    assert.deepStrictEqual({ loggedIn: r.json.auth.loggedIn, plan: r.json.auth.plan }, { loggedIn: true, plan: 'pro' });
  });

  const RUN = 'execu_2026-12-02_09-00-00';
  await test('bugs: draft (no tools) → only the defect\'s own evidence kept → dry run → approve → filed', async () => {
    const rd = path.join(root(), 'executions', RUN);
    fs.mkdirSync(path.join(rd, 'browser-sessions', 's', 'screenshots'), { recursive: true });
    fs.writeFileSync(path.join(rd, 'browser-sessions', 's', 'screenshots', 's5.png'), png());
    fs.mkdirSync(path.join(root(), 'test', 'PROJ-9'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'test', 'PROJ-9', 'other.png'), png());
    fs.symlinkSync(path.join(root(), 'test', 'PROJ-9', 'other.png'), path.join(rd, 'browser-sessions', 's', 'screenshots', 'escape.png'));
    fs.writeFileSync(path.join(root(), 'test', 'PROJ-9', 'PROJ-9.md'), '# Spec\nJira: PROJ-9\n\n## Scenarios\n1. **user submits a valid review** [PROJ-70]\n2. **user exceeds the max length** [PROJ-71]\n');
    fs.writeFileSync(path.join(rd, 'run-summary.json'), JSON.stringify({ schemaVersion: 2, title: 'PROJ-9 run', summary: { passed: 1, failed: 1 },
      testCases: [{ name: '2. user exceeds the max length', status: 'failed', spec: 'test/PROJ-9/PROJ-9.md' }, { name: '1. user submits a valid review', status: 'passed', spec: 'test/PROJ-9/PROJ-9.md' }],
      defects: [{ id: 1, title: 'Length not enforced', severity: 'Medium', scenario: '2. user exceeds the max length', evidence: ['browser-sessions/s/screenshots/s5.png', 'browser-sessions/s/screenshots/escape.png', '../../.env'] }] }));
    const v = await req(base, 'GET', P(`/runs/${RUN}`), { token: T });
    assert.strictEqual(v.json.parentGuess, 'PROJ-9', 'parent read from the spec\'s Jira: line');
    assert.strictEqual(v.json.defects[0].testCaseKey, 'PROJ-71', 'the defect knows its scenario\'s Jira test case');
    assert.deepStrictEqual(v.json.scenarios.rows.map((r) => [r.status, r.bugs.length]), [['failed', 1], ['passed', 0]], 'the bug sits under its scenario on the run page');
    assert.deepStrictEqual(v.json.defects[0].evidence, [`executions/${RUN}/browser-sessions/s/screenshots/s5.png`], 'evidence outside the run is dropped');
    assert.strictEqual((await req(base, 'POST', P(`/runs/${RUN}/bugs/draft`), { token: T })).status, 202);
    await until(async () => (await req(base, 'GET', P(`/runs/${RUN}`), { token: T })).json.status === 'drafted');
    const d = (await req(base, 'GET', P(`/runs/${RUN}`), { token: T })).json.drafts[0];
    assert.deepStrictEqual(d.attachments, [`executions/${RUN}/browser-sessions/s/screenshots/s5.png`], 'an attachment Claude invented is removed');
    assert.strictEqual(d.parentStoryId, 'PROJ-9');
    assert.strictEqual(d.testCaseId, 'PROJ-71', 'the draft is linked to its test case by default');
    const draftCall = calls.find((c) => c.args[0] === '-p');
    assert.strictEqual(draftCall.args[draftCall.args.indexOf('--tools') + 1], '', 'drafting has no tools');
    assert.strictEqual((await req(base, 'POST', P(`/runs/${RUN}/bugs/file`), { token: T, body: { approve: true } })).status, 409, 'no plan yet');
    const draftPath = P(`/runs/${RUN}/bugs/${d.n}`);
    const edit = { title: d.title, expected: 'The edited expected result', priority: 'Urgent' };
    await req(base, 'PUT', draftPath, { token: T, body: edit });
    const invalid = await req(base, 'POST', P(`/runs/${RUN}/bugs/validate`), { token: T });
    const priority = invalid.json.bugs[0].out.blocked.find((field) => field.field === 'priority');
    assert.deepStrictEqual(priority.allowedValues, ['Highest', 'High', 'Medium', 'Low']);
    const choices = await req(base, 'GET', P('/jira/choices'), { token: T });
    assert.deepStrictEqual(choices.json.bugPriorities, priority.allowedValues);
    await req(base, 'PUT', draftPath, { token: T, body: { priority: 'High' } });
    assert.strictEqual((await req(base, 'GET', P(`/runs/${RUN}`), { token: T })).json.drafts[0].expected, edit.expected);
    const plan = await req(base, 'POST', P(`/runs/${RUN}/bugs/validate`), { token: T });
    assert.strictEqual(plan.json.ok, true, JSON.stringify(plan.json.bugs));
    assert.deepStrictEqual(plan.json.bugs[0].out.plan.map((x) => x.step), ['create-bug', 'upload-attachment', 'link-story', 'link-test-case']);
    const writes = jira.calls.filter((c) => c.method === 'POST' && !c.url.includes('/search/jql'));
    assert.strictEqual(writes.length, 0, 'the dry run wrote nothing');
    assert.strictEqual((await req(base, 'POST', P(`/runs/${RUN}/bugs/file`), { token: T, body: { planHash: plan.json.hash } })).status, 400, 'no approval');
    assert.strictEqual((await req(base, 'POST', P(`/runs/${RUN}/bugs/file`), { token: T, body: { approve: true, planHash: 'stale' } })).status, 409);
    const f = await req(base, 'POST', P(`/runs/${RUN}/bugs/file`), { token: T, body: { approve: true, planHash: plan.json.hash } });
    assert.strictEqual(f.status, 200, f.text);
    assert.strictEqual(f.json[0].ok, true, JSON.stringify(f.json));
    assert.strictEqual(f.json[0].key, 'PROJ-88');
    const after = (await req(base, 'GET', P(`/runs/${RUN}`), { token: T })).json;
    assert.deepStrictEqual(after.scenarios.rows[0].bugs[0].filed, { key: 'PROJ-88', url: after.scenarios.rows[0].bugs[0].filed.url }, 'the filed bug key shows under its test case');
  });

  await test('a draft interrupted by a hub restart is marked failed, so the Draft button works again', async () => {
    const f = path.join(root(), '.agentex', 'hub', 'runs', RUN, 'bugs.json');
    const before = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...before, status: 'drafting' }));
    const h2 = createHub({ port: 0, spawn: fakeSpawn([]), fetch: jira, home: tmp('qa-pilot-fakehome2-') });
    const b2 = new URL(await h2.listen()).origin;
    const v = (await req(b2, 'GET', `/api/p/${PID}/runs/${RUN}`, { token: h2.token })).json;
    assert.deepStrictEqual([v.status, v.running], ['failed', false]);
    assert.match(v.error, /interrupted/);
    await h2.close();
    fs.writeFileSync(f, JSON.stringify(before));
  });

  await test('a usage-limit stop reads as plain language with the reset time', async () => {
    const { friendly } = require('./lib/friendly.js');
    assert.strictEqual(friendly("You've hit your session limit · resets 5:10am (Africa/Cairo)").message, 'Your Claude usage limit was reached — it resets 5:10am (Africa/Cairo). Run the step again after that.');
  });

  await test('editing a draft invalidates the approved plan', async () => {
    await req(base, 'PUT', P(`/runs/${RUN}/bugs/1`), { token: T, body: { title: 'Edited title' } });
    const v = (await req(base, 'GET', P(`/runs/${RUN}`), { token: T })).json;
    assert.strictEqual(v.plan, null);
    assert.strictEqual(v.drafts[0].title, 'Edited title');
  });

  await test('re-run failed: only the failed specs, via a background run', async () => {
    const r = await req(base, 'POST', P(`/runs/${RUN}/rerun-failed`), { token: T, body: {} });
    assert.strictEqual(r.status, 202, r.text);
    const call = await until(() => calls.find((c) => c.args[0] === '-p' && /QA Pilot, autonomously/.test(c.args[1])));
    assert.match(call.args[1], /spec test\/PROJ-9\/PROJ-9\.md/, 'only the failed spec, one test case per session');
  });

  await test('desktop launcher is written to the (fake) home and is executable', async () => {
    const r = await req(base, 'POST', '/api/launcher', { token: T });
    assert.strictEqual(r.status, 201, r.text);
    assert.ok(fs.existsSync(r.json.file));
    const body = fs.readFileSync(r.json.file, 'utf8');
    assert.match(body, /scripts[\\/]hub[\\/]server\.js/);
    if (process.platform !== 'win32') assert.ok(fs.statSync(r.json.file).mode & 0o100);
  });

  await test('Playwright: the project gets a .playwright marker before a dashboard or run, so sessions are listed', async () => {
    setup.ensurePlaywrightWorkspace(root());
    assert.ok(fs.statSync(path.join(root(), '.playwright')).isDirectory());
    const { ensurePlaywrightWorkspace } = setup;
    assert.strictEqual(ensurePlaywrightWorkspace(path.join(os.tmpdir(), 'definitely-not-here-' + Date.now(), 'x')), true, 'creates the folder tree');
  });

  await test('version info: reports running and newest installed versions', async () => {
    const v = (await req(base, 'GET', '/api/version', { token: T })).json;
    const own = JSON.parse(fs.readFileSync(path.join(setup.PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    assert.deepStrictEqual([v.running, v.outdated], [own, false], 'a dev checkout is never "outdated"');
  });

  await test('Playwright dashboard: refused without the driver, then started once and reused, then stopped', async () => {
    const no = await req(base, 'POST', P('/pw-dashboard'), { token: T });
    assert.strictEqual(no.status, 409);
    assert.match(no.json.error, /test browser is not installed/);
    assert.strictEqual(no.json.fix.href, '#/setup');
    fs.mkdirSync(path.join(root(), 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'node_modules', '.bin', 'playwright-cli'), '#!/bin/sh\n', { mode: 0o755 });
    const a = await req(base, 'POST', P('/pw-dashboard'), { token: T });
    assert.strictEqual(a.status, 200, a.text);
    assert.strictEqual(a.json.url, 'http://localhost:55123');
    const shows = () => calls.filter((c) => c.args[0] === 'show').length;
    assert.strictEqual(shows(), 1);
    const b = await req(base, 'POST', P('/pw-dashboard'), { token: T });
    assert.strictEqual(b.json.reused, true);
    assert.strictEqual(shows(), 1, 'a running dashboard is reused, not started twice');
    assert.strictEqual((await req(base, 'GET', P('/pw-dashboard'), { token: T })).json.url, 'http://localhost:55123');
    assert.strictEqual((await req(base, 'POST', P('/pw-dashboard/stop'), { token: T })).json.stopped, true);
    await until(async () => (await req(base, 'GET', P('/pw-dashboard'), { token: T })).json.url === null);
    assert.ok(await until(() => calls.some((c) => c.args[0] === 'show' && c.args[1] === '--kill')), 'stop also kills the background dashboard');
  });

  await test('removing a project forgets it but keeps its files', async () => {
    const folder = root();
    const r = await req(base, 'POST', `/api/projects/${PID}/remove`, { token: T });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await req(base, 'GET', '/api/projects', { token: T })).json.projects.length, 0);
    assert.ok(fs.existsSync(path.join(folder, 'config', 'project.json')), 'the project files are untouched');
  });

  await test('new project: missing parent folders are created', async () => {
    const deep = path.join(tmp('qa-pilot-deep-'), 'QA-Projects', 'team', 'my-app');
    const r = await req(base, 'POST', '/api/projects', { token: T, body: { path: deep, create: true } });
    assert.strictEqual(r.status, 201, r.text);
    assert.ok(fs.statSync(deep).isDirectory());
    await req(base, 'POST', `/api/projects/${r.json.id}/remove`, { token: T });
  });

  await test('started from an empty non-project folder: the Projects page offers it, once', async () => {
    const launch = tmp('qa-pilot-launch-');
    const h2 = createHub({ projectRoot: launch, port: 0, spawn: fakeSpawn([]), fetch: jira });
    const b2 = new URL(await h2.listen()).origin;
    assert.strictEqual(h2.startProject, null, 'an empty folder is not opened as a project by itself');
    const p1 = (await req(b2, 'GET', '/api/projects', { token: h2.token })).json;
    assert.deepStrictEqual(p1.launchDir, { path: path.resolve(launch), empty: true });
    const add = await req(b2, 'POST', '/api/projects', { token: h2.token, body: { path: p1.launchDir.path, create: true } });
    assert.strictEqual(add.status, 201, add.text);
    assert.strictEqual((await req(b2, 'GET', '/api/projects', { token: h2.token })).json.launchDir, null, 'no offer once it is a project');
    await req(b2, 'POST', `/api/projects/${add.json.id}/remove`, { token: h2.token });
    await h2.close();
    const fakeHome = tmp('qa-pilot-home2-');
    const h3 = createHub({ projectRoot: fakeHome, home: fakeHome, port: 0, spawn: fakeSpawn([]), fetch: jira });
    const b3 = new URL(await h3.listen()).origin;
    assert.strictEqual((await req(b3, 'GET', '/api/projects', { token: h3.token })).json.launchDir, null, 'the home folder is never offered');
    await h3.close();
  });

  await hub.close();
  console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
  process.exitCode = failures.length ? 1 : 0;
})();
