'use strict';
const assert = require('node:assert/strict');
const { recommend } = require('./lib/triage.js');

const developers = { frontend: 'front@example.test', backend: 'back@example.test' };
assert.deepEqual(recommend({ title: 'Checkout API returned HTTP 500' }, developers), {
  layer: 'backend', confidence: 'high', reason: 'The finding reports a server or API failure.', assignee: developers.backend,
});
assert.equal(recommend({ title: 'Modal text overlaps button' }, developers).assignee, developers.frontend);
const unknown = recommend({ title: 'Checkout does not finish' }, developers);
assert.equal(unknown.layer, 'unknown');
assert.equal(unknown.assignee, '');
console.log('owner recommendations passed');
