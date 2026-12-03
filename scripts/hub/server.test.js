'use strict';
// Offline tests for the QA Pilot Hub: HTTP security, the story pipeline end to end
// with a FAKE `claude` (injected spawn) and a FAKE Jira (injected fetch), and the
// background-run plumbing. No network, no real Claude, no browser.
// Run: node scripts/hub/server.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHub } = require('./server.js');
const { buildArgs, childEnv, describeEvent } = require('./lib/claude_runner.js');

let passed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.stack || e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(25); }
  throw new Error('timed out waiting');
}

const SENTINEL = 'SENTINEL-HUB-JIRA-TOKEN-5566';
for (const n of ['JIRA_EMAIL', 'JIRA_API_TOKEN']) delete process.env[n];
process.env.QA_PILOT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-home-'));

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-hub-'));
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', 'project.json'), JSON.stringify({ name: 'Shop', defaultEnvironment: 'qc', jira: { site: 'example', project: 'PROJ', assignee: 'qa.engineer@example.com' } }));
  fs.writeFileSync(path.join(dir, '.env'), `JIRA_EMAIL=qa.engineer@example.com\nJIRA_API_TOKEN=${SENTINEL}\n`);
  fs.mkdirSync(path.join(dir, 'environments'));
  fs.writeFileSync(path.join(dir, 'environments', 'qc.json'), '{"portalUrl":"https://shop.example.com"}');
  return dir;
}

// ── fake Jira ─────────────────────────────────────────────────────────────
const STORY = {
  key: 'PROJ-9',
  fields: { issuetype: { name: 'Story' }, summary: 'Customer leaves a review', status: { name: 'Ready' },
    parent: { key: 'PROJ-1', fields: { summary: 'Reviews', issuetype: { name: 'Epic' } } }, issuelinks: [], subtasks: [] },
  renderedFields: { description: '<p>Leave a review with name, email, text.</p>' },
};
const EPIC = { key: 'PROJ-1', fields: { issuetype: { name: 'Epic' }, summary: 'Reviews', status: { name: 'Open' } }, renderedFields: { description: '<p>Moderated.</p>' } };
function fakeJira() {
  const calls = [];
  let created = 70;
  const routes = [
    { match: '/rest/api/3/issue/PROJ-9?', json: STORY },
    { match: '/rest/api/3/issue/PROJ-1?', json: EPIC },
    { match: '/rest/api/3/issue/PROJ-72?', json: () => ({ key: 'PROJ-72', fields: { issuelinks: [{ type: { name: 'Relates', inward: 'inward test label', outward: 'outward test label' }, [fn.linkAlreadyExists ? 'inwardIssue' : 'outwardIssue']: { key: 'PROJ-9' } }] } }) },
    { method: 'POST', match: '/search/jql', json: (c) => (String(c.body).includes('summary ~') || String(c.body).includes('text ~') ? { issues: [{ key: 'PROJ-9', fields: { summary: 'Customer leaves a review', status: { name: 'Ready' } } }] } : { issues: [] }) },
    { match: '/issue/createmeta/PROJ/issuetypes/10004', json: { total: 3, fields: [{ fieldId: 'summary', required: true }, { fieldId: 'description' }, { fieldId: 'assignee' }] } },
    { match: '/issue/createmeta/PROJ/issuetypes', json: { issueTypes: [{ id: '10001', name: 'Story' }, { id: '10004', name: 'Task' }] } },
    { match: '/rest/api/3/user/assignable/search', json: [{ accountId: 'acc-9', displayName: 'QA Engineer', emailAddress: 'qa.engineer@example.com' }] },
    { match: '/rest/api/3/user/search', json: [{ accountId: 'acc-9', emailAddress: 'qa.engineer@example.com' }] },
    { match: '/rest/api/3/issueLinkType', json: { issueLinkTypes: [{ id: '1', name: 'Relates' }] } },
    { method: 'POST', match: '/rest/api/3/issueLink', status: 201, text: '' },
    { method: 'POST', match: '/rest/api/3/issue', json: () => ({ key: `PROJ-${++created}` }) },
  ];
  const fn = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || 'GET', body: opts.body };
    calls.push(call);
    for (const r of routes) {
      if ((r.method || 'GET') !== call.method || !call.url.includes(r.match)) continue;
      if (call.method === 'POST' && call.url.endsWith('/issue') && fn.createRejection) {
        return { ok: false, status: fn.createRejection, text: async () => '{"errorMessages":["Correct Jira field before submitting"]}' };
      }
      const failLink = call.method === 'POST' && call.url.endsWith('/issueLink') && fn.failSecondLink && call.body.includes('PROJ-72');
      if (failLink) return { ok: false, status: 503, text: async () => '{"errorMessages":["Link temporarily unavailable"]}' };
      const status = r.status || 200;
      const json = typeof r.json === 'function' ? r.json(call) : r.json;
      return { ok: status < 300, status, text: async () => (r.text !== undefined ? r.text : JSON.stringify(json || {})) };
    }
    return { ok: false, status: 404, text: async () => '{"errorMessages":["not routed"]}' };
  };
  fn.calls = calls;
  return fn;
}

