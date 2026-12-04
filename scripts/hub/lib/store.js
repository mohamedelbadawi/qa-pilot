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
const KEY_RE = /^(?:[A-Z][A-Z0-9_]*-\d+|MANUAL-[A-Z0-9_]+)$/;
const ARTIFACT_RE = /^[a-z][a-z0-9-]*$/;

// Which model and effort each phase uses. Exact model IDs (an alias such as "sonnet" can
// resolve to an older model in some Claude Code installs). Effort '' = the model's default.
const PHASES = {
  gaps: { label: 'Gap review', hint: 'finds what the story does not say — the hardest thinking in the flow', model: 'claude-opus-5-5', effort: 'high' },
  cases: { label: 'Draft test cases', hint: 'structured cases from the ACs and your answers', model: 'claude-sonnet-5-5', effort: 'medium' },
  run: { label: 'Run test cases', hint: 'many short browser steps plus a verdict on each', model: 'claude-sonnet-5-5', effort: 'medium' },
  routine: { label: 'Routine catalog checks', hint: 'short API or database cases with explicit expected results in smart routing', model: 'claude-haiku-5-5', effort: 'low' },
  uicheck: { label: 'Design checks', hint: 'exact or unspecified design checks in smart routing; all design checks in fixed routing', model: 'claude-opus-5-5', effort: 'high' },
  bugs: { label: 'Draft bug reports', hint: 'rewrites the run\'s findings; you review before filing', model: 'claude-haiku-5-5', effort: 'low' },
  check: { label: 'Connection test', hint: 'only checks that sign-in works', model: 'claude-haiku-5-5', effort: 'low' },
};
const MODEL_CHOICES = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_RE = /^[a-z][a-z0-9.-]{2,59}$/;
const defaultModels = () => Object.fromEntries(Object.entries(PHASES).map(([k, v]) => [k, { model: v.model, effort: v.effort }]));
const CASE_LAYOUT_ORDER = ['steps', 'expected'];
const BUG_LAYOUT_ORDER = ['summary', 'steps', 'expected', 'actual', 'testConfig'];
function layoutOrder(value, allowed, label) {
  if (!Array.isArray(value)) return [...allowed];
  if (value.length !== allowed.length || new Set(value).size !== allowed.length || value.some((name) => !allowed.includes(name))) {
    const e = new Error(`${label} order must contain each section exactly once`); e.status = 400; throw e;
  }
  return [...value];
}

