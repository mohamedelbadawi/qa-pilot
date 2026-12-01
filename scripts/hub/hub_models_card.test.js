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
const { createPipeline } = require('./lib/stages.js');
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
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => {};
    setImmediate(() => {
      c.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RUN_DIR=executions/execu_x', total_cost_usd: 0.01, structured_output: structured })}\n`);
      c.stdout.end(); setImmediate(() => c.emit('close', 0));
    });
    return c;
  };
}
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

    const r1 = p.runSuite('S1', { mode: 'efficient' });
    await until(() => store.getStory(r1.key).stages.run.status === 'done');
    const runArgs = seen[1];
    assert.deepStrictEqual([argOf(runArgs, '--model'), argOf(runArgs, '--effort')], ['claude-sonnet-5-5', 'medium']);
    assert.strictEqual(argOf(runArgs, '--tools'), 'Bash,Read,Write,Edit,Grep,Glob', 'card runs get a small tool set');
    assert.match(argOf(runArgs, '-p'), /Browser session: `run-1-ab`/, 'the card carries the hub-prepared session');
    assert.strictEqual(store.getStory(r1.key).stages.run.runDir, 'executions/execu_x');

    const dir2 = project({ uiCheck: true });
    const store2 = createStore(dir2);
    const seen2 = [];
    const p2 = createPipeline({ store: store2, spawn: fakeSpawn(seen2), prepare: fakePrepare });
    const r2 = p2.runSuite('S1', {});
    await until(() => store2.getStory(r2.key).stages.run.status === 'done');
    assert.deepStrictEqual([argOf(seen2[0], '--model'), argOf(seen2[0], '--effort')], ['claude-opus-5-5', 'high'], 'design checks need the stronger model');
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

  console.log(`\n${failures.length ? `${failures.length} FAILED, ` : ''}${passed} passed`);
  process.exitCode = failures.length ? 1 : 0;
})();
