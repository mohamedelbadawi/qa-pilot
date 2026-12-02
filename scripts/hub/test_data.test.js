'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const data = require('./lib/test_data.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pilot-data-'));
try {
  data.save(root, 'project', '', { name: 'buyer', values: { email: 'qa@example.test', password: { envSecret: 'BUYER_PASSWORD' } } });
  data.save(root, 'story', 'QA-9', { name: 'buyer', values: { email: 'specific@example.test' } });
  assert.equal(data.forStory(root, 'QA-9')[0].values.email, 'specific@example.test');
  assert.equal(data.forStory(root, 'QA-10')[0].values.email, 'qa@example.test');
  assert.equal(data.relevant(root, 'QA-9', 'Log in as buyer').length, 1);
  assert.equal(data.relevant(root, 'QA-9', 'No fixture named').length, 0);
  assert.throws(() => data.save(root, 'project', '', { name: 'unsafe', values: { password: 'plaintext' } }), /envSecret/);
  data.remove(root, 'story', 'QA-9', 'buyer');
  assert.equal(data.forStory(root, 'QA-9')[0].values.email, 'qa@example.test');
  console.log('scoped test data checks passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
