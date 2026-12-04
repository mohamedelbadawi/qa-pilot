'use strict';
// Named suites reference scenario IDs in the original specs; no copied specs to drift.
const fs = require('node:fs');
const path = require('node:path');
const live = require('./live.js');

const fileFor = (root) => path.join(root, 'test', 'suites.json');
const fail = (message) => { const e = new Error(message); e.status = 400; return e; };
const validName = (name) => typeof name === 'string' && name.length <= 60 &&
  /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(name) && name.trim() === name &&
  !name.includes('..') && name.toLowerCase() !== 'run';

function assertName(root, name, existing = {}) {
  if (!validName(name)) throw fail('collection name must be 1–60 letters, numbers, spaces, dots, dashes, or underscores');
  if (Object.keys(existing).some((key) => key !== name && key.toLowerCase() === name.toLowerCase())) {
    throw fail('a collection with that name already exists');
  }
  if (!Object.hasOwn(existing, name) && fs.existsSync(path.join(root, 'test', name))) {
    throw fail('collection name conflicts with a spec folder');
  }
}

function validateName(root, name) {
  const existing = read(root);
  assertName(root, name, existing);
  if (Object.hasOwn(existing, name)) throw fail('a collection with that name already exists');
  return name;
}

function write(root, value) {
  fs.mkdirSync(path.dirname(fileFor(root)), { recursive: true });
  const tmp = `${fileFor(root)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, fileFor(root));
  return value;
}

function catalog(root) {
  const testRoot = path.join(root, 'test');
  let dirs = [];
  try { dirs = fs.readdirSync(testRoot, { withFileTypes: true }); } catch { return []; }
  const specs = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    for (const file of fs.readdirSync(path.join(testRoot, dir.name))) {
      if (!file.endsWith('.md') || file === 'README.md') continue;
      specs.push(`test/${dir.name}/${file}`);
    }
  }
  const stateful = new Set(specs.filter((spec) => {
    try { return live.scenarioBlocks(fs.readFileSync(path.join(root, spec), 'utf8')).stateful; } catch { return false; }
  }));
  return live.scenariosFor(root, specs).map((r) => ({ id: r.id, spec: r.spec, n: r.n, name: r.name, jira: r.jira, stateful: stateful.has(r.spec) }));
}

function read(root) {
  let value = {};
  try { value = JSON.parse(fs.readFileSync(fileFor(root), 'utf8')); } catch { /* no saved suites */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  const allowed = new Set(catalog(root).map((r) => r.id));
  return Object.fromEntries(Object.entries(value).filter(([name]) => validName(name))
    .map(([name, ids]) => [name, [...new Set((Array.isArray(ids) ? ids : []).filter((id) => allowed.has(id)))]]));
}

function save(root, name, ids) {
  const current = read(root);
  assertName(root, name, current);
  if (!Array.isArray(ids)) throw fail('cases must be a list of scenario IDs');
  const rows = catalog(root);
  const allowed = new Set(rows.map((r) => r.id));
  const selected = [...new Set(ids.map(String))];
  const invalid = selected.filter((id) => !allowed.has(id));
  if (invalid.length) throw fail(`unknown scenario: ${invalid[0]}`);
  for (const spec of new Set(rows.filter((r) => r.stateful).map((r) => r.spec))) {
    const all = rows.filter((r) => r.spec === spec).map((r) => r.id);
    const chosen = all.filter((id) => selected.includes(id));
    if (chosen.length && chosen.length !== all.length) throw fail(`stateful spec ${spec} must be selected as a whole`);
  }
  return write(root, { ...current, [name]: selected });
}

function rename(root, oldName, newName) {
  const current = read(root);
  if (!Object.hasOwn(current, oldName)) throw fail('collection does not exist');
  if (oldName === newName) return current;
  assertName(root, newName, Object.fromEntries(Object.entries(current).filter(([name]) => name !== oldName)));
  const next = Object.fromEntries(Object.entries(current).map(([name, ids]) => [name === oldName ? newName : name, ids]));
  return write(root, next);
}

function remove(root, name) {
  const current = read(root);
  if (!Object.hasOwn(current, name)) throw fail('collection does not exist');
  delete current[name];
  return write(root, current);
}

function selection(root, name) {
  const current = read(root);
  if (!Object.hasOwn(current, name)) throw fail('collection does not exist');
  const ids = current[name];
  if (!ids.length) throw fail(`${name} has no selected cases`);
  const rows = catalog(root);
  for (const spec of new Set(rows.filter((r) => r.stateful).map((r) => r.spec))) {
    const all = rows.filter((r) => r.spec === spec).map((r) => r.id);
    const chosen = all.filter((id) => ids.includes(id));
    if (chosen.length && chosen.length !== all.length) throw fail(`stateful spec ${spec} must be selected as a whole`);
  }
  const bySpec = new Map();
  for (const id of ids) {
    const at = id.lastIndexOf('#');
    const spec = id.slice(0, at);
    if (!bySpec.has(spec)) bySpec.set(spec, new Set());
    bySpec.get(spec).add(Number(id.slice(at + 1)));
  }
  return bySpec;
}

function retryPlan(root, summary) {
  const failures = (summary.testCases || []).filter((t) => t.status === 'failed');
  if (!failures.length) return { failed: 0, cases: [], unresolved: [] };
  const rows = catalog(root);
  const matched = failures.map((t) => live.recordedScenario(rows, t));
  const ids = new Set(matched.filter(Boolean).map((r) => r.id));
  const chains = new Set(matched.filter((r) => r?.stateful).map((r) => r.spec));
  return {
    failed: failures.length,
    cases: rows.filter((r) => ids.has(r.id) || chains.has(r.spec)),
    unresolved: failures.filter((_, i) => !matched[i]).map((t) => ({ name: t.name, spec: t.spec })),
  };
}

module.exports = { catalog, read, save, rename, remove, selection, retryPlan, validateName };
