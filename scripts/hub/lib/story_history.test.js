'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { historyFor } = require('./story_history.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-history-'));
fs.mkdirSync(path.join(root, 'test', 'mixed'), { recursive: true });
fs.writeFileSync(path.join(root, 'test', 'mixed', 'story.md'), 'Story: PROJ-9\n## Scenarios\n1. **one**\n');
fs.writeFileSync(path.join(root, 'test', 'mixed', 'other.md'), 'Story: PROJ-10\n## Scenarios\n1. **other**\n');
const runs = [{ id: 'execu_direct', hub: { storyKey: 'PROJ-9' }, cases: [{ name: 'one', spec: 'test/mixed/story.md', status: 'failed' }], defects: [{ id: 1, title: 'broken', spec: 'test/mixed/story.md' }] },
  { id: 'execu_mixed', cases: [{ name: 'one', spec: 'test/mixed/story.md', status: 'passed' }, { name: 'other', spec: 'test/mixed/other.md', status: 'failed' }], defects: [{ id: 2, title: 'scoped', spec: 'test/mixed/story.md' }, { id: 3, title: 'leak', spec: 'test/mixed/other.md' }, { id: 4, title: 'unknown' }] }];
const history = historyFor(root, 'PROJ-9', runs, () => [{ defectKey: '2', key: 'BUG-2', url: 'https://jira.example/BUG-2' }]);
assert.deepStrictEqual(history.map((run) => run.id), ['execu_direct', 'execu_mixed']);
assert.deepStrictEqual(history[1].cases.map((testCase) => testCase.name), ['one']);
assert.deepStrictEqual(history[1].defects.map((defect) => defect.title), ['scoped']);
assert.strictEqual(history[1].defects[0].filed.url, 'https://jira.example/BUG-2');
console.log('story history scoping: ok');
