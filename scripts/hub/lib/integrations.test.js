'use strict';

const assert = require('node:assert');
const test = require('node:test');
const integrations = require('./integrations.js');

test('figma preview lists frames without retaining the document', () => {
  const preview = integrations.preview('figma', { name: 'Checkout', document: { children: [{ type: 'FRAME', id: 'f1', name: 'Payment' }] } });
  assert.deepStrictEqual(preview.selections.map((node) => node.id), ['f1']);
  assert.equal(Object.hasOwn(preview, 'document'), false);
});

test('Figma URL preview keeps a real frame link and node id', () => {
  const preview = integrations.preview('figma-url', 'https://www.figma.com/design/file/Checkout?node-id=12-34');
  assert.equal(preview.url, 'https://www.figma.com/design/file/Checkout?node-id=12-34');
  assert.equal(preview.selections[0].id, '12-34');
  assert.throws(() => integrations.preview('figma-url', 'http://figma.com/design/file?node-id=1-2'), /HTTPS/);
});

test('OpenAPI preview reuses the operation model', () => {
  const preview = integrations.preview('openapi', { openapi: '3.0.0', info: { title: 'Orders' }, paths: { '/orders': { get: { operationId: 'listOrders', responses: { 200: { description: 'ok' } } } } } });
  assert.equal(preview.selections[0].operationId, 'listOrders');
  assert.equal(preview.selections[0].method, 'GET');
});

test('Postman preview redacts URL query and header values and reports variables', () => {
  const preview = integrations.preview('postman', { info: { name: 'Private' }, item: [{ name: 'Login', request: { method: 'POST', url: 'https://u:p@example.test/login?token=secret&x={{id}}', header: [{ key: 'Authorization', value: 'Bearer secret' }] } }] });
  const request = preview.selections[0];
  assert.match(request.url, /redacted/);
  assert.doesNotMatch(request.url, /secret|u:p/);
  assert.equal(request.headers[0].value, '[redacted]');
  assert.deepStrictEqual(preview.unresolved, ['variable {{id}} is unresolved']);
});

test('Postman URL objects are supported and selected unresolved variables stay scoped', () => {
  const preview = integrations.preview('postman', { info: { name: 'C' }, item: [{ name: 'A', request: { method: 'GET', url: { protocol: 'https', host: ['example.test'], path: ['a'], raw: 'https://example.test/a#secret' } } }, { name: 'B', request: { method: 'GET', url: 'https://example.test/b?x={{b}}' } }] });
  assert.match(preview.selections[0].url, /redacted/);
  const saved = integrations.save('postman', preview, ['request-1']);
  assert.deepStrictEqual(saved.unresolved, []);
  assert.throws(() => integrations.save('postman', preview, ['unknown']), /not in the preview/);
});

test('save requires selected ids and stores only selected metadata', () => {
  const preview = integrations.preview('postman', { info: { name: 'C' }, item: [{ name: 'A', request: { method: 'GET', url: 'https://example.test/a' } }, { name: 'B', request: { method: 'GET', url: 'https://example.test/b' } }] });
  const saved = integrations.save('postman', preview, ['request-2']);
  assert.deepStrictEqual(saved.selections.map((request) => request.name), ['B']);
  assert.throws(() => integrations.save('postman', preview, []), /select at least one/);
});
