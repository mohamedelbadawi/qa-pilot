'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createStore } = require('./lib/store.js');
const { createPipeline } = require('./lib/stages.js');
const { buildSpec } = require('../../skills/story-to-test/scripts/cases_to_spec.js');
const { buildStepsAdf } = require('../../skills/test-design/scripts/create-cases.js');
const { buildReproAdf } = require('../../skills/bug-report-azure/scripts/create-bug.js');

test('manual story is Jira-free and produces parser-compatible spec', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentex-manual-'));
  const store = createStore(root);
  const pipeline = createPipeline({ store, spawn: () => { throw new Error('Claude should not run'); } });
  const story = pipeline.addManualStory({ key: 'MANUAL-TEMPLATES', title: 'Manual flow', description: 'Brief', acceptanceCriteria: ['It works'] });
  assert.equal(story.manual, true);
  assert.equal(story.stages.context.status, 'done');
  assert.equal(story.stages.gaps.status, 'pending');
  const spec = buildSpec({ storyId: story.key, manual: true, layout: { title: 'Custom checks', includeCovers: false }, cases: [{ title: 'User || flow || works', covers: ['AC1'], steps: [{ type: 'validate', text: 'review result', expected: 'visible' }] }] });
  assert.match(spec, /^## Scenarios/m);
  assert.match(spec, /Display title: Custom checks/);
  assert.doesNotMatch(spec, /^Jira:/m);
  assert.doesNotMatch(spec, /covers:/);
});

test('custom headings and order reach Jira case and bug descriptions', () => {
  const caseAdf = buildStepsAdf([{ type: 'action', text: 'click' }, { type: 'validate', text: 'read count', expected: 'two items' }], { order: ['expected', 'steps'], expectedHeading: 'Oracle', stepsHeading: 'How to run' });
  const caseText = JSON.stringify(caseAdf);
  assert.match(caseText, /Step 2: two items/);
  assert.ok(caseText.indexOf('Oracle') < caseText.indexOf('How to run'));
  const bugAdf = buildReproAdf({ summary: 'S', steps: ['one'], expected: 'E', actual: 'A', testConfig: 'C', layout: { order: ['actual', 'summary'], includeSteps: false, includeExpected: false, includeTestConfig: false, actualHeading: 'Observed', summaryHeading: 'Overview' } });
  const bugText = JSON.stringify(bugAdf);
  assert.ok(bugText.indexOf('Observed') < bugText.indexOf('Overview'));
  assert.doesNotMatch(bugText, /Expected Result/);
});

test('report layout cannot move an assertion past the action it verifies', () => {
  const steps = [
    { type: 'action', text: 'Open cart' },
    { type: 'validate', text: 'Check initial count', expected: '0' },
    { type: 'action', text: 'Add an item' },
    { type: 'validate', text: 'Check updated count', expected: '1' },
  ];
  const generated = buildSpec({ storyId: 'SHOP-3', cases: [{ title: 'Cart updates', steps }],
    layout: { order: ['expected', 'steps'], expectedHeading: 'Business outcome' } });
  assert.match(generated, /Open cart[\s\S]*Check initial count[\s\S]*Add an item[\s\S]*Check updated count/);
});
