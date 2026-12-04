'use strict';

const fs = require('node:fs');
const path = require('node:path');

function ownerFromSpec(content) {
  const header = String(content || '').split(/^##\s/m, 1)[0];
  return /^(?:Story|Jira):[ \t]*([A-Z][A-Z0-9_]*-[A-Z0-9_-]+)(?=\s|$)/im.exec(header)?.[1]?.toUpperCase() || null;
}

function legacyOwner(root, spec, cache) {
  if (cache.has(spec)) return cache.get(spec);
  if (typeof spec !== 'string' || !/^test\/[^\0]+\.md$/.test(spec) || spec.includes('..')) return null;
  let owner = null;
  try {
    const file = fs.realpathSync(path.join(root, spec));
    const testRoot = fs.realpathSync(path.join(root, 'test'));
    if (file.startsWith(testRoot + path.sep)) owner = ownerFromSpec(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
  cache.set(spec, owner);
  return owner;
}

function historyFor(root, storyKey, runs, filedByRun = () => []) {
  const cache = new Map();
  return runs.flatMap((run) => {
    const direct = run.hub?.storyKey === storyKey || run.hub?.key === storyKey;
    const cases = direct ? (run.cases || []) : (run.cases || []).filter((testCase) =>
      (testCase.storyKey || legacyOwner(root, testCase.spec, cache)) === storyKey);
    if (!direct && !cases.length) return [];
    const specs = new Set(cases.map((testCase) => testCase.spec).filter(Boolean));
    const defects = (run.defects || []).filter((defect) => direct || defect.storyKey === storyKey || (defect.spec && specs.has(defect.spec)));
    const filed = filedByRun(run.id) || [];
    const filedByDefect = new Map(filed.map((item) => [String(item.defectKey), item]));
    return [{ ...run, cases, defects: defects.map((defect) => ({ ...defect, filed: filedByDefect.get(String(defect.id)) || null })) }];
  });
}

module.exports = { historyFor, ownerFromSpec };
