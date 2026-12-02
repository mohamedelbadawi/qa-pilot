'use strict';
const fs = require('node:fs');
const path = require('node:path');

const fileFor = (root) => path.join(root, 'test', 'data.json');
const fail = (message) => { const e = new Error(message); e.status = 400; return e; };
const KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const NAME = /^[a-z][a-z0-9_-]{1,49}$/;

function read(root) {
  try {
    const v = JSON.parse(fs.readFileSync(fileFor(root), 'utf8'));
    const safe = (list) => (Array.isArray(list) ? list : []).flatMap((item) => { try { return [validate(item)]; } catch { return []; } });
    const stories = {};
    for (const [key, list] of Object.entries(v.stories || {})) if (KEY.test(key)) stories[key] = safe(list);
    return { project: safe(v.project), stories };
  } catch { return { project: [], stories: {} }; }
}

function validate(fixture) {
  if (!fixture || !NAME.test(String(fixture.name || ''))) throw fail('data name must use lowercase letters, digits, - or _');
  if (!fixture.values || typeof fixture.values !== 'object' || Array.isArray(fixture.values)) throw fail('data values must be an object');
  const walk = (v, key = '') => {
    if (v && typeof v === 'object') {
      if (Object.hasOwn(v, 'envSecret')) {
        if (Object.keys(v).length !== 1 || !/^[A-Z][A-Z0-9_]*$/.test(v.envSecret)) throw fail('envSecret must name one environment variable');
      } else for (const [k, x] of Object.entries(v)) walk(x, k);
    } else if (typeof v === 'string' && /password|secret|token|api.?key/i.test(key)) throw fail(`${key} must use an envSecret reference`);
  };
  walk(fixture.values);
  return { name: fixture.name, description: String(fixture.description || '').slice(0, 300), values: fixture.values };
}

function save(root, scope, storyKey, fixture) {
  if (!['project', 'story'].includes(scope)) throw fail('scope must be project or story');
  if (scope === 'story' && !KEY.test(String(storyKey || ''))) throw fail('story key must look like PROJ-123');
  const item = validate(fixture);
  const data = read(root);
  const list = scope === 'project' ? data.project : (data.stories[storyKey] ||= []);
  const at = list.findIndex((x) => x.name === item.name);
  if (at < 0) list.push(item); else list[at] = item;
  fs.mkdirSync(path.dirname(fileFor(root)), { recursive: true });
  const tmp = `${fileFor(root)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, fileFor(root));
  return data;
}

function remove(root, scope, storyKey, name) {
  if (!['project', 'story'].includes(scope)) throw fail('scope must be project or story');
  if (scope === 'story' && !KEY.test(String(storyKey || ''))) throw fail('story key must look like PROJ-123');
  const data = read(root);
  const list = scope === 'project' ? data.project : data.stories[storyKey];
  if (!list) throw fail('fixture not found');
  const at = list.findIndex((x) => x.name === name);
  if (at < 0) throw fail('fixture not found');
  list.splice(at, 1);
  fs.writeFileSync(fileFor(root), `${JSON.stringify(data, null, 2)}\n`);
  return data;
}

function forStory(root, storyKey) {
  const data = read(root);
  const map = new Map(data.project.map((x) => [x.name, x]));
  for (const x of data.stories[storyKey] || []) map.set(x.name, x);
  return [...map.values()];
}

function relevant(root, storyKey, text) {
  return forStory(root, storyKey).filter((x) => new RegExp(`\\b${x.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
}

module.exports = { read, save, remove, forStory, relevant };
