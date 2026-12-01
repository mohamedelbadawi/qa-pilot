'use strict';
// QA Pilot Hub — project state on disk.
//
// Everything the hub tracks lives under <project>/.agentex/hub/:
//   settings.json                     model, budget, default target / environment
//   stories/<KEY>/state.json          the pipeline state of one story
//   stories/<KEY>/<artifact>.json     context, gaps, answers, cases, plan, created, …
//   stories/<KEY>/logs/<stage>.log    the background run's readable log
// Run history is read straight from executions/*/run-summary.json (the files every
// test-execution run already writes); the hub never copies it.
//
// No secrets are ever stored here: credentials stay in .env and are read only by
// the bundled scripts.

const fs = require('node:fs');
const path = require('node:path');

const STAGES = ['context', 'gaps', 'answers', 'cases', 'select', 'create', 'spec', 'run'];
const STAGE_LABELS = {
  context: 'Context', gaps: 'Gap review', answers: 'Your answers', cases: 'Test cases',
  select: 'Pick & validate', create: 'Create on Jira', spec: 'Spec', run: 'Execute',
};
const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
const ARTIFACT_RE = /^[a-z][a-z0-9-]*$/;

const DEFAULT_SETTINGS = {
  model: 'sonnet',          // background Claude runs; the user's default if empty
  maxBudgetUsd: 2,          // per background run (--max-budget-usd)
  targetUrl: '',            // default Target: for generated specs
  environment: '',          // default env: for generated specs
  runMode: 'parallel',      // the UI cannot answer mid-run checkpoints
};

function normalizeKey(key) {
  const k = String(key || '').trim().toUpperCase();
  if (!KEY_RE.test(k)) {
    const e = new Error(`"${key}" is not a Jira issue key (expected e.g. PROJ-123)`);
    e.status = 400;
    throw e;
  }
  return k;
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function createStore(projectRoot) {
  const hubDir = path.join(projectRoot, '.agentex', 'hub');
  const storiesDir = path.join(hubDir, 'stories');
  const storyDir = (key) => path.join(storiesDir, normalizeKey(key));
  const stateFile = (key) => path.join(storyDir(key), 'state.json');

  function freshState(key, extra = {}) {
    const now = new Date().toISOString();
    const stages = {};
    for (const s of STAGES) stages[s] = { status: 'pending' };
    return { key: normalizeKey(key), title: null, url: null, epic: null, createdAt: now, updatedAt: now, stages, ...extra };
  }

  const store = {
    projectRoot,
    hubDir,

    settings() {
      return { ...DEFAULT_SETTINGS, ...readJson(path.join(hubDir, 'settings.json'), {}) };
    },
    saveSettings(patch) {
      const cur = store.settings();
      const next = { ...cur };
      if (typeof patch.model === 'string') next.model = patch.model.trim().slice(0, 80);
      if (patch.maxBudgetUsd !== undefined) {
        const n = Number(patch.maxBudgetUsd);
        if (!Number.isFinite(n) || n <= 0 || n > 100) {
          const e = new Error('maxBudgetUsd must be a number between 0 and 100'); e.status = 400; throw e;
        }
        next.maxBudgetUsd = n;
      }
      if (typeof patch.targetUrl === 'string') next.targetUrl = patch.targetUrl.trim();
      if (typeof patch.environment === 'string') next.environment = patch.environment.trim();
      if (patch.runMode === 'parallel' || patch.runMode === 'sequential') next.runMode = patch.runMode;
      writeJsonAtomic(path.join(hubDir, 'settings.json'), next);
      return next;
    },

    listStories() {
      let names = [];
      try { names = fs.readdirSync(storiesDir); } catch { return []; }
      return names.filter((n) => KEY_RE.test(n))
        .map((n) => readJson(path.join(storiesDir, n, 'state.json')))
        .filter(Boolean)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },

    getStory(key) {
      const st = readJson(stateFile(key));
      if (!st) { const e = new Error(`story ${key} is not tracked in the hub`); e.status = 404; throw e; }
      return st;
    },

    hasStory(key) { return fs.existsSync(stateFile(key)); },

    createStory(key, extra = {}) {
      const k = normalizeKey(key);
      if (store.hasStory(k)) return store.getStory(k);
      const st = freshState(k, extra);
      writeJsonAtomic(stateFile(k), st);
      return st;
    },

    updateStory(key, fn) {
      const st = store.getStory(key);
      const next = fn(st) || st;
      next.updatedAt = new Date().toISOString();
      writeJsonAtomic(stateFile(key), next);
      return next;
    },

    setStage(key, stage, patch) {
      if (!STAGES.includes(stage)) throw new Error(`unknown stage ${stage}`);
      return store.updateStory(key, (st) => {
        st.stages[stage] = { ...st.stages[stage], ...patch };
        return st;
      });
    },

    // Reset a stage and every stage after it (re-running gaps invalidates answers, cases…).
    resetFrom(key, stage) {
      const i = STAGES.indexOf(stage);
      return store.updateStory(key, (st) => {
        for (const s of STAGES.slice(i)) st.stages[s] = { status: 'pending' };
        return st;
      });
    },

    artifactPath(key, name) {
      if (!ARTIFACT_RE.test(name)) throw new Error(`bad artifact name ${name}`);
      return path.join(storyDir(key), `${name}.json`);
    },
    readArtifact(key, name, fallback = null) { return readJson(store.artifactPath(key, name), fallback); },
    writeArtifact(key, name, data) { writeJsonAtomic(store.artifactPath(key, name), data); },

    logPath(key, stage) {
      if (!STAGES.includes(stage)) throw new Error(`unknown stage ${stage}`);
      return path.join(storyDir(key), 'logs', `${stage}.log`);
    },
    readLog(key, stage) {
      try { return fs.readFileSync(store.logPath(key, stage), 'utf8'); } catch { return ''; }
    },

    // After a hub restart, nothing is running any more.
    recoverInterrupted() {
      for (const st of store.listStories()) {
        const stuck = STAGES.filter((s) => st.stages[s] && st.stages[s].status === 'running');
        if (!stuck.length) continue;
        store.updateStory(st.key, (s) => {
          for (const name of stuck) s.stages[name] = { ...s.stages[name], status: 'failed', error: 'interrupted: the hub was restarted while this stage ran' };
          return s;
        });
      }
    },
  };
  return store;
}

module.exports = { createStore, normalizeKey, STAGES, STAGE_LABELS, DEFAULT_SETTINGS, readJson, writeJsonAtomic };
