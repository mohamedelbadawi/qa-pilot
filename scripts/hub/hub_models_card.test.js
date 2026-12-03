'use strict';
// Offline tests for per-phase models and the efficient run card.
// Run: node scripts/hub/hub_models_card.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createStore, PHASES } = require('./lib/store.js');
const { createPipeline, comparableRuns, listRuns } = require('./lib/stages.js');
const savedSuites = require('./lib/suites.js');
const prompts = require('./lib/prompts.js');

let passed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`  FAIL - ${name}: ${e.stack || e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(20); } throw new Error('timed out'); }
const argOf = (args, flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

const PLUGIN = path.resolve(__dirname, '..', '..');
const SKILL = fs.readFileSync(path.join(PLUGIN, 'skills', 'test-execution', 'SKILL.md'), 'utf8').toLowerCase();

function project({ uiCheck = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-mc-'));
  fs.mkdirSync(path.join(dir, 'test', 'S1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), `# Spec\n\n## Scenarios\n1. **opens the page**\n   - Open it\n${uiCheck ? '2. **matches the design**\n   - ui-check: figma 12:34\n' : ''}`);
  return dir;
}
function fakeSpawn(seen, structured) {
  return (bin, args) => {
    seen.push(args);
    const out = typeof structured === 'function' ? structured(args[args.indexOf('-p') + 1], args) : structured;
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {};
    setImmediate(() => {
      if (out && out.__error) { c.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: out.__error, total_cost_usd: 0.02, usage: { input_tokens: 1, cache_read_input_tokens: 100, output_tokens: 5 } })}\n`); c.stdout.end(); setImmediate(() => c.emit('close', 1)); return; }
      c.stdout.write(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npx playwright-cli -s=run-1-ab goto x' } }] } })}\n`);
      c.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RUN_DIR=executions/execu_x', total_cost_usd: 0.01, num_turns: 3, usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200 }, structured_output: out })}\n`);
      c.stdout.end(); setImmediate(() => c.emit('close', 0));
    });
    return c;
  };
}
function fakeBrowser(log) { return { async open(root, s) { log.push(`open ${s}`); }, async reset(root, s, url) { log.push(`reset ${s} ${url}`); }, async close(root, s) { log.push(`close ${s}`); } }; }
// A per-test-case verdict for whatever scenario the prompt names.
const verdicts = (map = {}) => (prompt) => {
  const ns = [...prompt.split('## This test case')[1].matchAll(/^(\d+)\.\s/mg)].map((m) => Number(m[1]));
  return { results: ns.map((n) => ({ n, status: map[n] || 'passed', note: `ok ${n}`, steps: [{ desc: 'step', status: map[n] || 'passed', note: '' }],
    screenshots: [`executions/execu_x/browser-sessions/run-1-ab/screenshots/s${n}-x.png`],
    defects: n === 1 ? [{ title: 'Fonts blocked on every page', severity: 'Low', siteWide: true, steps: [], expected: 'no errors', actual: '3 errors', evidence: [] }]
      : map[n] === 'failed' ? [{ title: `Bug in ${n}`, severity: 'Medium', siteWide: false, steps: ['a'], expected: 'x', actual: 'y', evidence: [`executions/execu_x/browser-sessions/run-1-ab/screenshots/s${n}-x.png`] }] : [] })) };
};
const fakePrepare = (root) => {
  fs.mkdirSync(path.join(root, 'executions', 'execu_x', 'browser-sessions', 'run-1-ab', 'screenshots'), { recursive: true });
  return { runDir: 'executions/execu_x', session: 'run-1-ab', sessionDir: 'executions/execu_x/browser-sessions/run-1-ab', drivers: ['browser'], environment: 'qc', portalUrl: 'https://shop.example.com', userHandles: ['valid_user'], loginMode: 'session' };
};

