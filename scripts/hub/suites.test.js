'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const suites = require('./lib/suites.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-suites-'));
try {
  fs.mkdirSync(path.join(root, 'test', 'checkout'), { recursive: true });
  fs.writeFileSync(path.join(root, 'test', 'checkout', 'flow.md'), '# Checkout\n\n## Scenarios\n1. **Buyer pays**\n2. **Buyer sees receipt**\n');
  const rows = suites.catalog(root);
  assert.deepEqual(rows.map((r) => r.id), ['test/checkout/flow.md#1', 'test/checkout/flow.md#2']);
  suites.save(root, 'smoke', [rows[0].id]);
  suites.save(root, 'regression', [rows[0].id, rows[1].id]);
  assert.deepEqual(suites.read(root).smoke, [rows[0].id]);
  assert.deepEqual([...suites.selection(root, 'regression').get('test/checkout/flow.md')], [1, 2]);
  assert.throws(() => suites.save(root, 'smoke', ['test/checkout/flow.md#9']), /unknown scenario/);
  assert.deepEqual(suites.read(root).smoke, [rows[0].id], 'invalid save leaves the previous selection intact');
  fs.writeFileSync(path.join(root, 'test', 'checkout', 'flow.md'), '# Checkout\nStateful: yes\n\n## Scenarios\n1. **Buyer pays**\n2. **Buyer sees receipt**\n');
  assert.throws(() => suites.selection(root, 'smoke'), /must be selected as a whole/, 'spec changes after suite save are checked again');
  assert.throws(() => suites.save(root, 'smoke', [rows[0].id]), /must be selected as a whole/);
  suites.save(root, 'smoke', rows.map((r) => r.id));
  assert.deepEqual(suites.read(root).smoke, rows.map((r) => r.id));
  console.log('named suite selection checks passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