// ── fake claude: answers by the stage it recognises in the prompt ─────────
const GAPS_OUT = { summary: 'Ready apart from limits.', acceptanceCriteria: ['A review shows a thank-you'], gaps: [
  { id: 'G1', category: 'negative-path', missing: 'No max length', risk: 'High', question: 'Max review length?', options: ['500', '1000'] },
  { id: 'G2', category: 'states', missing: 'No moderation state', risk: 'Medium', question: 'Shown before moderation?', options: [] },
] };
const CASES_OUT = { uncovered: ['G2: unanswered'], cases: [
  { title: 'Shopper || Reviews || user submits a valid review', kind: 'happy', priority: 'High', covers: ['AC1'], steps: [
    { type: 'action', text: 'Open a product', expected: '' }, { type: 'validate', text: 'Submit a review', expected: 'Thank-you shown' }] },
  { title: 'Shopper || Reviews || user exceeds the max length', kind: 'gap', priority: 'Medium', covers: ['G1'], steps: [
    { type: 'validate', text: 'Type 1001 characters and submit', expected: 'Rejected with a length message' }] },
] };
const UAT_OUT = { journeys: [{ title: 'Shopper accepts a submitted review', persona: 'Shopper', outcome: 'The review is accepted', covers: ['AC1'], coveredBy: [], steps: [
  { type: 'action', text: 'Submit a review', expected: '' }, { type: 'validate', text: 'Check confirmation', expected: 'Thank-you shown' },
] }] };
function fakeSpawn(projectDir, seen) {
  return (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; child.stdout.end(); setImmediate(() => child.emit('close', 143)); };
    const prompt = args[args.indexOf('-p') + 1];
    setImmediate(() => {
      const out = (ev) => child.stdout.write(`${JSON.stringify(ev)}\n`);
      out({ type: 'system', subtype: 'init', model: 'fake' });
      if (/HANG/.test(prompt) || /Reply with the single word OK/.test(prompt) && seen.hang) return; // never finishes
      let result = { type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0.012, usage: { input_tokens: 50, output_tokens: 10 } };
      if (/reviewing ONE Jira user story/.test(prompt)) result.structured_output = GAPS_OUT;
      else if (/designing test cases/.test(prompt)) result.structured_output = CASES_OUT;
      else if (/Independently review this story/.test(prompt)) result.structured_output = UAT_OUT;
      else if (/Run the QA Pilot test suite/.test(prompt)) {
        const runDir = path.join(projectDir, 'executions', 'execu_2026-12-01_10-00-00');
        fs.mkdirSync(runDir, { recursive: true });
        // Report scenario 1 the way the prompt asks (a real run calls progress.js).
        const pf = /--file (\S+)/.exec(prompt);
        if (pf) {
          const prog = require('./progress.js');
          prog.run(['--file', pf[1], '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '1', '--status', 'running'], { cwd: projectDir });
          prog.run(['--file', pf[1], '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '1', '--status', 'passed', '--note', 'thank-you shown'], { cwd: projectDir });
        }
        fs.writeFileSync(path.join(runDir, 'run-summary.json'), JSON.stringify({ schemaVersion: 2, title: 'PROJ-9 run', run: { startedAt: '2026-12-01T10:00:00Z', durationMs: 60000 }, summary: { total: 2, passed: 1, failed: 1, blocked: 0 },
          testCases: [{ name: '1. user submits a valid review', spec: 'test/PROJ-9/PROJ-9.md', status: 'passed' }, { name: '2. user exceeds the max length', spec: 'test/PROJ-9/PROJ-9.md', status: 'failed' }],
          defects: [{ id: 1, title: 'Length not enforced', severity: 'Medium', scenario: '2. user exceeds the max length' }] }));
        fs.writeFileSync(path.join(runDir, 'extent-report.html'), '<html>report</html>');
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npx playwright-cli -s=x open' } }] } });
        result.result = 'All done.\nRUN_DIR=executions/execu_2026-12-01_10-00-00';
      } else if (/single word OK/.test(prompt)) result.result = 'OK';
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } });
      out(result);
      child.stdout.end();
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
}

function req(base, method, p, { body, token, host } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(p, base);
    const r = http.request(u, { method, headers: { ...(token ? { 'X-Hub-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(host ? { Host: host } : {}) } }, (res) => {
      let data = ''; res.on('data', (d) => { data += d; }); res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch { /* text */ } resolve({ status: res.statusCode, json, text: data, headers: res.headers }); });
    });
    r.on('error', reject);
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

(async () => {
  await test('claude_runner: args, child env scrubbing and event descriptions', async () => {
    const a = buildArgs({ prompt: 'hi', model: 'sonnet', maxBudgetUsd: 2, jsonSchema: { type: 'object' }, tools: '' });
    assert.deepStrictEqual(a.slice(0, 5), ['-p', 'hi', '--output-format', 'stream-json', '--verbose']);
    assert.ok(a.includes('--json-schema') && a.includes('--max-budget-usd') && a[a.indexOf('--tools') + 1] === '');
    const env = childEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u', CLAUDE_CODE_DESKTOP_APP_VERSION: '1' });
    assert.deepStrictEqual(env, { PATH: '/bin' }, 'a hosted session\'s identity and credentials are dropped');
    assert.strictEqual(childEnv({ ANTHROPIC_API_KEY: 'k' }).ANTHROPIC_API_KEY, 'k', 'a user\'s own key in a plain terminal is kept');
    assert.match(describeEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })[0], /🔧 Bash: ls/);
  });

  const dir = project();
  const seen = [];
  const jira = fakeJira();
  const hub = createHub({ projectRoot: dir, port: 0, spawn: fakeSpawn(dir, seen), fetch: jira });
  const link = await hub.listen();
  const base = new URL(link).origin;
  const T = hub.token;
  const PID = hub.startProject;
  const P = (p) => `/api/p/${PID}${p}`;

  await test('security: the page needs no token, every API and file call does; foreign Host is refused', async () => {
    const page = await req(base, 'GET', '/');
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes(T), 'the page carries this launch\'s token');
    assert.strictEqual((await req(base, 'GET', P('/overview'))).status, 403);
    assert.strictEqual((await req(base, 'GET', P('/overview'), { token: 'wrong' })).status, 403);
    assert.strictEqual((await req(base, 'GET', P('/overview'), { token: T, host: 'evil.example:80' })).status, 403);
    const overview = await req(base, 'GET', P('/overview'), { token: T });
    assert.strictEqual(overview.status, 200);
    assert.deepStrictEqual(overview.json.exploration, { skill: 'exploratory-testing', actionLimit: 12, discovery: true });
    assert.strictEqual((await req(base, 'GET', `${P('/overview')}?t=${T}`)).status, 403);
    assert.strictEqual((await req(base, 'POST', `${P('/stories')}?t=${T}`, { body: { key: 'PROJ-9' } })).status, 403);
  });

  await test('setup reports presence of Jira credentials, never their values', async () => {
    const r = await req(base, 'GET', P('/setup'), { token: T });
    assert.strictEqual(r.json.status.jira.token, true);
    assert.strictEqual(r.json.status.jira.configured, true);
    assert.ok(r.json.secrets.find((x) => x.name === 'JIRA_API_TOKEN').set);
    assert.ok(!r.text.includes(SENTINEL));
  });

  await test('files: only executions/ and test/; .env and traversal refused', async () => {
    fs.mkdirSync(path.join(dir, 'test', 's1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 's1', 'a.md'), '# Spec\n\n## Scenarios\n1. **First path**\n2. **Second path**\n');
    assert.strictEqual((await req(base, 'GET', `/files?pid=${PID}&p=test/s1/a.md&t=${T}`)).status, 200);
    assert.strictEqual((await req(base, 'GET', `/files?pid=${PID}&p=.env&t=${T}`)).status, 403);
    assert.strictEqual((await req(base, 'GET', `/files?pid=${PID}&p=test/../.env&t=${T}`)).status, 403);
    assert.strictEqual((await req(base, 'GET', `/files?pid=${PID}&p=config/project.json&t=${T}`)).status, 403);
    fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'test', 's1', 'escape.md'));
    assert.strictEqual((await req(base, 'GET', `/files?pid=${PID}&p=test/s1/escape.md&t=${T}`)).status, 403);
    fs.writeFileSync(path.join(dir, 'test', 's1', 'report.html'), '<html><script>1</script></html>');
    const report = await req(base, 'GET', `/files?pid=${PID}&p=test/s1/report.html&t=${T}`);
    assert.strictEqual(report.status, 200);
    assert.strictEqual(report.headers['content-security-policy'], 'sandbox allow-scripts');
  });

  await test('saved suites select scenario IDs and scoped test data accepts secret references', async () => {
    const first = 'test/s1/a.md#1';
    const save = await req(base, 'PUT', P('/suites/smoke'), { token: T, body: { cases: [first] } });
    assert.strictEqual(save.status, 200, save.text);
    const overview = (await req(base, 'GET', P('/overview'), { token: T })).json;
    assert.deepStrictEqual(overview.savedSuites.smoke, [first]);
    assert.strictEqual((await req(base, 'PUT', P('/suites/smoke'), { token: T, body: { cases: ['test/s1/a.md#99'] } })).status, 400);
    const collection = 'Checkout critical paths';
    const route = `/suites/${encodeURIComponent(collection)}`;
    assert.strictEqual((await req(base, 'PUT', P(route), { token: T, body: { cases: [first] } })).status, 200);
    assert.deepStrictEqual((await req(base, 'GET', P('/overview'), { token: T })).json.savedSuites[collection], [first]);
    assert.strictEqual((await req(base, 'PATCH', P(route), { token: T, body: { name: 'Checkout release' } })).status, 200);
    const renamed = (await req(base, 'GET', P('/overview'), { token: T })).json.savedSuites;
    assert.deepStrictEqual(renamed['Checkout release'], [first]);
    assert.ok(!Object.hasOwn(renamed, collection));
    assert.strictEqual((await req(base, 'DELETE', P('/suites/Checkout%20release'), { token: T })).status, 200);
    assert.ok(!Object.hasOwn((await req(base, 'GET', P('/overview'), { token: T })).json.savedSuites, 'Checkout release'));
    const data = await req(base, 'PUT', P('/test-data'), { token: T, body: { scope: 'project', fixture: { name: 'buyer', values: { password: { envSecret: 'BUYER_PASSWORD' } } } } });
    assert.strictEqual(data.status, 200, data.text);
    assert.strictEqual((await req(base, 'GET', P('/test-data'), { token: T })).json.project[0].name, 'buyer');
    assert.strictEqual((await req(base, 'PUT', P('/test-data'), { token: T, body: { scope: 'project', fixture: { name: 'unsafe', values: { password: SENTINEL } } } })).status, 400);
  });

  await test('Jira search returns stories and marks tracked ones', async () => {
    const r = await req(base, 'GET', P('/jira/search?q=review'), { token: T });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.issues[0].key, 'PROJ-9');
    assert.strictEqual(r.json.issues[0].tracked, false);
  });

  await test('Jira create choices come from this project before validation', async () => {
    const r = await req(base, 'GET', P('/jira/choices'), { token: T });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json.issueTypes.map((x) => x.name), ['Story', 'Task']);
    assert.deepStrictEqual(r.json.linkTypes.map((x) => x.name), ['Relates']);
    assert.deepStrictEqual(r.json.assignees.map((x) => x.accountId), ['acc-9']);
    assert.strictEqual(r.json.configuredAssignee, 'qa.engineer@example.com');
    assert.ok(jira.calls.some((c) => c.url.includes('user/assignable/search?projectKeyOrId=PROJ')));
    assert.ok(!r.text.includes(SENTINEL));
  });

  await test('bad keys and untracked stories are rejected', async () => {
    assert.strictEqual((await req(base, 'POST', P('/stories'), { token: T, body: { key: '../etc' } })).status, 400);
    assert.strictEqual((await req(base, 'GET', P('/stories/PROJ-404'), { token: T })).status, 404);
  });

  const K = P('/stories/PROJ-9');
  const story = async () => (await req(base, 'GET', K, { token: T })).json;

  await test('pipeline: add → context (Jira read) → gaps (Claude, no tools, JSON schema)', async () => {
    assert.strictEqual((await req(base, 'POST', P('/stories'), { token: T, body: { key: 'proj-9' } })).status, 201);
    await until(async () => (await story()).stages.context.status === 'done');
    const s1 = await story();
    assert.strictEqual(s1.title, 'Customer leaves a review');
    assert.strictEqual(s1.epic.id, 'PROJ-1');
    assert.strictEqual((await req(base, 'POST', `${K}/gaps`, { token: T })).status, 202);
    await until(async () => (await story()).stages.gaps.status === 'done');
    const s2 = await story();
    assert.strictEqual(s2.gaps.gaps.length, 2);
    assert.strictEqual(s2.stages.answers.status, 'waiting');
    assert.equal(s2.stages.gaps.usage.input, 50);
    const call = seen.find((c) => c.args.includes('--json-schema'));
    assert.strictEqual(call.args[call.args.indexOf('--tools') + 1], '', 'pure-reasoning stage has no tools');
    assert.ok(!JSON.stringify(call.args).includes(SENTINEL), 'no credential in the prompt');
    assert.ok(s2.logs.gaps.some((l) => /working on it/.test(l)), 'Claude progress is logged');
  });

  await test('answers: a skipped question stays open; then cases are drafted', async () => {
    const r = await req(base, 'POST', `${K}/answers`, { token: T, body: { answers: [{ id: 'G1', answer: '1000' }, { id: 'G2', skipped: true }] } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json.map((a) => a.skipped), [false, true]);
    await req(base, 'POST', `${K}/cases`, { token: T });
    await until(async () => (await story()).stages.cases.status === 'done');
    const s = await story();
    assert.strictEqual(s.cases.cases.length, 2);
    assert.deepStrictEqual(s.cases.cases[0].steps[0], { type: 'action', text: 'Open a product' }, 'action steps lose the empty expected');
    const prompt = seen.find((c) => /designing test cases/.test(c.args[1])).args[1];
    assert.match(prompt, /"answer": "1000"/);
  });

  await test('UAT reviews journeys independently and can add a missing case before Jira creation', async () => {
    assert.strictEqual((await req(base, 'POST', `${K}/uat`, { token: T })).status, 202);
    await until(async () => (await story()).uat?.status === 'done');
    const s = await story();
    assert.strictEqual(s.uat.journeys.length, 1);
    assert.strictEqual(s.cases.cases.length, 2, 'review does not change the draft by itself');
    const before = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1], artifactType: 'Task', linkType: 'Relates' } });
    assert.strictEqual(before.json.ok, true);
    const added = await req(base, 'POST', `${K}/uat/add`, { token: T, body: { id: 1 } });
    assert.strictEqual(added.status, 200);
    const updated = await story();
    assert.strictEqual(updated.cases.cases.length, 3);
    assert.strictEqual(updated.uat.journeys[0].addedCaseId, added.json.id);
    assert.deepStrictEqual(updated.uat.journeys[0].coveredBy, [added.json.id]);
    assert.strictEqual(updated.stages.cases.count, 3);
    assert.strictEqual(updated.plan, null, 'a plan for the old case list is removed');
    assert.strictEqual(updated.selection, null, 'the old pick is removed');
    assert.strictEqual((await req(base, 'GET', P('/overview'), { token: T })).json.stories[0].cases, 3);
  });

  await test('dry run accepts Unassigned and verifies a selected project assignee', async () => {
    const unassigned = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1], artifactType: 'Task', linkType: 'Relates', unassigned: true } });
    assert.strictEqual(unassigned.json.ok, true, JSON.stringify(unassigned.json.out));
    assert.strictEqual(unassigned.json.out.validation.assignee, 'Unassigned');
    assert.ok(!('assignee' in unassigned.json.out.plan[0].request.body.fields));
    const assigned = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1], artifactType: 'Task', linkType: 'Relates', assigneeAccountId: 'acc-9' } });
    assert.strictEqual(assigned.json.ok, true, JSON.stringify(assigned.json.out));
    assert.deepStrictEqual(assigned.json.out.plan[0].request.body.fields.assignee, { accountId: 'acc-9' });
    assert.strictEqual((await story()).selection.assigneeAccountId, 'acc-9');
  });

  await test('create is refused before a validated plan, without approval, or with a stale plan hash', async () => {
    assert.strictEqual((await req(base, 'POST', `${K}/create`, { token: T, body: { approve: true } })).status, 409);
    const v = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1, 2], artifactType: 'Task', linkType: 'Relates' } });
    assert.strictEqual(v.status, 200, v.text);
    assert.strictEqual(v.json.ok, true, JSON.stringify(v.json.out));
    assert.deepStrictEqual(v.json.out.plan.map((w) => w.caseIndex), [0, 0, 1, 1]);
    assert.ok(!jira.calls.some((c) => c.method === 'POST' && /\/rest\/api\/3\/issue$/.test(c.url)), 'the dry run wrote nothing');
    assert.strictEqual((await req(base, 'POST', `${K}/create`, { token: T, body: { planHash: v.json.hash } })).status, 400, 'no approve flag');
    assert.strictEqual((await req(base, 'POST', `${K}/create`, { token: T, body: { approve: true, planHash: 'stale' } })).status, 409);
    assert.strictEqual((await story()).stages.create.status, 'waiting');
  });

  await test('a blocked dry run (no issue type) returns the live options and stays waiting', async () => {
    const v = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1] } });
    assert.strictEqual(v.json.ok, false);
    const b = v.json.out.blocked.find((x) => x.reason === 'missing-artifact-type');
    assert.ok(b && b.options.length, JSON.stringify(v.json.out));
    assert.strictEqual((await story()).stages.select.status, 'waiting');
  });

  await test('approve → link failure → retry the existing case → spec with Jira keys and answers', async () => {
    const v = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [1, 2], artifactType: 'Task', linkType: 'Relates' } });
    jira.failSecondLink = true;
    const approval = { token: T, body: { approve: true, planHash: v.json.hash } };
    const c = await req(base, 'POST', `${K}/create`, approval);
    assert.strictEqual(c.status, 200, c.text);
    assert.strictEqual(c.json.ok, false, JSON.stringify(c.json));
    assert.deepStrictEqual(c.json.ledger.map((w) => w.status), ['done', 'done', 'done', 'failed']);
    assert.strictEqual((await req(base, 'POST', `${K}/create`, approval)).status, 409);
    const retry = (caseIndex, issueId = 'PROJ-72') => req(base, 'POST', `${K}/retry-case-link`, { token: T, body: { caseIndex, issueId } });
    assert.strictEqual((await retry(2)).status, 409);
    assert.strictEqual((await retry(1, 'PROJ-71')).status, 409);
    const before = jira.calls.length;
    const failed = await retry(1);
    assert.strictEqual(failed.json.ok, false, failed.text);
    assert.strictEqual((await story()).created.ledger.at(-1).status, 'failed');
    jira.failSecondLink = false;
    jira.linkAlreadyExists = true;
    const repaired = await retry(1);
    assert.strictEqual(repaired.json.ok, true, repaired.text);
    assert.strictEqual((await story()).created.ledger.at(-1).status, 'done');
    assert.strictEqual(repaired.json.ledger.at(-1).id, 'PROJ-72');
    assert.strictEqual((await retry(1)).json.ok, true);
    assert.deepStrictEqual(jira.calls.slice(before).filter((call) => call.method === 'POST').map((call) => JSON.parse(call.body)), [{
      type: { name: 'Relates' }, outwardIssue: { key: 'PROJ-72' }, inwardIssue: { key: 'PROJ-9' },
    }]);
    assert.deepStrictEqual(c.json.ledger.map((w) => w.caseIndex), [0, 0, 1, 1]);
    assert.strictEqual((await story()).stages.create.created, 2);
    const sp = await req(base, 'POST', `${K}/spec`, { token: T, body: { target: 'https://shop.example.com/p/1' } });
    assert.equal((await req(base, 'GET', K, { token: T })).json.stages.spec.fileExists, true);
    const conflict = await req(base, 'POST', `${K}/spec`, { token: T, body: {} });
    assert.equal(conflict.status, 409);
    assert.equal((await req(base, 'GET', K, { token: T })).json.stages.spec.fileExists, true);
    const replacement = await req(base, 'POST', `${K}/spec`, { token: T, body: { force: true, target: 'https://shop.example.com/p/1' } });
    assert.equal(replacement.status, 200);

    assert.strictEqual(sp.status, 200, sp.text);
    const md = fs.readFileSync(path.join(dir, 'test', 'PROJ-9', 'PROJ-9.md'), 'utf8');
    assert.match(md, /\[PROJ-71\]/);
    assert.match(md, /\*\*Q:\*\* Max review length\? \*\*A:\*\* 1000/);
    assert.match(md, /## Open questions\n- G2: Shown before moderation\?/);
    assert.match(md, /^Target: https:\/\/shop\.example\.com\/p\/1$/m);
  });

  await test('run: background Claude with the test-execution prompt, tool allowlist; result linked', async () => {
    assert.strictEqual((await req(base, 'POST', `${K}/run`, { token: T, body: { mode: 'parallel' } })).status, 202);
    await until(async () => (await story()).stages.run.status === 'done');
    const s = await story();
    assert.strictEqual(s.stages.run.runDir, 'executions/execu_2026-12-01_10-00-00');
    assert.strictEqual(s.stages.run.summary.failed, 1);
    const call = seen.find((x) => /Run the QA Pilot test suite/.test(x.args[1]));
    assert.match(call.args[1], /test\/PROJ-9/);
    assert.match(call.args[1], /LIVE PROGRESS/);
    assert.match(call.args[1], /progress\.js" --file \.agentex\/hub\/stories\/PROJ-9\/progress\.json/);
    const lv = s.live;
    assert.deepStrictEqual(lv.rows.map((r) => [r.name, r.status, r.jira]), [['user submits a valid review', 'passed', 'PROJ-71'], ['user exceeds the max length', 'failed', 'PROJ-72']]);
    assert.strictEqual(lv.rows[0].note, 'thank-you shown', 'the note the run reported is shown');
    assert.deepStrictEqual(lv.rows[1].bugs.map((b) => b.title), ['Length not enforced'], 'the bug is under the scenario that found it');
    assert.strictEqual(lv.counts.done, 2);
    assert.ok(call.args.includes('--allowedTools') && call.args.includes('--disallowedTools'));
    assert.ok(call.args.includes('Read(./.env)'), '.env reads are denied');
    const ov = (await req(base, 'GET', P('/overview'), { token: T })).json;
    assert.strictEqual(ov.runs[0].defects[0].title, 'Length not enforced');
    assert.strictEqual(ov.stories[0].created, 2);
  });

  await test('new case selections can be created once after a prior creation plan', async () => {
    const store = hub.ctx(PID).store;
    const drafts = store.readArtifact('PROJ-9', 'cases');
    drafts.cases.push({ ...drafts.cases[0], id: 99, title: 'Shopper || Reviews || empty reviewer name' });
    store.writeArtifact('PROJ-9', 'cases', drafts);
    const v = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [99], artifactType: 'Task', linkType: 'Relates' } });
    assert.strictEqual(v.json.ok, true, v.text);
    const approval = { token: T, body: { approve: true, planHash: v.json.hash } };
    jira.createRejection = 400;
    const rejected = await req(base, 'POST', `${K}/create`, approval);
    assert.strictEqual(rejected.json.ledger[0].httpStatus, 400, rejected.text);
    assert.strictEqual(rejected.json.canRetryCreation, true);
    jira.createRejection = null;
    const before = jira.calls.length;
    const results = await Promise.all([req(base, 'POST', `${K}/create`, approval), req(base, 'POST', `${K}/create`, approval)]);
    assert.deepStrictEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.strictEqual(jira.calls.slice(before).filter((call) => call.method === 'POST' && call.url.endsWith('/issue')).length, 1);
    const created = (await story()).created;
    assert.deepStrictEqual(created.created.testCases.map((entry) => entry.id), ['PROJ-73']);
    assert.deepStrictEqual(created.previousTestCases.map((entry) => entry.id), ['PROJ-71', 'PROJ-72']);
  });

  await test('an unexpected Jira execution error leaves the stage failed and prevents a duplicate resubmission', async () => {
    const store = hub.ctx(PID).store;
    const drafts = store.readArtifact('PROJ-9', 'cases');
    drafts.cases.push({ ...drafts.cases[0], id: 100, title: 'Shopper || Reviews || review data is retained' });
    store.writeArtifact('PROJ-9', 'cases', drafts);
    const v = await req(base, 'POST', `${K}/validate`, { token: T, body: { selected: [100], artifactType: 'Task', linkType: 'Relates' } });
    assert.strictEqual(v.json.ok, true, v.text);
    const approval = { token: T, body: { approve: true, planHash: v.json.hash } };
    const script = require('../../skills/test-design/scripts/create-cases.js');
    const run = script.run;
    try {
      script.run = async () => { throw new Error('Jira execution interrupted'); };
      const failed = await req(base, 'POST', `${K}/create`, approval);
      assert.strictEqual(failed.json.ok, false, failed.text);
      assert.match(failed.json.error.message, /interrupted/);
    } finally {
      script.run = run;
    }
    assert.strictEqual((await story()).stages.create.status, 'failed');
    assert.strictEqual((await req(base, 'POST', `${K}/create`, approval)).status, 409);
  });

  await test('one job per story at a time; cancel stops it', async () => {
    seen.hang = true;
    const dir2 = project();
    const hub2 = createHub({ projectRoot: dir2, port: 0, spawn: (b, a, o) => { const c = fakeSpawn(dir2, [])(b, ['-p', 'HANG'], o); return c; }, fetch: fakeJira() });
    const b2 = new URL(await hub2.listen()).origin;
    const K2 = `/api/p/${hub2.startProject}/stories/PROJ-9`;
    await req(b2, 'POST', `/api/p/${hub2.startProject}/stories`, { token: hub2.token, body: { key: 'PROJ-9' } });
    await until(async () => (await req(b2, 'GET', K2, { token: hub2.token })).json.stages.context.status === 'done');
    assert.strictEqual((await req(b2, 'POST', `${K2}/gaps`, { token: hub2.token })).status, 202);
    assert.strictEqual((await req(b2, 'POST', `${K2}/gaps`, { token: hub2.token })).status, 409, 'second job refused');
    assert.strictEqual((await req(b2, 'POST', `${K2}/cancel`, { token: hub2.token })).status, 200);
    await until(async () => (await req(b2, 'GET', K2, { token: hub2.token })).json.stages.gaps.status === 'failed');
    await hub2.close();
  });

  await test('restart: a stage left running is marked interrupted', async () => {
    const st = hub.ctx(PID).store.setStage('PROJ-9', 'run', { status: 'running' });
    assert.strictEqual(st.stages.run.status, 'running');
    const hub3 = createHub({ projectRoot: dir, port: 0, spawn: fakeSpawn(dir, []), fetch: jira });
    assert.strictEqual(hub3.ctx(PID).store.getStory('PROJ-9').stages.run.status, 'failed');
    assert.match(hub3.ctx(PID).store.getStory('PROJ-9').stages.run.error, /interrupted/);
  });

  await test('nothing the hub stored or served contains the Jira token', async () => {
    const all = [];
    const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else all.push(fs.readFileSync(p, 'utf8')); } };
    walk(path.join(dir, '.agentex', 'hub'));
    assert.ok(all.length > 5);
    assert.ok(all.every((t) => !t.includes(SENTINEL)));
  });

  await test('case drafting tolerates a list returned as text, a JSON-only reply and malformed cases', async () => {
    const { normalizeCases, normalizeGaps, structuredFrom } = require('./lib/stages.js');
    const steps = [{ type: 'action', text: 'Open', expected: '' }, { type: 'validate', text: 'Submit', expected: 'Shown' }];
    const a = normalizeCases(structuredFrom({ structured: { cases: JSON.stringify([{ title: 'A || B || x', steps }]) } }, 'cases'));
    assert.strictEqual(a.cases.length, 1);
    assert.deepStrictEqual(a.uncovered, [], 'uncovered is optional');
    assert.deepStrictEqual(a.cases[0].steps[0], { type: 'action', text: 'Open' });
    const b = normalizeCases(structuredFrom({ result: `Here:\n\`\`\`json\n${JSON.stringify({ cases: [{ title: 'y', steps }] })}\n\`\`\`` }, 'cases'));
    assert.strictEqual(b.cases.length, 1, 'JSON found in the reply text');
    const c = normalizeCases(structuredFrom({ structured: { cases: [{ title: '', steps }, 'junk', { title: 'no steps', steps: [] }] } }, 'cases'));
    assert.deepStrictEqual([c.cases.length, c.dropped], [0, 3]);
    const g = normalizeGaps(structuredFrom({ structured: { summary: 's', acceptanceCriteria: '["AC"]', gaps: JSON.stringify([{ question: 'Q?' }]) } }, 'gaps'));
    assert.deepStrictEqual([g.gaps[0].id, g.gaps[0].risk, g.acceptanceCriteria], ['G1', 'Medium', ['AC']]);
  });

  await test('friendly errors: plain language plus a fix link; Claude errors are not mistaken for Jira ones', async () => {
    const { friendly } = require('./lib/friendly.js');
    const a = friendly('Jira is not fully configured — missing: jira.project (config/project.json). Fill the jira block');
    assert.match(a.message, /still missing: project/);
    assert.deepStrictEqual(a.fix, { label: 'Open Setup → Project settings', href: '#/setup' });
    assert.match(a.detail, /config\/project\.json/, 'the original text is kept');
    assert.match(friendly('Failed to authenticate. API Error: 401 {"error":"Insufficient balance"}').message, /Claude could not sign in/);
    assert.match(friendly('Jira rejected the credentials (HTTP 401) — check that JIRA_EMAIL and JIRA_API_TOKEN belong to the same account').message, /Jira refused/);
    assert.deepStrictEqual(friendly('something unknown'), { message: 'something unknown', detail: null });
    // end to end: an API error carries the plain message and fix
    const r = await req(base, 'POST', P('/jira-search-nope'), { token: T });
    assert.strictEqual(r.status, 404);
  });

  await test('a failed story stage is shown with a plain-language message and fix', async () => {
    hub.ctx(PID).store.setStage('PROJ-9', 'gaps', { status: 'failed', error: 'Failed to authenticate. API Error: 401 {"error":"Insufficient balance"}' });
    const s = (await req(base, 'GET', K, { token: T })).json;
    assert.match(s.stages.gaps.errorPlain, /Claude could not sign in/);
    assert.strictEqual(s.stages.gaps.errorFix.href, '#/projects');
    assert.match(s.stages.gaps.error, /Insufficient balance/, 'raw text is still there');
  });

  await hub.close();
  console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
  process.exitCode = failures.length ? 1 : 0;
})();
