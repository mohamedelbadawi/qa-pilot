'use strict';
// Offline tests for story_context.js — the story + epic + links read of the
// story-to-test flow, through the tracker lib with an INJECTED fake fetch.
// Run: node skills/story-to-test/scripts/story_context.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, htmlToText, summarizeLinks } = require('./story_context.js');

let passed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.message}`); }
}

const SENTINEL = 'SENTINEL-JIRA-TOKEN-storyctx-998877';
for (const n of ['JIRA_EMAIL', 'JIRA_API_TOKEN', 'AZURE_URL', 'AZURE_PROJECT', 'AZURE_PAT']) delete process.env[n];

function proj(cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-sc-'));
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', 'project.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, '.env'), `JIRA_EMAIL=qa.engineer@example.com\nJIRA_API_TOKEN=${SENTINEL}\n`);
  return dir;
}
const jproj = (jira = {}) => proj({ jira: { site: 'example', project: 'PROJ', ...jira } });

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || 'GET' };
    calls.push(call);
    for (const r of routes) {
      if ((r.method || 'GET') !== call.method || !call.url.includes(r.match)) continue;
      const status = r.status || 200;
      return { ok: status < 300, status, text: async () => (r.text !== undefined ? r.text : JSON.stringify(r.json || {})) };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ errorMessages: ['not routed'] }) };
  };
  fn.calls = calls;
  return fn;
}

const STORY = {
  key: 'PROJ-9',
  fields: {
    issuetype: { name: 'Story' }, summary: 'Customer leaves a product review', status: { name: 'Ready for QA' },
    priority: { name: 'High' }, labels: ['reviews'], components: [{ name: 'Web' }], fixVersions: [{ name: '1.4' }],
    attachment: [{ filename: 'review-form.png', mimeType: 'image/png' }],
    parent: { key: 'PROJ-1', fields: { summary: 'Product reviews', issuetype: { name: 'Epic' }, status: { name: 'In Progress' } } },
    issuelinks: [
      { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'PROJ-7', fields: { summary: 'Review API', issuetype: { name: 'Story' }, status: { name: 'Done' } } } },
      { type: { name: 'Relates', inward: 'relates to', outward: 'relates to' }, outwardIssue: { key: 'PROJ-12', fields: { summary: 'Moderation', issuetype: { name: 'Story' }, status: { name: 'To Do' } } } },
    ],
    subtasks: [{ key: 'PROJ-10', fields: { summary: 'Build form', status: { name: 'Done' } } }],
  },
  renderedFields: {
    description: '<p>As a customer I want to review &amp; rate.</p><ul><li>Design: <a href="https://figma.example.com/f/9">Figma</a></li></ul>',
    customfield_10050: '<ol><li>Given a product page</li><li>Then the form shows Name, Email, Review</li></ol>',
  },
};
const EPIC = {
  key: 'PROJ-1',
  fields: { issuetype: { name: 'Epic' }, summary: 'Product reviews', status: { name: 'In Progress' } },
  renderedFields: { description: '<p>Reviews must be moderated before they are public.</p>' },
};
const routes = (extra = []) => [
  ...extra,
  { match: '/rest/api/3/issue/PROJ-9?', json: STORY },
  { match: '/rest/api/3/issue/PROJ-1?', json: EPIC },
];

(async () => {
  await test('htmlToText: lists, links, entities, tables → readable text + link list', async () => {
    const r = htmlToText('<p>A &amp; B</p><ul><li>one</li><li><a href="https://x.example/a">see</a></li></ul><table><tr><td>k</td><td>v</td></tr></table>');
    assert.match(r.text, /A & B/);
    assert.match(r.text, /- one/);
    assert.match(r.text, /see \(https:\/\/x\.example\/a\)/);
    assert.match(r.text, /k \| v/);
    assert.deepStrictEqual(r.links, ['https://x.example/a']);
    assert.deepStrictEqual(htmlToText(null), { text: null, links: [] });
  });

  await test('summarizeLinks: relation phrase follows the link direction', async () => {
    const l = summarizeLinks(STORY.fields.issuelinks);
    assert.deepStrictEqual(l.map((x) => [x.relation, x.id]), [['is blocked by', 'PROJ-7'], ['relates to', 'PROJ-12']]);
  });

  await test('story + epic + links + sub-tasks in one result; ACs from the configured field', async () => {
    const dir = jproj({ acceptanceCriteriaField: 'customfield_10050' });
    const f = fakeFetch(routes());
    const r = await run(['--id', 'PROJ-9'], { cwd: dir, fetch: f });
    assert.strictEqual(r.code, 0, JSON.stringify(r.out));
    const o = r.out;
    assert.strictEqual(o.story.id, 'PROJ-9');
    assert.strictEqual(o.story.title, 'Customer leaves a product review');
    assert.match(o.story.description, /review & rate/);
    assert.match(o.story.acceptanceCriteria, /- Given a product page/);
    assert.deepStrictEqual(o.story.links, ['https://figma.example.com/f/9']);
    assert.deepStrictEqual(o.story.attachments, [{ filename: 'review-form.png', mimeType: 'image/png' }]);
    assert.strictEqual(o.epic.id, 'PROJ-1');
    assert.match(o.epic.description, /moderated/);
    assert.strictEqual(o.linkedIssues.length, 2);
    assert.deepStrictEqual(o.subtasks, [{ id: 'PROJ-10', title: 'Build form', state: 'Done' }]);
    assert.strictEqual(o.note, undefined);
    assert.strictEqual(f.calls.length, 2, 'exactly two reads: story + epic');
    assert.ok(f.calls.every((c) => c.method === 'GET'), 'read-only');
  });

  await test('--no-epic: parent summarized from the story read, no second request; no AC field → note', async () => {
    const f = fakeFetch(routes());
    const r = await run(['--id', 'PROJ-9', '--no-epic'], { cwd: jproj(), fetch: f });
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.out.epic.skipped, true);
    assert.strictEqual(r.out.epic.title, 'Product reviews');
    assert.strictEqual(f.calls.length, 1);
    assert.match(r.out.note, /acceptanceCriteriaField/);
    assert.strictEqual(r.out.story.acceptanceCriteria, null);
  });

  await test('--max-chars cuts long text and flags truncated', async () => {
    const r = await run(['--id', 'PROJ-9', '--max-chars', '10'], { cwd: jproj(), fetch: fakeFetch(routes()) });
    assert.strictEqual(r.out.story.truncated, true);
    assert.ok(r.out.story.description.length <= 11);
  });

  await test('a non-story key is refused with exit 2', async () => {
    const r = await run(['--id', 'PROJ-1'], { cwd: jproj(), fetch: fakeFetch(routes()) });
    assert.strictEqual(r.code, 2);
    assert.match(r.out.error.message, /"Epic", not a "Story"/);
  });

  await test('missing --id → exit 2 with usage; ADO project → exit 2 pointing to /design-test', async () => {
    const r1 = await run([], { cwd: jproj(), fetch: fakeFetch([]) });
    assert.strictEqual(r1.code, 2);
    assert.match(r1.out.error.message, /usage/);
    const ado = proj({ azure: { org: 'o', project: 'p' } });
    fs.writeFileSync(path.join(ado, '.env'), 'AZURE_PAT=x\n');
    const r2 = await run(['--id', '5'], { cwd: ado, fetch: fakeFetch([]) });
    assert.strictEqual(r2.code, 2);
    assert.match(r2.out.error.message, /design-test/);
  });

  await test('a 404 story read is a tracker error (exit 1) and never leaks the token', async () => {
    const r = await run(['--id', 'PROJ-404'], { cwd: jproj(), fetch: fakeFetch(routes()) });
    assert.strictEqual(r.code, 1);
    assert.ok(!JSON.stringify(r.out).includes(SENTINEL));
  });

  await test('the CLI prints exactly one JSON line (no network: missing config → exit 2)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-sc-'));
    const p = spawnSync(process.execPath, [path.join(__dirname, 'story_context.js'), '--id', 'PROJ-9'], { cwd: dir, encoding: 'utf8' });
    const lines = p.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(JSON.parse(lines[0]).ok, false);
    assert.strictEqual(p.status, 2);
  });

  console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
  process.exitCode = failures.length ? 1 : 0;
})();
