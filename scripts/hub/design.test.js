'use strict';
const assert = require('node:assert/strict');
const prompts = require('./lib/prompts.js');
const { coverageReport } = require('./lib/stages.js');

const brief = prompts.designBrief({
  story: 'QA-1',
  context: { story: { id: 'QA-1', title: 'Checkout', description: 'Pay for an order', links: ['https://example.test/design'] }, epic: { title: 'Sales' } },
  gaps: { summary: 'Ready after clarification', acceptanceCriteria: ['Order is paid', 'Receipt appears'], gaps: [{ id: 'G1', question: 'Which currency?', options: ['USD', 'EUR'] }, { id: 'G2', question: 'What about refunds?' }] },
  answers: [{ id: 'G1', answer: 'USD' }, { id: 'G2', skipped: true }],
  integration: [{ kind: 'api', ref: 'orders.get', params: ['id'], description: 'a long description' }],
});
assert.deepEqual(brief.acceptanceCriteria, ['Order is paid', 'Receipt appears']);
assert.equal(brief.clarifications[0].answer, 'USD');
assert.equal(brief.clarifications[1].answer, null);
assert.ok(!prompts.casesPrompt({ brief }).includes('a long description'));
const quality = coverageReport(brief, [
  { id: 1, title: 'Pay', covers: ['AC1', 'G1'], steps: [{ type: 'validate', expected: 'paid' }] },
  { id: 2, title: 'pay', covers: ['UNKNOWN'], steps: [{ type: 'action', text: 'open' }] },
]);
assert.deepEqual(quality.uncovered, ['AC2']);
assert.deepEqual(quality.unknownReferences, ['UNKNOWN']);
assert.deepEqual(quality.duplicateTitles, ['pay']);
assert.deepEqual(quality.casesWithoutChecks, [2]);
console.log('design brief and coverage checks passed');
