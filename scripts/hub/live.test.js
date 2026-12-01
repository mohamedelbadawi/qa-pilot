'use strict';
// Offline tests for the live test-case view: spec scenario parsing, merging live progress
// and final results, matching bugs to their test case, and the progress.js reporter.
// Run: node scripts/hub/live.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const live = require('./lib/live.js');
const progress = require('./progress.js');

let passed = 0; const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.stack || e.message}`); }
}

const GENERATED = `# Spec: PROJ-9
Target: https://x.example

## Acceptance criteria
- 1. not a scenario

## Scenarios
1. **user submits a valid review** [PROJ-71] _(covers: AC1)_
   - Open the first product
   - Click Submit — Expect: thank you
2. **user exceeds the max length** [PROJ-72]
   - Type 1001 characters
3. **user leaves the email empty**
   - Submit

## Open questions
- G2: Shown before moderation?
`;
const HAND = `# Spec: Product review

## Scenarios
1. **Review form present** — open Products and click View Product.
   Expect the form.
2. **Submit a review** — fill Name.
3. Plain sentence scenario — with a dash after it
`;

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-live-'));
  fs.mkdirSync(path.join(dir, 'test', 'PROJ-9'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'PROJ-9', 'PROJ-9.md'), GENERATED);
  fs.mkdirSync(path.join(dir, 'test', 'suite 2'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'suite 2', '09.md'), HAND);
  return dir;
}

test('parse: generated specs give name and Jira key; only the Scenarios section counts', () => {
  const r = live.parseSpecScenarios(GENERATED);
  assert.deepStrictEqual(r, [
    { n: 1, name: 'user submits a valid review', jira: 'PROJ-71' },
    { n: 2, name: 'user exceeds the max length', jira: 'PROJ-72' },
    { n: 3, name: 'user leaves the email empty', jira: null },
  ]);
});

test('parse: hand-written specs (bold name — detail, or a plain sentence)', () => {
  const r = live.parseSpecScenarios(HAND);
  assert.deepStrictEqual(r.map((x) => [x.n, x.name]), [[1, 'Review form present'], [2, 'Submit a review'], [3, 'Plain sentence scenario']]);
});

test('scenariosFor lists every scenario of every spec with a stable id', () => {
  const dir = project();
  const rows = live.scenariosFor(dir, ['test/PROJ-9/PROJ-9.md', 'test/suite 2/09.md', 'test/missing.md']);
  assert.strictEqual(rows.length, 6);
  assert.strictEqual(rows[0].id, 'test/PROJ-9/PROJ-9.md#1');
});

test('buildLive: pending → running → final; the summary wins; unfinished scenarios become "not run" when the run ends', () => {
  const dir = project();
  const rows = live.scenariosFor(dir, ['test/PROJ-9/PROJ-9.md']);
  const L = { rows, startedAt: 'x' };
  const mid = live.buildLive({ L, progress: { scenarios: { [rows[0].id]: { status: 'passed', note: 'ok' }, [rows[1].id]: { status: 'running' } } } });
  assert.deepStrictEqual(mid.rows.map((r) => r.status), ['passed', 'running', 'pending']);
  assert.deepStrictEqual([mid.counts.done, mid.counts.running, mid.counts.pending], [1, 1, 1]);
  const summary = { testCases: [
    { name: '1. user submits a valid review', spec: 'test/PROJ-9/PROJ-9.md', status: 'passed', durationMs: 4000, screenshots: [{ path: 'executions/e/s1.png' }] },
    { name: 'user exceeds the max length', spec: 'test/PROJ-9/PROJ-9.md', status: 'failed', durationMs: 9000 },
  ], defects: [] };
  const fin = live.buildLive({ L, progress: { scenarios: { [rows[1].id]: { status: 'running' } } }, summary, finished: true });
  assert.deepStrictEqual(fin.rows.map((r) => r.status), ['passed', 'failed', 'notrun']);
  assert.deepStrictEqual(fin.rows[0].evidence, ['executions/e/s1.png']);
  assert.strictEqual(fin.rows[1].durationMs, 9000);
  const dead = live.buildLive({ L, progress: { scenarios: { [rows[1].id]: { status: 'running' } } }, finished: true });
  assert.strictEqual(dead.rows[1].status, 'notrun', 'a stale "running" after the run ended is not shown as running');
});

test('bugs hang under the scenario that found them, by number or by name; filed Jira keys are attached', () => {
  const dir = project();
  const rows = live.scenariosFor(dir, ['test/PROJ-9/PROJ-9.md']);
  const summary = { testCases: [], defects: [
    { id: 1, title: 'Length not enforced', severity: 'Medium', scenario: '2. user exceeds the max length' },
    { id: 2, title: 'Empty email accepted', severity: 'High', scenario: 'user leaves the email empty' },
    { id: 3, title: 'Page is slow', severity: 'Low', scenario: 'something unrelated' },
  ] };
  const v = live.buildLive({ L: { rows }, progress: {}, summary, filed: [{ defectKey: '1', key: 'PROJ-88', url: 'https://j/PROJ-88' }], finished: true });
  assert.deepStrictEqual(v.rows.map((r) => r.bugs.map((b) => b.title)), [[], ['Length not enforced'], ['Empty email accepted']]);
  assert.deepStrictEqual(v.rows[1].bugs[0].filed, { key: 'PROJ-88', url: 'https://j/PROJ-88' });
  assert.strictEqual(v.rows[2].bugs[0].filed, null);
  assert.deepStrictEqual(v.orphanBugs.map((b) => b.title), ['Page is slow'], 'unmatched defects are still shown');
});

test('screenshots: summary paths are resolved against the run folder; s<N>- files show under scenario N while running', () => {
  const dir = project();
  const rows = live.scenariosFor(dir, ['test/PROJ-9/PROJ-9.md']);
  const runDir = 'executions/execu_1';
  const shotDir = path.join(dir, runDir, 'browser-sessions', 'run-1', 'screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  for (const f of ['s1-modal.png', 's1-cart.png', 's2-cart.png', 's12-x.png']) fs.writeFileSync(path.join(shotDir, f), 'x');
  const shots = live.screenshotsIn(dir, runDir);
  const mid = live.buildLive({ L: { rows }, progress: {}, runDir, shots });
  assert.deepStrictEqual(mid.rows[0].evidence.map((e) => path.basename(e)), ['s1-cart.png', 's1-modal.png'], 's12-x is not scenario 1');
  assert.ok(mid.rows[0].evidence.every((e) => e.startsWith(`${runDir}/`)), 'project-relative, so the hub can serve them');
  const summary = { testCases: [{ name: '2. user exceeds the max length', spec: 'test/PROJ-9/PROJ-9.md', status: 'failed', screenshots: [{ path: 'browser-sessions/run-1/screenshots/s2-cart.png' }] }] };
  const fin = live.buildLive({ L: { rows }, summary, finished: true, runDir, shots: [] });
  assert.deepStrictEqual(fin.rows[1].evidence, [`${runDir}/browser-sessions/run-1/screenshots/s2-cart.png`]);
  assert.ok(fs.existsSync(path.join(dir, fin.rows[1].evidence[0])));
});

test('testCaseKeyFor finds the Jira key of the scenario a defect came from', () => {
  const dir = project();
  const summary = { testCases: [{ name: '2. user exceeds the max length', spec: 'test/PROJ-9/PROJ-9.md', status: 'failed' }] };
  assert.strictEqual(live.testCaseKeyFor(dir, summary, { scenario: 'user exceeds the max length' }), 'PROJ-72');
  assert.strictEqual(live.testCaseKeyFor(dir, summary, { scenario: 'nope' }), null);
  assert.strictEqual(live.testCaseKeyFor(dir, summary, {}), null);
});

test('progress.js: records running/final with note and evidence, only into the allowed file', () => {
  const dir = project();
  const f = '.agentex/hub/stories/PROJ-9/progress.json';
  const a = progress.run(['--file', f, '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '2', '--status', 'running'], { cwd: dir });
  assert.strictEqual(a.code, 0, JSON.stringify(a.out));
  const b = progress.run(['--file', f, '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '2', '--status', 'failed', '--note', '  Length   was not enforced  ', '--evidence', 'executions/e/s2.png'], { cwd: dir });
  assert.strictEqual(b.code, 0);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const e = doc.scenarios['test/PROJ-9/PROJ-9.md#2'];
  assert.deepStrictEqual([e.status, e.note, e.evidence], ['failed', 'Length was not enforced', ['executions/e/s2.png']]);
  assert.ok(e.startedAt && e.endedAt);
  // refusals
  for (const bad of [
    ['--file', 'config/project.json', '--spec', 'test/a.md', '--scenario', '1', '--status', 'passed'],
    ['--file', '../x/.agentex/hub/stories/PROJ-9/progress.json', '--spec', 'test/a.md', '--scenario', '1', '--status', 'passed'],
    ['--file', f, '--spec', '../etc/passwd', '--scenario', '1', '--status', 'passed'],
    ['--file', f, '--spec', 'test/a.md', '--scenario', 'x', '--status', 'passed'],
    ['--file', f, '--spec', 'test/a.md', '--scenario', '1', '--status', 'exploded'],
    ['--file', f, '--spec', 'test/a.md', '--scenario', '1'],
  ]) assert.strictEqual(progress.run(bad, { cwd: dir }).code, 2, bad.join(' '));
  const ev = progress.run(['--file', f, '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '1', '--status', 'passed', '--evidence', '/etc/passwd'], { cwd: dir });
  assert.strictEqual(ev.code, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).scenarios['test/PROJ-9/PROJ-9.md#1'].evidence, undefined, 'evidence outside executions/ is ignored');
});

test('progress.js CLI prints exactly one JSON line', () => {
  const dir = project();
  const p = spawnSync(process.execPath, [path.join(__dirname, 'progress.js'), '--file', '.agentex/hub/stories/PROJ-9/progress.json', '--spec', 'test/PROJ-9/PROJ-9.md', '--scenario', '1', '--status', 'running'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(p.status, 0);
  assert.strictEqual(p.stdout.trim().split('\n').length, 1);
});

console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
process.exitCode = failures.length ? 1 : 0;
