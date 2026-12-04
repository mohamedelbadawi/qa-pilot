'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createStore } = require('./store.js');

test('template settings validate complete unique orders and preserve other settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentex-layout-'));
  const store = createStore(root);
  store.saveSettings({ targetUrl: 'https://app.example', runMode: 'efficient' });
  assert.throws(() => store.saveSettings({ bugReportLayout: { order: ['summary', 'summary'] } }), /each section exactly once/);
  assert.throws(() => store.saveSettings({ testCaseLayout: { order: ['steps'] } }), /each section exactly once/);
  const saved = store.saveSettings({ testCaseLayout: { title: 'Checks', order: ['expected', 'steps'], includePriority: false }, bugReportLayout: { order: ['actual', 'summary', 'steps', 'expected', 'testConfig'] } });
  assert.deepStrictEqual(saved.testCaseLayout.order, ['expected', 'steps']);
  assert.equal(saved.testCaseLayout.includePriority, false);
  assert.deepStrictEqual(saved.bugReportLayout.order, ['actual', 'summary', 'steps', 'expected', 'testConfig']);
  assert.equal(saved.targetUrl, 'https://app.example');
  assert.equal(saved.runMode, 'efficient');
});
