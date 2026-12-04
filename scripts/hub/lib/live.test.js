'use strict';

const assert = require('node:assert');
const { recordedScenario } = require('./live.js');

const rows = [
  { id: 'test/PROJ-9/PROJ-9.md#1', spec: 'test/PROJ-9/PROJ-9.md', n: 1, name: 'A second path' },
  { id: 'test/PROJ-9/PROJ-9.md#2', spec: 'test/PROJ-9/PROJ-9.md', n: 2, name: 'A first path' },
];

assert.strictEqual(
  recordedScenario(rows, { spec: rows[0].spec, name: '1. A first path' }).id,
  rows[1].id,
  'reordered cases should map by their unchanged title, not their old number',
);
assert.strictEqual(
  recordedScenario(rows, { spec: rows[0].spec, name: '1. Missing path' }),
  null,
  'renamed cases must not be guessed from a reused scenario number',
);
console.log('live scenario mapping: ok');
