'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('./store.js');
const { createPipeline } = require('./stages.js');
const suites = require('./suites.js');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-collection-'));
  const store = createStore(root);
  store.createStory('PROJ-9', { title: 'Review' });
  store.writeArtifact('PROJ-9', 'cases', { cases: [1, 2, 3].map((id) => ({ id, title: `Persona || path ${id}`, priority: 'High', covers: [], steps: [{ type: 'validate', text: 'Submit', expected: 'Saved' }] })) });
  store.setStage('PROJ-9', 'cases', { status: 'done' });
  fs.mkdirSync(path.join(root, 'test', 'PROJ-9'), { recursive: true });
  fs.writeFileSync(path.join(root, 'test', 'PROJ-9', 'PROJ-9.md'), 'Target: https://shop.example\nenv: qc\nJira: PROJ-9\n\n## Scenarios\n1. **path 1**\n2. **path 2**\n3. **path 3** [PROJ-33]\n');
  const pipeline = createPipeline({ store });
  const first = await pipeline.createCollection('PROJ-9', 'Only third', [3]);
  assert.strictEqual(first['Only third'].length, 1);
  const savedSpec = first['Only third'][0].split('#')[0];
  const canonical = fs.readFileSync(path.join(root, savedSpec), 'utf8');
  assert.match(canonical, /path 3/);
  assert.match(canonical, /PROJ-33/);
  assert.match(canonical, /Target: https:\/\/shop\.example/);
  assert.doesNotMatch(first['Only third'][0], /#1|#2$/);
  await pipeline.createCollection('PROJ-9', 'Only first', [1]);
  assert.deepStrictEqual(suites.read(root)['Only third'], first['Only third']);
  await assert.rejects(() => pipeline.createCollection('PROJ-9', 'Only third', [2]), /already exists/);
  assert.deepStrictEqual(Object.keys(suites.read(root)).sort(), ['Only first', 'Only third']);
  console.log('collection pipeline: ok');
})().catch((error) => { console.error(error); process.exitCode = 1; });