(async () => {
  await test('card rules are copied from the test-execution skill, not reworded', async () => {
    for (const r of prompts.CARD_RULES) {
      const needle = r.toLowerCase().replace(/\.$/, '');
      assert.ok(SKILL.includes(needle), `not in SKILL.md (word for word): ${r}`);
    }
  });

  await test('the run card is small and carries the run\'s facts, commands and safety pointers', async () => {
    const card = prompts.runCard({ pluginRoot: '/P', specs: ['test/S1/a.md'], ...fakePrepare(project()), target: '', progressFile: '.agentex/hub/stories/SUITE-1/progress.json' });
    assert.ok(card.length < 7000, `card is ${card.length} chars`);
    for (const must of ['run-1-ab', 'executions/execu_x', 'progress.js', '--status running', 'fill-secret.md', 'gotchas.md', 'login-state.md', 'close-all', 'Never read `.env`', 'one command per Bash call', 'RUN_DIR=executions/execu_x', 'make_html_report.js', 'valid_user']) {
      assert.ok(card.includes(must), `card is missing: ${must}`);
    }
    assert.ok(!/test-execution\/SKILL\.md/.test(card), 'the card does not send Claude to read the full skill');
    assert.ok(!/\/tmp\b(?! )/.test(card.replace('never write to /tmp', '')), 'no /tmp paths');
    assert.ok(!prompts.CARD_TOOLS.includes('Agent') && !prompts.CARD_TOOLS.includes('TodoWrite'), 'no sub-agents or task lists in card runs');
  });

  await test('defaults: Opus for gap review and design checks, Sonnet for cases and runs, Haiku for bugs — exact IDs', async () => {
    const st = createStore(project());
    assert.deepStrictEqual(st.modelFor('gaps'), { model: 'claude-opus-5-5', effort: 'high' });
    assert.deepStrictEqual(st.modelFor('cases'), { model: 'claude-sonnet-5-5', effort: 'medium' });
    assert.deepStrictEqual(st.modelFor('run'), { model: 'claude-sonnet-5-5', effort: 'medium' });
    assert.deepStrictEqual(st.modelFor('uicheck'), { model: 'claude-opus-5-5', effort: 'high' });
    assert.deepStrictEqual(st.modelFor('bugs'), { model: 'claude-haiku-5-5', effort: 'low' });
    for (const p of Object.values(PHASES)) assert.match(p.model, /^claude-[a-z]+-\d+-\d+$/, 'exact model IDs, never an alias');
  });

  await test('settings: per-phase model and effort are saved, validated and the old single model is ignored', async () => {
    const dir = project();
    fs.mkdirSync(path.join(dir, '.agentex', 'hub'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agentex', 'hub', 'settings.json'), JSON.stringify({ model: 'sonnet', maxBudgetUsd: 3 }));
    const st = createStore(dir);
    assert.strictEqual(st.settings().model, undefined, 'legacy "model" is dropped');
    assert.strictEqual(st.settings().maxBudgetUsd, 3, 'other settings are kept');
    st.saveSettings({ models: { gaps: { model: 'claude-sonnet-5-5', effort: '' } } });
    assert.deepStrictEqual(st.modelFor('gaps'), { model: 'claude-sonnet-5-5', effort: undefined });
    assert.deepStrictEqual(st.modelFor('cases'), { model: 'claude-sonnet-5-5', effort: 'medium' }, 'other phases keep their defaults');
    assert.throws(() => st.saveSettings({ models: { run: { model: 'sonnet; rm -rf /', effort: 'low' } } }), /not a model ID/);
    st.saveSettings({ runMode: 'sequential' });
    assert.strictEqual(st.settings().runMode, 'single', 'the old "sequential" setting means one session per spec');
    assert.throws(() => st.saveSettings({ models: { run: { model: 'claude-opus-5-5', effort: 'turbo' } } }), /effort must be one of/);
  });

  await test('each phase launches Claude with its own model and effort; ui-check specs use the design-check model', async () => {
    const dir = project();
    const store = createStore(dir);
    const seen = [];
    const gapsOut = { summary: 's', acceptanceCriteria: ['a'], gaps: [{ id: 'G1', category: 'states', missing: 'm', risk: 'Low', question: 'q?', options: [] }] };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, gapsOut), prepare: fakePrepare });
    store.createStory('PROJ-9');
    store.writeArtifact('PROJ-9', 'context', { story: { id: 'PROJ-9', title: 't' }, linkedIssues: [], subtasks: [] });
    store.setStage('PROJ-9', 'context', { status: 'done' });
    p.gaps('PROJ-9');
    await until(() => store.getStory('PROJ-9').stages.gaps.status === 'done');
    assert.deepStrictEqual([argOf(seen[0], '--model'), argOf(seen[0], '--effort')], ['claude-opus-5-5', 'high']);
    assert.ok(seen[0].includes('--exclude-dynamic-system-prompt-sections'), 'stable prompt prefix for caching');
    assert.strictEqual(store.getStory('PROJ-9').stages.gaps.model, 'claude-opus-5-5', 'the model used is recorded on the step');

    const seenRun = [];
    const pr = createPipeline({ store, spawn: fakeSpawn(seenRun, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r1 = pr.runSuite('S1', { mode: 'efficient' });
    await until(() => store.getStory(r1.key).stages.run.status === 'done');
    const runArgs = seenRun[0];
    assert.deepStrictEqual([argOf(runArgs, '--model'), argOf(runArgs, '--effort')], ['claude-sonnet-5-5', 'medium']);
    assert.strictEqual(argOf(runArgs, '--tools'), 'Bash,Read,Write,Edit,Grep,Glob', 'card runs get a small tool set');
    assert.match(argOf(runArgs, '-p'), /session `run-1-ab` is ALREADY OPEN/, 'the card carries the hub-prepared session');
    assert.strictEqual(store.getStory(r1.key).stages.run.runDir, 'executions/execu_x');

    const dir2 = project({ uiCheck: true });
    const store2 = createStore(dir2);
    const seen2 = [];
    const p2 = createPipeline({ store: store2, spawn: fakeSpawn(seen2, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r2 = p2.runSuite('S1', { mode: 'efficient' });
    await until(() => store2.getStory(r2.key).stages.run.status === 'done');
    assert.deepStrictEqual([argOf(seen2[0], '--model'), argOf(seen2[1], '--model')], ['claude-sonnet-5-5', 'claude-opus-5-5'], 'only the test case with a design check uses the stronger model');
  });

  await test('smart routing chooses profiles by steps, preserves chains and coalesces equal profiles', async () => {
    const { routeSpec } = require('./lib/model_routing.js');
    const store = createStore(project());
    const header = [];
    const blocks = [
      'api: shop.lookup(id=2) → 200', 'db: shop.count() — Expect: 3 rows',
      'Open the page and check the heading', 'ui-check: figma 123:4 — mode: reference',
      'ui-check: figma 123:4 — mode: exact', 'Open account settings',
    ].map((step, i) => ({ n: i + 1, text: `${i + 1}. **Case**\n   - ${step}` }));
    const groups = (stateful = false) => routeSpec({ header, blocks, stateful }, store.settings(), true);
    const layout = g => g.map(s => [s.phase, s.blocks.map(b => b.n), s.visual]);
    assert.deepStrictEqual(layout(groups()), [['routine', [1, 2], false], ['run', [3, 4], true], ['uicheck', [5], true], ['run', [6], false]]);
    assert.deepStrictEqual(layout(groups(true)), [['uicheck', [1, 2, 3, 4, 5, 6], true]]);
    store.saveSettings({ models: { run: store.modelFor('uicheck') } });
    assert.equal(groups().length, 2);
    store.saveSettings({ modelRouting: 'fixed' });
    assert.equal(groups().length, 1);
  });

  await test('a reference-mode warning gets one evidence-only review and retains its verdict and usage', async () => {
    const dir = project(); const store = createStore(dir); const seen = [];
    fs.writeFileSync(path.join(dir, 'test/S1/a.md'), '## Scenarios\n1. **Compare cart**\n   - ui-check: figma 2:2 — mode: reference\n   - must: cart icon present');
    const images = ['baseline', 'actual'].map(k => `executions/execu_x/browser-sessions/run-1-ab/screenshots/s1-cart-ui-check-${k}.png`);
    const primary = fakeSpawn(seen, prompt => {
      const out = verdicts({ 1: 'warning' })(prompt);
      out.results[0].note = 'Visual uncertainty: unclear icon';
      out.results[0].screenshots = images;
      for (const image of images) fs.writeFileSync(path.join(dir, image), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wlqm5kAAAAASUVORK5CYII=', 'base64'));
      return out;
    });
    let message;
    const spawn = (bin, args) => {
      if (!args.includes('--input-format')) return primary(bin, args);
      const child = fakeSpawn(seen, { assessment: 'The baseline and actual have different cart icon shapes.' })(bin, args);
      child.stdin = new PassThrough();
      child.stdin.on('data', d => { message = JSON.parse(d); });
      return child;
    };
    const p = createPipeline({ store, spawn, prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', { mode: 'single' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    const summary = JSON.parse(fs.readFileSync(path.join(dir, 'executions/execu_x/run-summary.json')));
    const sessions = summary.run.hub.modelSessions;
    assert.deepStrictEqual(sessions.map(x => x.model), ['claude-sonnet-5-5', 'claude-opus-5-5']);
    assert.equal(argOf(seen[1], '--tools'), '');
    assert.deepStrictEqual(message.message.content.map(c => c.type), ['text', 'image', 'image']);
    assert.equal(summary.testCases[0].status, 'warning');
    assert.equal(summary.run.hub.usage.output, 400);
    assert.match(sessions[1].assessment, /cart icon/);
  });

  await test('parallel mode keeps the full-skill path (more quota, one browser per spec)', async () => {
    const dir = project();
    const store = createStore(dir);
    const seen = [];
    let prepared = false;
    const p = createPipeline({ store, spawn: fakeSpawn(seen), prepare: (...a) => { prepared = true; return fakePrepare(...a); } });
    const r = p.runSuite('S1', { mode: 'parallel' });
    await until(() => ['done', 'failed'].includes(store.getStory(r.key).stages.run.status));
    assert.strictEqual(prepared, false);
    assert.match(argOf(seen[0], '-p'), /Run the QA Pilot test suite/);
    assert.strictEqual(argOf(seen[0], '--tools'), undefined);
  });

  await test('A+C: one session per test case; verdicts live; site-wide issue reported once; the hub writes the report', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\nJira: PROJ-9\n\n## Scenarios\n1. **opens the page** [PROJ-71]\n   - Open it\n2. **adds to cart** [PROJ-72]\n   - Click Add\n3. **removes it**\n   - Click x\n');
    const store = createStore(dir);
    const seen = []; const bl = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts({ 2: 'failed' })), prepare: fakePrepare, browser: fakeBrowser(bl) });
    const r = p.runSuite('S1', { mode: 'efficient' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 3, 'three test cases → three short sessions');
    assert.deepStrictEqual(bl, ['open run-1-ab', 'reset run-1-ab https://shop.example.com', 'reset run-1-ab https://shop.example.com', 'reset run-1-ab https://shop.example.com', 'close run-1-ab'], 'one browser for the run, reset to a clean state before every test case');
    const prompt2 = argOf(seen[1], '-p');
    assert.match(prompt2, /Test case 2 of 3/);
    assert.ok(!/1\. \*\*opens the page/.test(prompt2.split('## This test case')[1]), 'a session sees only its own scenario');
    assert.match(prompt2, /Known site-wide issues, already reported — do NOT report them again: Fonts blocked on every page/, 'what one session found is known to the next');
    assert.ok(argOf(seen[0], '--json-schema'), 'verdicts come back as structured output');
    const st = store.getStory(r.key).stages.run;
    assert.deepStrictEqual([st.sessions, st.toolCalls, st.usage.cacheRead], [3, 3, 15000], 'totals over all sessions');
    assert.equal(st.usage.output, 600);
    const sum = JSON.parse(fs.readFileSync(path.join(dir, 'executions', 'execu_x', 'run-summary.json'), 'utf8'));
    assert.deepStrictEqual([sum.summary.total, sum.summary.passed, sum.summary.failed, sum.summary.notRun], [3, 2, 1, 0]);
    assert.deepStrictEqual(sum.defects.map((d) => [d.title, d.scenario]), [['Fonts blocked on every page', 'site-wide'], ['Bug in 2', '2. adds to cart']]);
    assert.strictEqual(sum.testCases[0].screenshots[0].path, 'browser-sessions/run-1-ab/screenshots/s1-x.png', 'screenshot paths are relative to the run folder');
    assert.ok(fs.readFileSync(path.join(dir, 'executions', 'execu_x', 'report.md'), 'utf8').includes('| 2 | adds to cart | FAILED |'));
    const prog = JSON.parse(fs.readFileSync(store.artifactPath(r.key, 'progress'), 'utf8')).scenarios;
    assert.deepStrictEqual(Object.values(prog).map((x) => x.status), ['passed', 'failed', 'passed'], 'live statuses were recorded by the hub');
  });

  await test('a spec marked stateful runs all its test cases in ONE session, in order', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\nstateful — run in order, in one session\n\n## Scenarios\n1. **log in**\n   - x\n2. **add to cart**\n   - y\n');
    const store = createStore(dir); const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', {});
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 1);
    assert.match(argOf(seen[0], '-p'), /Test cases 1–2 of 2 — a stateful chain/);
  });

  await test('custom collection runs only its selected scenario', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\n\n## Scenarios\n1. **first**\n   - x\n2. **second**\n   - y\n');
    savedSuites.save(dir, 'Checkout critical paths', ['test/S1/a.md#2']);
    const store = createStore(dir); const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('Checkout critical paths', { mode: 'efficient' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 1);
    const summary = JSON.parse(fs.readFileSync(path.join(dir, 'executions', 'execu_x', 'run-summary.json'), 'utf8'));
    assert.deepStrictEqual(summary.testCases.map((c) => c.name), ['2. second']);
    assert.strictEqual(summary.summary.total, 1);
  });

  await test('retry runs independent failures and complete stateful chains in a separate run', async () => {
    const dir = project();
    const spec = 'test/S1/a.md';
    const chain = 'test/S1/chain.md';
    fs.writeFileSync(path.join(dir, spec), '# Independent\n\n## Scenarios\n1. **passed earlier**\n2. **retry me**\n3. **blocked earlier**\n');
    fs.writeFileSync(path.join(dir, chain), '# Chain\nStateful: yes\n\n## Scenarios\n1. **set up**\n2. **check state**\n');
    const original = {
      testCases: [
        { spec, name: '1. passed earlier', status: 'passed' },
        { spec, name: '2. retry me', status: 'failed' },
        { spec, name: '3. blocked earlier', status: 'blocked' },
        { spec: chain, name: '1. set up', status: 'passed' },
        { spec: chain, name: '2. check state', status: 'failed' },
      ],
    };
    const originalDir = path.join(dir, 'executions', 'execu_original');
    fs.mkdirSync(originalDir, { recursive: true });
    const originalSummary = path.join(originalDir, 'run-summary.json');
    fs.writeFileSync(originalSummary, JSON.stringify(original));

    const retry = savedSuites.retryPlan(dir, original);
    assert.deepStrictEqual(retry.unresolved, []);
    assert.deepStrictEqual(retry.cases.map((r) => r.id), [`${spec}#2`, `${chain}#1`, `${chain}#2`]);
    const stale = { testCases: [{ spec, name: '2. unrelated title', status: 'failed' }] };
    assert.strictEqual(savedSuites.retryPlan(dir, stale).unresolved.length, 1);

    const store = createStore(dir); const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.retryRun('execu_original', retry.cases);
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 2);
    assert.match(argOf(seen[1], '-p'), /a stateful chain/);
    const [result] = listRuns(dir).filter((run) => run.id !== 'execu_original');
    assert.deepStrictEqual(result.cases.map((r) => r.name), ['2. retry me', '1. set up', '2. check state']);
    assert.strictEqual(result.hub.sourceRunId, 'execu_original');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(originalSummary, 'utf8')), original);
  });

  await test('run comparisons match scope, mode, and the default environment target', async () => {
    const dir = project({ uiCheck: true });
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'environments'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'project.json'), JSON.stringify({ defaultEnvironment: 'qc' }));
    const envFile = path.join(dir, 'environments', 'qc.json');
    fs.writeFileSync(envFile, JSON.stringify({ portalUrl: 'https://shop.example.com' }));
    const store = createStore(dir);
    store.saveSettings({ modelRouting: 'fixed' });
    const p = createPipeline({ store, spawn: fakeSpawn([], verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', { mode: 'single' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    const runs = listRuns(dir);
    const compare = () => comparableRuns(dir, runs, 'S1', store.settings());
    assert.deepStrictEqual(compare().single.usage, { input: 10, cacheWrite: 1000, cacheRead: 5000, output: 200, turns: 3 });
    assert.equal(runs[0].previousUsage, null);
    const root = path.join(dir, 'executions');
    fs.renameSync(path.join(root, 'execu_x'), path.join(root, 'execu_first'));
    const second = p.runSuite('S1', { mode: 'efficient' });
    await until(() => store.getStory(second.key).stages.run.status === 'done');
    const latest = listRuns(dir).find((run) => run.id === 'execu_x');
    assert.equal(latest.previousUsage.id, 'execu_first');
    assert.equal(latest.previousUsage.usage.output, 200);
    assert(latest.hub.usage.output > latest.previousUsage.usage.output);
    assert.equal(latest.hub.costUsd, undefined);
    assert(Number.isFinite(compare().single.durationMs));
    assert.strictEqual(compare().efficient, undefined);
    store.saveSettings({ modelRouting: 'smart' });
    assert.deepStrictEqual(compare(), {}, 'a routing change invalidates the settings comparison');
    store.saveSettings({ modelRouting: 'fixed' });
    fs.writeFileSync(envFile, JSON.stringify({ portalUrl: 'https://other.example.com' }));
    assert.deepStrictEqual(compare(), {});
  });

  await test('exploratory charter writes a brief and a run summary without reading the full skill', async () => {
    const dir = project(); const store = createStore(dir); const seen = [];
    fs.writeFileSync(path.join(dir, '.qa-skills.yaml'), 'language: ar\nreport_language: en\n');
    const output = { brief: 'The product page has a clear purchase path.', areas: ['Product page'], findings: [],
      notes: [{ kind: 'I', text: 'The purchase link stayed visible after reload.' }, { kind: 'R', text: 'The cart may lose data after an interrupted checkout.' }],
      questions: ['Should a guest cart persist?'], coverageGaps: ['Payment confirmation was not exercised'], createdData: ['qa-explore-cart-42'], experiments: 4,
      nextTests: ['Try an expired coupon'], limitations: ['No payment was completed'] };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, output), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runCharter({ kind: 'exploratory', charter: 'Map the product page' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 1);
    assert.match(argOf(seen[0], '-p'), /at most 12 meaningful browser actions/i);
    assert.match(argOf(seen[0], '-p'), /Exploratory testing skill — Hub web profile/);
    assert.match(argOf(seen[0], '-p'), /oracle/);
    assert.match(argOf(seen[0], '-p'), /Write report fields in en; use ar when addressing the user/);
    const schema = JSON.parse(argOf(seen[0], '--json-schema'));
    for (const field of ['notes', 'questions', 'coverageGaps', 'createdData', 'experiments']) assert.ok(schema.required.includes(field));
    assert.doesNotMatch(argOf(seen[0], '-p'), /test-execution\/SKILL\.md/);
    const report = fs.readFileSync(path.join(dir, r.runDir, 'exploration.md'), 'utf8');
    assert.match(report, /Product page/);
    assert.match(report, /\(I\) The purchase link stayed visible/);
    assert.match(report, /\(R\) The cart may lose data/);
    assert.match(report, /Should a guest cart persist/);
    assert.match(report, /Payment confirmation was not exercised/);
    assert.match(report, /qa-explore-cart-42/);
    assert.match(report, /Experiments: 4/);
    const summary = JSON.parse(fs.readFileSync(path.join(dir, r.runDir, 'run-summary.json'), 'utf8'));
    assert.strictEqual(summary.summary.total, 1);
    assert.strictEqual(summary.summary.passed, 1);
    assert.strictEqual(summary.run.hub.charterKind, 'exploratory');
    assert.strictEqual(summary.run.hub.charterScope, 'focused');
    assert.strictEqual(fs.existsSync(path.join(dir, r.runDir, 'platform-brief.md')), false);
  });

  await test('blank exploration discovers an undocumented platform and writes a starter brief', async () => {
    const dir = project(); const store = createStore(dir); const seen = [];
    const output = { brief: 'A product catalog and guest cart are visible.', areas: ['Catalog', 'Cart'], findings: [],
      notes: [{ kind: 'I', text: 'Guest cart remained visible after navigation.' }], questions: ['Does checkout require an account?'],
      coverageGaps: ['Checkout was not reached'], createdData: [], experiments: 3, nextTests: ['Test cart persistence after reload'], limitations: ['No account was supplied'],
      platformBrief: { overview: 'The site presents products and a guest cart.', roles: ['Guest'], mainAreas: [
        { name: 'Catalog', url: 'https://shop.example.com/products', observedPurpose: 'Browse products' },
        { name: 'Cart', url: 'https://shop.example.com/cart', observedPurpose: 'Review selected items' },
      ], journeys: [{ name: 'Browse to cart', stepsObserved: ['Open catalog', 'Select product', 'Open cart'], observedResult: 'Selected item appeared in cart' }], unknowns: ['Account-only features were not visited'] } };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, output), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runCharter({ kind: 'exploratory', charter: '' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    const prompt = argOf(seen[0], '-p');
    assert.match(prompt, /first-pass discovery of an undocumented platform/);
    assert.match(prompt, /12-action limit/);
    assert.ok(JSON.parse(argOf(seen[0], '--json-schema')).required.includes('platformBrief'));
    const brief = fs.readFileSync(path.join(dir, r.runDir, 'platform-brief.md'), 'utf8');
    for (const expected of ['Starter platform brief', 'Guest', 'Catalog', 'Browse to cart', 'Checkout was not reached', 'Account-only features were not visited']) assert.match(brief, new RegExp(expected));
    const summary = JSON.parse(fs.readFileSync(path.join(dir, r.runDir, 'run-summary.json'), 'utf8'));
    assert.strictEqual(summary.run.hub.charterScope, 'discovery');
    assert.strictEqual(summary.summary.passed, 1);
    assert.strictEqual(store.readArtifact(r.key, 'charter').scope, 'discovery');
  });

  await test('exploration keeps unverified observations as risks, not defects', async () => {
    const dir = project(); const store = createStore(dir); const seen = [];
    const evidence = 'executions/execu_x/browser-sessions/run-1-ab/screenshots/confirmed.png';
    fs.mkdirSync(path.dirname(path.join(dir, evidence)), { recursive: true });
    fs.writeFileSync(path.join(dir, evidence), 'evidence fixture');
    const base = { severity: 'High', steps: ['Open checkout'], expected: 'Order completes', actual: 'HTTP 500' };
    const output = { brief: 'Checkout exploration', areas: ['Checkout'], findings: [
      { ...base, title: 'Server error', oracle: 'Unambiguous HTTP 500', reproduced: true, evidence: [evidence] },
      { ...base, title: 'Possible lost cart', oracle: '', reproduced: false, evidence: [] },
    ], notes: [], questions: [], coverageGaps: [], createdData: [], experiments: 3, nextTests: [], limitations: [] };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, output), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runCharter({ kind: 'exploratory', charter: 'Probe checkout' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    const summary = JSON.parse(fs.readFileSync(path.join(dir, r.runDir, 'run-summary.json'), 'utf8'));
    assert.deepStrictEqual(summary.defects.map((x) => x.title), ['Server error']);
    const report = fs.readFileSync(path.join(dir, r.runDir, 'exploration.md'), 'utf8');
    assert.match(report, /Unconfirmed: Possible lost cart/);
    assert.match(report, /Oracle: Unambiguous HTTP 500/);
    assert.ok(!seen[0].includes('--disallowedTools') || !argOf(seen[0], '--disallowedTools').includes('Read(./executions/**/*.png)'));
  });

  await test('ad hoc follow-up focuses on failed cases and omits passed cases', async () => {
    const dir = project(); const store = createStore(dir); const seen = [];
    const source = path.join(dir, 'executions', 'execu_previous');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'run-summary.json'), JSON.stringify({ testCases: [
      { name: '1. passed path', status: 'passed' }, { name: '2. uncertain checkout', status: 'failed', steps: [{ note: 'server returned 500' }] },
    ] }));
    const output = { brief: 'Checkout failed again.', areas: ['Checkout'], findings: [{ title: 'Checkout fails', severity: 'High', steps: ['Open checkout'], expected: 'Order completes', actual: 'HTTP 500', evidence: [] }], nextTests: [], limitations: [] };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, output), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runCharter({ kind: 'ad-hoc', sourceRunId: 'execu_previous', charter: 'Probe checkout errors' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, r.runDir, 'run-summary.json'), 'utf8')).summary.failed, 1);
    assert.match(argOf(seen[0], '-p'), /uncertain checkout/);
    assert.doesNotMatch(argOf(seen[0], '-p'), /passed path/);
    assert.doesNotMatch(argOf(seen[0], '-p'), /Exploratory testing skill — Hub web profile/);
    const summary = JSON.parse(fs.readFileSync(path.join(dir, r.runDir, 'run-summary.json'), 'utf8'));
    assert.strictEqual(summary.defects[0].title, 'Checkout fails');
  });

  await test('budget: the run stops between test cases when the total budget is spent; the rest are "not run"', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\n\n## Scenarios\n1. **a**\n   - x\n2. **b**\n   - y\n3. **c**\n   - z\n');
    const store = createStore(dir);
    store.saveSettings({ maxBudgetUsd: 0.06 });
    const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', { mode: 'efficient' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    const sum = JSON.parse(fs.readFileSync(path.join(dir, 'executions', 'execu_x', 'run-summary.json'), 'utf8'));
    assert.strictEqual(seen.length, 1, 'after $0.01 only $0.05 is left — below the per-case floor, so it stops');
    assert.deepStrictEqual([sum.summary.passed, sum.summary.notRun], [1, 2]);
    assert.match(store.getStory(r.key).stages.run.error, /budget/);
  });

  await test('a sign-in failure stops the run instead of failing every remaining test case', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\n\n## Scenarios\n1. **a**\n   - x\n2. **b**\n   - y\n');
    const store = createStore(dir); const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, { __error: 'Failed to authenticate. API Error: 401 {"error":"Insufficient balance"}' }), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', { mode: 'efficient' });
    await until(() => ['done', 'failed'].includes(store.getStory(r.key).stages.run.status));
    assert.strictEqual(seen.length, 1);
    assert.match(store.getStory(r.key).stages.run.error, /Claude could not sign in/);
  });

  await test('cancel stops between test cases', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\n\n## Scenarios\n1. **a**\n   - x\n2. **b**\n   - y\n3. **c**\n   - z\n');
    const store = createStore(dir); const seen = [];
    let p;
    const slow = (bin, args) => { const c = fakeSpawn(seen, verdicts())(bin, args); if (seen.length === 1) setImmediate(() => p.cancel(store.listStories()[0].key)); return c; };
    p = createPipeline({ store, spawn: slow, prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', { mode: 'efficient' });
    await until(() => ['done', 'failed'].includes(store.getStory(r.key).stages.run.status));
    assert.ok(seen.length <= 2, `stopped early (${seen.length} sessions)`);
    assert.match(store.getStory(r.key).stages.run.error || '', /cancelled/);
  });

  await test('cost fixes: short system prompt, no skills/MCP, no reading snapshots or screenshots, finder in the card', async () => {
    const dir = project();
    const store = createStore(dir); const seen = [];
    const p = createPipeline({ store, spawn: fakeSpawn(seen, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r = p.runSuite('S1', {});
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(store.getStory(r.key).stages.run.mode, 'single', 'the default run mode is one session per spec (measured best)');
    const a = seen[0];
    assert.match(argOf(a, '--system-prompt'), /QA Pilot's test runner/);
    assert.ok(a.includes('--strict-mcp-config') && a.includes('--disable-slash-commands'));
    const dis = a.slice(a.indexOf('--disallowedTools') + 1);
    assert.ok(dis.includes('Read(./executions/**/*.yml)') && dis.includes('Read(./executions/**/*.png)'), 'snapshots and screenshots cannot be read');
    const card = argOf(a, '-p');
    assert.match(card, /scripts\/hub\/find\.js/);
    assert.match(card, /NEVER Read, cat or Grep a snapshot file/);
    assert.match(card, /Refs that start with f/);
    assert.match(card, /take a new snapshot, find the element again with find\.js, act once more/);
    assert.match(card, /The hub has reset the browser/);
    // a design-check session may look at images
    const dir2 = project({ uiCheck: true }); const st2 = createStore(dir2); const seen2 = [];
    const p2 = createPipeline({ store: st2, spawn: fakeSpawn(seen2, verdicts()), prepare: fakePrepare, browser: fakeBrowser([]) });
    const r2 = p2.runSuite('S1', { mode: 'efficient' });
    await until(() => st2.getStory(r2.key).stages.run.status === 'done');
    assert.ok(!seen2[1].includes('Read(./executions/**/*.png)'), 'design checks can still open images');
    // reasoning stages get the short no-tools prompt too
    store.createStory('PROJ-9'); store.writeArtifact('PROJ-9', 'context', { story: { id: 'PROJ-9' } }); store.setStage('PROJ-9', 'context', { status: 'done' });
    const seen3 = [];
    const p3 = createPipeline({ store, spawn: fakeSpawn(seen3, { summary: 's', acceptanceCriteria: [], gaps: [{ id: 'G1', category: 'states', missing: 'm', risk: 'Low', question: 'q?', options: [] }] }) });
    p3.gaps('PROJ-9');
    await until(() => store.getStory('PROJ-9').stages.gaps.status === 'done');
    assert.match(argOf(seen3[0], '--system-prompt'), /you have no tools/);
  });

  await test('single mode: one session per spec, one handoff records a verdict and prepares the next independent case', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'test', 'S1', 'a.md'), '# Spec\nTarget: https://t.example\n\n## Scenarios\n1. **a**\n   - x\n2. **b**\n   - y\n3. **c**\n   - z\n');
    const store = createStore(dir); const seen = []; const bl = [];
    const returnVerdicts = (prompt) => {
      const key = store.listStories()[0].key;
      const start = Date.now() - 5000;
      const stamp = offset => new Date(start + offset).toISOString();
      store.writeArtifact(key, 'progress', { scenarios: {
        'test/S1/a.md#1': { status: 'passed', startedAt: stamp(0), endedAt: stamp(1200) },
        'test/S1/a.md#2': { status: 'passed', startedAt: stamp(1500), endedAt: stamp(4000) },
        'test/S1/a.md#3': { status: 'running', startedAt: stamp(4100) },
      } });
      return verdicts()(prompt);
    };
    const p = createPipeline({ store, spawn: fakeSpawn(seen, returnVerdicts), prepare: fakePrepare, browser: fakeBrowser(bl) });
    const r = p.runSuite('S1', { mode: 'single' });
    await until(() => store.getStory(r.key).stages.run.status === 'done');
    assert.strictEqual(seen.length, 1);
    const card = argOf(seen[0], '-p');
    assert.match(card, /Test cases 1–3 of 3 — independent/);
    assert.match(card, /advance\.js" "executions\/execu_x\/case-group-1.json"/);
    assert.doesNotMatch(card, /progress\.js|cookie-clear|localstorage-clear/);
    assert.deepStrictEqual(bl, ['open run-1-ab', 'reset run-1-ab https://t.example', 'close run-1-ab'], 'the spec\'s own Target: wins over the environment address');
    const summary = JSON.parse(fs.readFileSync(path.join(dir, 'executions/execu_x/run-summary.json'), 'utf8'));
    assert.deepStrictEqual(summary.testCases.slice(0, 2).map(c => c.durationMs), [1200, 2500]);
    assert.equal(summary.summary.passed, 3);
    assert.strictEqual(store.getStory(r.key).stages.run.mode, 'single');
  });

  await test('case handoff retries a failed reset, preserves timing, and never clears a stateful chain', async () => {
    const dir = project();
    const runDir = 'executions/execu_x';
    const spec = 'test/S1/a.md';
    const store = createStore(dir);
    const key = store.createStory('SUITE-1').key;
    store.writeArtifact(key, 'live', { runDir });
    const progressFile = path.relative(dir, store.artifactPath(key, 'progress'));
    const startedAt = '2026-01-01T00:00:00Z';
    store.writeArtifact(key, 'progress', { scenarios: { [spec + '#1']: { status: 'running', startedAt } } });
    fs.mkdirSync(path.join(dir, runDir), { recursive: true });
    const plan = { spec, progressFile, cases: [1, 3, 5], chain: false, session: 'run-x', startUrl: 'https://example.test' };
    const planFile = runDir + '/case-group-1.json';
    const save = () => fs.writeFileSync(path.join(dir, planFile), JSON.stringify(plan));
    save();
    let resets = 0;
    const go = (n, reset) => require('./advance.js').advance([planFile, n, 'passed', 'OK'], { cwd: dir, reset });
    const rows = () => store.readArtifact(key, 'progress').scenarios;
    await assert.rejects(go(3), /has not started/);
    await assert.rejects(go(1, async () => { throw new Error('offline'); }), /offline/);
    const end = rows()[spec + '#1'].endedAt;
    assert.equal(rows()[spec + '#3'], undefined);
    const reset = async () => { resets++; };
    await go(1, reset);
    await go(1, reset);
    assert.equal(rows()[spec + '#1'].endedAt, end);
    assert.equal(rows()[spec + '#3'].status, 'running');
    plan.chain = true;
    save();
    await go(3, reset);
    assert.equal(resets, 1);
    assert.equal(rows()[spec + '#5'].status, 'running');
  });

  await test('find.js: short lines with refs, clickable ancestors, frames; nothing found exits 1', async () => {
    const { find, run } = require('./find.js');
    const snap = ['- generic [ref=e1]:', '  - link " Home" [ref=e14] [cursor=pointer]:', '    - /url: /', '    - text: Home', '  - generic [ref=f11e44]: Proceed To Checkout',
      '  - generic [ref=e20] [cursor=pointer]:', '    - generic [ref=e21]:', '      - text: Add to cart', '  - textbox "Your Name" [ref=e30]'].join('\n');
    assert.deepStrictEqual(find(snap, 'home'), ['e14    link " Home"  [clickable]']);
    assert.deepStrictEqual(find(snap, 'checkout'), ['f11e44 generic "Proceed To Checkout"  [in a frame]']);
    assert.match(find(snap, 'add to cart')[0], /^e20 .*\[clickable\]/, 'a text line resolves to its clickable ancestor');
    assert.match(find(snap, 'your name')[0], /^e30\s+textbox "Your Name"/);
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-find-')), 's.yml'); fs.writeFileSync(f, snap);
    assert.deepStrictEqual([run([f, 'nothing-here']).code, /no element/.test(run([f, 'nothing-here']).out)], [0, true], 'no match is a hint, not an error');
    assert.match(find(snap, 'textbox')[0], /^e30 /, 'an element type works as a query');
    assert.strictEqual(run([]).code, 2);
    const big = Array.from({ length: 50 }, (_, i) => `- link "Item ${i}" [ref=e${i}] [cursor=pointer]`).join('\n');
    assert.strictEqual(find(big, 'item').length, 10, 'never more than --max lines');
  });

  console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
  process.exitCode = failures.length ? 1 : 0;
})();
