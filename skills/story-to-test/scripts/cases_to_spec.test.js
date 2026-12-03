'use strict';
// Offline tests for cases_to_spec.js — designed cases → executable spec markdown.
// Run: node skills/story-to-test/scripts/cases_to_spec.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, conditionOf } = require('./cases_to_spec.js');

let passed = 0; const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.message}`); }
}

const CASES = {
  storyId: 'PROJ-9', storyTitle: 'Customer leaves a product review', storyUrl: 'https://example.atlassian.net/browse/PROJ-9',
  epic: { id: 'PROJ-1', title: 'Product reviews' },
  acceptanceCriteria: ['A complete review shows a thank-you message'],
  clarifications: [{ question: 'How long does the message stay?', answer: 'Until the page is left' }],
  artifactType: 'Task', linkType: 'Relates', assignee: 'qa.engineer@example.com',
  cases: [
    { title: 'Shopper || Reviews || user submits a valid review', covers: ['AC1'], steps: [
      { type: 'action', text: 'Open the first product page' },
      { type: 'action', text: 'Fill Name, Email and Review' },
      { type: 'validate', text: 'Click Submit', expected: '"Thank you for your review." is visible' },
      { type: 'validate', text: 'api: reviews.list_for_product product=1', expected: 'the review is returned' },
    ] },
    { title: 'Shopper || Reviews || user submits an empty review', steps: [
      { type: 'validate', text: 'Leave Review empty and click Submit', expected: 'required-field validation' },
    ] },
  ],
};
const EXEC_OUT = { ok: true, mode: 'executed', created: { storyId: 'PROJ-9', testCases: [
  { id: 'PROJ-71', url: 'https://example.atlassian.net/browse/PROJ-71', title: 'Shopper || Reviews || user submits a valid review' },
] } };

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-c2s-'));
  fs.mkdirSync(path.join(dir, '.agentex', 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agentex', 'scratch', 'cases.json'), JSON.stringify(CASES));
  fs.writeFileSync(path.join(dir, '.agentex', 'scratch', 'created.json'), JSON.stringify(EXEC_OUT));
  return dir;
}

test('conditionOf takes the last title segment', () => {
  assert.strictEqual(conditionOf('A || B || user does x'), 'user does x');
  assert.strictEqual(conditionOf('plain title'), 'plain title');
});

test('writes test/<KEY>/<KEY>.md with header, ACs, clarifications, scenarios and Jira keys', () => {
  const dir = project();
  const r = run(['--cases', '.agentex/scratch/cases.json', '--created', '.agentex/scratch/created.json', '--target', 'https://shop.example.com/products', '--env', 'qc'], { cwd: dir });
  assert.strictEqual(r.code, 0, JSON.stringify(r.out));
  assert.deepStrictEqual(r.out, { ok: true, spec: 'test/PROJ-9/PROJ-9.md', suite: 'PROJ-9/', scenarios: 2, linkedToJira: 1 });
  const md = fs.readFileSync(path.join(dir, 'test', 'PROJ-9', 'PROJ-9.md'), 'utf8');
  assert.match(md, /^# Spec: PROJ-9 — Customer leaves a product review/);
  assert.match(md, /^Target: https:\/\/shop\.example\.com\/products$/m);
  assert.match(md, /^env: qc$/m);
  assert.match(md, /^Epic: PROJ-1 — Product reviews$/m);
  assert.match(md, /## Clarifications[\s\S]*\*\*Q:\*\* How long/);
  assert.match(md, /^1\. \*\*user submits a valid review\*\* \[PROJ-71\] _\(covers: AC1\)_$/m);
  assert.match(md, /^ {3}- Click Submit — Expect: "Thank you for your review\." is visible$/m);
  assert.match(md, /^ {3}- api: reviews\.list_for_product product=1 — Expect: the review is returned$/m, 'catalog operation keeps its expected result');
  assert.match(md, /^2\. \*\*user submits an empty review\*\*$/m, 'not-created case has no key');
});

test('preserves meaningful spaces and keeps the UI baseline directive intact', () => {
  const dir = project();
  const steps = [
    { type: 'action', text: 'Enter "A  B" into Search' },
    { type: 'validate', text: 'ui-check: image design.png — mode: reference', expected: 'The query field displays "A  B".' },
  ];
  fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify({ storyId: 'P-1', cases: [{ title: 'Query field', steps }] }));
  assert.equal(run(['--cases', 'input.json'], { cwd: dir }).code, 0);
  const md = fs.readFileSync(path.join(dir, 'test/P-1/P-1.md'), 'utf8');
  assert.ok(md.includes('Enter "A  B" into Search'));
  assert.ok(md.includes('ui-check: image design.png — mode: reference\n     Expect: The query field displays "A  B".'));
  steps[1].expected = ' ';
  fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify({ storyId: 'P-1', cases: [{ title: 'Query field', steps }] }));
  const retry = run(['--cases', 'input.json', '--force'], { cwd: dir });
  assert.equal(retry.code, 2);
  assert.match(retry.out.error.message, /case 1.*step 2.*expected result/);
  assert.equal(fs.readFileSync(path.join(dir, 'test/P-1/P-1.md'), 'utf8'), md);
});

test('the generated spec resolves to browser + api drivers via spec_drivers.js', () => {
  const dir = project();
  run(['--cases', '.agentex/scratch/cases.json'], { cwd: dir });
  const sd = path.join(__dirname, '..', '..', 'test-execution', 'scripts', 'spec_drivers.js');
  const p = spawnSync(process.execPath, [sd, 'test/PROJ-9/PROJ-9.md'], { cwd: dir, encoding: 'utf8' });
  const o = JSON.parse(p.stdout.trim());
  assert.deepStrictEqual([...o.drivers].sort(), ['api', 'browser']);
});

test('no --target → no Target line and a note; never overwrites without --force', () => {
  const dir = project();
  const r1 = run(['--cases', '.agentex/scratch/cases.json'], { cwd: dir });
  assert.strictEqual(r1.code, 0);
  assert.match(r1.out.note, /portalUrl/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'test', 'PROJ-9', 'PROJ-9.md'), 'utf8'), /^Target:/m);
  const r2 = run(['--cases', '.agentex/scratch/cases.json'], { cwd: dir });
  assert.strictEqual(r2.code, 2);
  assert.match(r2.out.error.message, /--force/);
  assert.strictEqual(run(['--cases', '.agentex/scratch/cases.json', '--force'], { cwd: dir }).code, 0);
});

test('refuses to write outside the project and rejects bad shapes', () => {
  const dir = project();
  const r = run(['--cases', '.agentex/scratch/cases.json', '--out', '../escape.md'], { cwd: dir });
  assert.strictEqual(r.code, 2);
  assert.match(r.out.error.message, /outside the project/);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ storyId: '../x', cases: [] }));
  assert.match(run(['--cases', 'bad.json'], { cwd: dir }).out.error.message, /plain issue key/);
  fs.writeFileSync(bad, JSON.stringify({ storyId: 'P-1', cases: [{ title: 't', steps: [] }] }));
  assert.match(run(['--cases', 'bad.json'], { cwd: dir }).out.error.message, /no steps/);
  assert.strictEqual(run([], { cwd: dir }).code, 2);
  assert.match(run(['--cases', 'missing.json'], { cwd: dir }).out.error.message, /cannot read/);
});

test('the CLI prints exactly one JSON line', () => {
  const dir = project();
  const p = spawnSync(process.execPath, [path.join(__dirname, 'cases_to_spec.js'), '--cases', '.agentex/scratch/cases.json'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(p.status, 0);
  assert.strictEqual(p.stdout.trim().split('\n').length, 1);
});

console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
process.exitCode = failures.length ? 1 : 0;