const DEFAULT_SETTINGS = {
  models: defaultModels(),  // per phase {model, effort}
  modelRouting: 'smart',
  maxBudgetUsd: 2,          // per background run (--max-budget-usd)
  targetUrl: '',            // default Target: for generated specs
  environment: '',          // default env: for generated specs
  runMode: 'single',        // 'single' = group adjacent cases by model within a spec; 'efficient' = one session per test case; 'parallel' = full skill
  testCaseLayout: { title: 'Scenarios', includeCovers: true, includePriority: false, stepsHeading: 'Steps', expectedHeading: 'Expected Result' },
  bugReportLayout: { includeSummary: true, includeSteps: true, includeExpected: true, includeActual: true, includeTestConfig: true, summaryHeading: 'Summary', stepsHeading: 'Steps', expectedHeading: 'Expected Result', actualHeading: 'Actual Result', testConfigHeading: 'Test Configuration' },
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
      const saved = readJson(path.join(hubDir, 'settings.json'), {});
      const models = defaultModels();
      for (const [k, v] of Object.entries((saved && saved.models) || {})) if (models[k] && v) models[k] = { ...models[k], ...v };
      const { model: _legacy, ...rest } = saved || {}; // the old single "model" setting is replaced by per-phase models
      return { ...DEFAULT_SETTINGS, ...rest, models };
    },
    // {model, effort} for one phase.
    modelFor(phase) {
      const m = store.settings().models[phase] || defaultModels()[phase] || {};
      return { model: m.model || undefined, effort: m.effort || undefined };
    },
    saveSettings(patch) {
      const cur = store.settings();
      const next = { ...cur };
      if (patch.models && typeof patch.models === 'object') {
        for (const [phase, v] of Object.entries(patch.models)) {
          if (!PHASES[phase] || !v || typeof v !== 'object') continue;
          const model = String(v.model || '').trim();
          const effort = String(v.effort == null ? '' : v.effort).trim();
          if (!MODEL_RE.test(model)) { const e = new Error(`"${model}" is not a model ID (e.g. claude-sonnet-5-5)`); e.status = 400; throw e; }
          if (!EFFORTS.includes(effort)) { const e = new Error(`effort must be one of: ${EFFORTS.filter(Boolean).join(', ')} (or empty for the model default)`); e.status = 400; throw e; }
          next.models = { ...next.models, [phase]: { model, effort } };
        }
      }
      delete next.model;
      if (patch.modelRouting !== undefined) {
        if (!['smart', 'fixed'].includes(patch.modelRouting)) {
          const e = new Error('modelRouting must be smart or fixed'); e.status = 400; throw e;
        }
        next.modelRouting = patch.modelRouting;
      }
      if (patch.maxBudgetUsd !== undefined) {
        const n = Number(patch.maxBudgetUsd);
        if (!Number.isFinite(n) || n <= 0 || n > 100) {
          const e = new Error('maxBudgetUsd must be a number between 0 and 100'); e.status = 400; throw e;
        }
        next.maxBudgetUsd = n;
      }
      if (typeof patch.targetUrl === 'string') next.targetUrl = patch.targetUrl.trim();
      if (typeof patch.environment === 'string') next.environment = patch.environment.trim();
      if (['efficient', 'single', 'parallel', 'sequential'].includes(patch.runMode)) next.runMode = patch.runMode === 'sequential' ? 'single' : patch.runMode;
      if (patch.testCaseLayout && typeof patch.testCaseLayout === 'object') next.testCaseLayout = {
        ...DEFAULT_SETTINGS.testCaseLayout, ...next.testCaseLayout,
        ...(typeof patch.testCaseLayout.title === 'string' ? { title: patch.testCaseLayout.title.trim().slice(0, 120) } : {}),
        ...(patch.testCaseLayout.includeCovers !== undefined ? { includeCovers: !!patch.testCaseLayout.includeCovers } : {}),
        ...(patch.testCaseLayout.includePriority !== undefined ? { includePriority: !!patch.testCaseLayout.includePriority } : {}),
        ...Object.fromEntries(['stepsHeading', 'expectedHeading'].filter((k) => typeof patch.testCaseLayout[k] === 'string').map((k) => [k, patch.testCaseLayout[k].trim().slice(0, 80)])),
        ...(patch.testCaseLayout.order !== undefined ? { order: layoutOrder(patch.testCaseLayout.order, CASE_LAYOUT_ORDER, 'test case') } : {}),
      };
      if (patch.bugReportLayout && typeof patch.bugReportLayout === 'object') next.bugReportLayout = {
        ...DEFAULT_SETTINGS.bugReportLayout, ...next.bugReportLayout,
        ...Object.fromEntries(Object.keys(DEFAULT_SETTINGS.bugReportLayout).filter((k) => patch.bugReportLayout[k] !== undefined).map((k) => [k, !!patch.bugReportLayout[k]])),
        ...Object.fromEntries(['summaryHeading', 'stepsHeading', 'expectedHeading', 'actualHeading', 'testConfigHeading'].filter((k) => typeof patch.bugReportLayout[k] === 'string').map((k) => [k, patch.bugReportLayout[k].trim().slice(0, 80)])),
        ...(patch.bugReportLayout.order !== undefined ? { order: layoutOrder(patch.bugReportLayout.order, BUG_LAYOUT_ORDER, 'bug report') } : {}),
      };
      writeJsonAtomic(path.join(hubDir, 'settings.json'), next);
      return next;
    },

    validateLayouts(patch) {
      if (patch.testCaseLayout?.order !== undefined) layoutOrder(patch.testCaseLayout.order, CASE_LAYOUT_ORDER, 'test case');
      if (patch.bugReportLayout?.order !== undefined) layoutOrder(patch.bugReportLayout.order, BUG_LAYOUT_ORDER, 'bug report');
      return true;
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

module.exports = { createStore, normalizeKey, STAGES, STAGE_LABELS, DEFAULT_SETTINGS, PHASES, MODEL_CHOICES, EFFORTS, readJson, writeJsonAtomic };
