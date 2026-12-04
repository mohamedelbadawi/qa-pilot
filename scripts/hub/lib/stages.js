'use strict';
// QA Pilot Hub — the story pipeline.
//
//   context  → story_context.js                         (script, read-only)
//   gaps     → background Claude, JSON out, no tools     (costs tokens)
//   answers  → the user's form                          (no Claude)
//   cases    → background Claude, JSON out, no tools     (costs tokens)
//   select   → the user's pick + create-cases.js dry run (script, zero writes)
//   create   → create-cases.js --execute                 (Jira writes — ONLY after the
//                                                        user's explicit approval of the
//                                                        exact plan shown by `select`)
//   spec     → cases_to_spec.js                         (writes test/<KEY>/<KEY>.md)
//   run      → background Claude + test-execution skill (browser, reports)
//
// The deterministic stages call the plugin's own scripts in-process (their run()
// exports), so they behave exactly as in chat. Every stage records its status,
// timing, cost and error in the story's state; logs stream to listeners.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { STAGES, readJson, writeJsonAtomic } = require('./store.js');
const prompts = require('./prompts.js');
const { runClaude } = require('./claude_runner.js');
const { spawnSync } = require('node:child_process');
const live = require('./live.js');
const { routeSpec } = require('./model_routing.js');
const { reviewInput } = require('./visual_review.js');
const savedSuites = require('./suites.js');
const testData = require('./test_data.js');
const integrations = require('./integrations.js');
const { ownerFromSpec } = require('./story_history.js');

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPTS = {
  storyContext: path.join(PLUGIN_ROOT, 'skills', 'story-to-test', 'scripts', 'story_context.js'),
  casesToSpec: path.join(PLUGIN_ROOT, 'skills', 'story-to-test', 'scripts', 'cases_to_spec.js'),
  createCases: path.join(PLUGIN_ROOT, 'skills', 'test-design', 'scripts', 'create-cases.js'),
};
const SUITE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;

function explorationLanguages(root) {
  for (const file of [path.join(root, '.qa-skills.yaml'), path.join(os.homedir(), '.qa-skills.yaml')]) {
    let source;
    try { source = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const value = (key) => {
      const match = new RegExp(`^${key}:\\s*(?:"([^"]+)"|'([^']+)'|([^#\\n]+))`, 'm').exec(source);
      const raw = (match?.[1] || match?.[2] || match?.[3] || '').trim();
      return /^[\p{L}][\p{L}\p{N} ._-]{0,40}$/u.test(raw) ? raw : '';
    };
    const language = value('language');
    const reportLanguage = value('report_language') || language;
    if (language || reportLanguage) return { language, reportLanguage };
  }
  return { language: '', reportLanguage: '' };
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

function readText(file, max = 20000) {
  try { const t = fs.readFileSync(file, 'utf8'); return t.length > max ? `${t.slice(0, max)}\n…(truncated)` : t; } catch { return null; }
}

// Cataloged api:/db: entries a drafted step may reference (EXAMPLE catalogs skipped).
function integrationEntries(projectRoot) {
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (/_(api|db)\.json$/.test(d.name)) {
        let cat; try { cat = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
        if (!cat || /^EXAMPLE\b/i.test(String(cat.description || ''))) continue;
        const kind = d.name.endsWith('_api.json') ? 'api' : 'db';
        for (const e of (kind === 'api' ? cat.requests : cat.queries) || []) {
          if (e && e.name) out.push({ kind, ref: `${cat.name}.${e.name}`, params: e.params || [], description: e.description || '' });
        }
      }
    }
  };
  walk(path.join(projectRoot, 'integration'), 0);
  return out;
}

// Structured output is sometimes returned with a list encoded as a JSON string, or only
// as JSON text in the final reply. Accept both rather than failing the stage.
function coerceJson(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { return v; }
}
function structuredFrom(r, key) {
  let o = r.structured && typeof r.structured === 'object' ? { ...r.structured } : null;
  if (!o || o[key] === undefined) {
    const fromText = coerceJson(String(r.result || '').match(/\{[\s\S]*\}/) ? String(r.result).match(/\{[\s\S]*\}/)[0] : '');
    if (fromText && typeof fromText === 'object') o = { ...fromText, ...(o || {}) };
  }
  if (!o) return null;
  for (const k of Object.keys(o)) o[k] = coerceJson(o[k]);
  return o;
}
function normalizeCases(o) {
  const list = Array.isArray(o && o.cases) ? o.cases : [];
  const cases = list.map((c) => coerceJson(c)).filter((c) => c && typeof c === 'object' && String(c.title || '').trim())
    .map((c) => {
      const steps = (Array.isArray(coerceJson(c.steps)) ? coerceJson(c.steps) : []).filter((x) => x && String(x.text || '').trim())
        .map((x) => (x.type === 'validate' ? { type: 'validate', text: String(x.text).trim(), expected: String(x.expected || '').trim() } : { type: 'action', text: String(x.text).trim() }));
      return {
        title: String(c.title).trim(), kind: c.kind || 'happy', priority: ['High', 'Medium', 'Low'].includes(c.priority) ? c.priority : 'Medium',
        covers: Array.isArray(c.covers) ? c.covers.map(String) : [], steps,
      };
    }).filter((c) => c.steps.length);
  const uncovered = Array.isArray(o && o.uncovered) ? o.uncovered.map(String) : [];
  return { cases, uncovered, dropped: list.length - cases.length };
}
function normalizeGaps(o) {
  if (!o) return null;
  const gaps = (Array.isArray(o.gaps) ? o.gaps : []).map((g) => coerceJson(g)).filter((g) => g && typeof g === 'object' && String(g.question || '').trim())
    .map((g, i) => ({
      id: String(g.id || `G${i + 1}`), category: String(g.category || 'ambiguity'), missing: String(g.missing || ''),
      risk: ['High', 'Medium', 'Low'].includes(g.risk) ? g.risk : 'Medium', question: String(g.question).trim(),
      options: Array.isArray(g.options) ? g.options.map(String) : [],
    }));
  return { summary: String(o.summary || ''), acceptanceCriteria: Array.isArray(o.acceptanceCriteria) ? o.acceptanceCriteria.map(String) : [], gaps };
}

function coverageReport(brief, cases) {
  const required = [
    ...(brief.acceptanceCriteria || []).map((_, i) => `AC${i + 1}`),
    ...(brief.clarifications || []).filter((a) => a.answer).map((a) => a.id),
  ];
  const known = new Set(required);
  const covered = new Set(cases.flatMap((c) => c.covers || []));
  const titles = new Set(); const duplicates = [];
  for (const c of cases) {
    const t = c.title.trim().toLowerCase();
    if (titles.has(t)) duplicates.push(c.title);
    titles.add(t);
  }
  return {
    uncovered: required.filter((id) => !covered.has(id)),
    unknownReferences: [...covered].filter((id) => !known.has(id)),
    duplicateTitles: duplicates,
    casesWithoutChecks: cases.filter((c) => !c.steps.some((s) => s.type === 'validate' && s.expected)).map((c) => c.id),
  };
}

function createWasRejected(entry) {
  const legacyStatus = /^createWorkItem failed: HTTP (\d{3})\b/.exec(entry.reason || '')?.[1];
  const status = entry.httpStatus ?? Number(legacyStatus);
  return status >= 400 && status < 500 && status !== 408;
}

function hashOf(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16); }

function createPipeline({ store, emit = () => {}, claudeBin = 'claude', spawn, env = process.env, fetch, prepare = prepareRun, browser = realBrowser } = {}) {
  const root = store.projectRoot;
  const jobs = new Map(); // key → { stage, child, startedAt }
  const integrationDrafts = new Map();
  const integrationDraftLimit = 100;
  const integrationDraftTtlMs = 10 * 60 * 1000;
  const jiraWrites = new Set();

  const log = (key, stage, line) => {
    const stamp = new Date().toISOString().slice(11, 19);
    const text = `${stamp} ${line}`;
    try {
      fs.mkdirSync(path.dirname(store.logPath(key, stage)), { recursive: true });
      fs.appendFileSync(store.logPath(key, stage), `${text}\n`);
    } catch { /* logging never breaks a stage */ }
    emit({ type: 'log', key, stage, line: text });
  };
  const changed = (key) => emit({ type: 'state', key });

  function begin(key, stage) {
    if (jobs.has(key)) throw httpError(409, `${key} already has a ${jobs.get(key).stage} stage running`);
    try { fs.rmSync(store.logPath(key, stage), { force: true }); } catch { /* ignore */ }
    store.resetFrom(key, stage);
    store.setStage(key, stage, { status: 'running', startedAt: new Date().toISOString() });
    changed(key);
  }
  function end(key, stage, patch) {
    store.setStage(key, stage, { ...patch, endedAt: new Date().toISOString() });
    changed(key);
  }
  function requireDone(key, stage) {
    const st = store.getStory(key);
    const s = st.stages[stage];
    if (!s || (s.status !== 'done' && s.status !== 'skipped')) throw httpError(409, `run the "${stage}" stage first`);
    return st;
  }

  // Background Claude for a stage; resolves when it finishes (callers do not await it).
  // phase: which model/effort setting to use (gaps, cases, run, uicheck…).
  function claudeStage(key, stage, opts, onResult, phase = stage) {
    const settings = store.settings();
    const pick = store.modelFor(phase);
    log(key, stage, `▶ model ${pick.model || 'default'}${pick.effort ? ` · effort ${pick.effort}` : ''} (${phase === 'uicheck' ? 'design-check setting' : `${phase} setting`})`);
    const { child, done } = runClaude(
      { model: pick.model, effort: pick.effort, maxBudgetUsd: settings.maxBudgetUsd, lean: true, ...opts },
      { cwd: root, claudeBin, spawn, env, onLine: (l) => log(key, stage, l) },
    );
    const startedAt = Date.now();
    jobs.set(key, { stage, child, startedAt });
    return done.then(async (r) => {
      jobs.delete(key);
      const used = { model: pick.model || null, effort: pick.effort || null, promptChars: String(opts.prompt || '').length, ...(r.usage ? { usage: r.usage } : {}), ...(Number.isFinite(r.toolCalls) ? { toolCalls: r.toolCalls } : {}), durationMs: Date.now() - startedAt };
      if (r.usage) log(key, stage, `Σ ${r.toolCalls || 0} tool calls · tokens: ${r.usage.input} new input, ${r.usage.cacheWrite} cache write, ${r.usage.cacheRead} cache read, ${r.usage.output} output`);
      if (!r.ok) { end(key, stage, { status: 'failed', error: r.error, ...used }); return; }
      try {
        const extra = (await onResult(r)) || {};
        end(key, stage, { status: 'done', ...used, ...extra });
      } catch (e) {
        log(key, stage, `✖ ${e.message}`);
        end(key, stage, { status: 'failed', error: e.message, ...used });
      }
    });
  }

  // ── Efficient run (changes A + C): one short Claude session per test case ───────────────
  // The hub opens one browser for the whole run, gives each test case (or each stateful chain)
  // its own short session with only that scenario's text, records the verdict live, carries
  // site-wide issues forward as known, keeps the whole run within its budget, and writes
  // run-summary.json, report.md and the HTML report itself.
  async function runEfficient(jobKey, { prep, specFiles, settings, progressRel, single = false, selected = null, hub }) {
    const t0 = Date.now();
    const job = { stage: 'run', child: null, startedAt: t0, cancelled: false };
    jobs.set(jobKey, job);
    const progress = require('../progress.js');
    const mark = (spec, n, status, note, evidence) => progress.run(['--file', progressRel, '--spec', spec, '--scenario', String(n), '--status', status,
      ...(note ? ['--note', note] : []), ...(evidence ? ['--evidence', evidence] : [])], { cwd: root });
    const totals = { costUsd: 0, sessionsWithUsage: 0, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, turns: 0 }, toolCalls: 0, sessions: 0, outputs: new Map() };
    const groups = [];
    for (const spec of specFiles) {
      let text = ''; try { text = fs.readFileSync(path.join(root, spec), 'utf8'); } catch { continue; }
      const sb = live.scenarioBlocks(text);
      if (selected) sb.blocks = sb.blocks.filter((b) => selected.get(spec)?.has(b.n));
      if (!sb.blocks.length) continue;
      const target = (sb.header.find((h) => /^Target:/i.test(h)) || '').replace(/^Target:\s*/i, '').trim();
      for (const group of routeSpec(sb, settings, single)) {
        groups.push({ ...group, spec, header: sb.header, chain: sb.stateful, target });
      }
    }
    const modelSessions = [];
    let pendingReview = null;
    let budgetKnown = true;
    function recordSession(result, spec, numbers, phase, pick) {
      modelSessions.push({ spec, cases: numbers, phase, model: pick.model, effort: pick.effort || null,
        usage: result.usage || null, toolCalls: result.toolCalls ?? null });
      totals.sessions++;
      totals.costUsd += result.costUsd || 0;
      if (!result.costReported) budgetKnown = false;
      totals.toolCalls += result.toolCalls || 0;
      if (result.usage) {
        totals.sessionsWithUsage++;
        for (const k of Object.keys(totals.usage)) totals.usage[k] += result.usage[k] || 0;
      }
      for (const o of result.outputs || []) {
        const cur = totals.outputs.get(o.name) || { chars: 0, count: 0 };
        totals.outputs.set(o.name, { chars: cur.chars + o.chars, count: cur.count + o.count });
      }
    }
    const total = groups.reduce((a, g) => a + g.blocks.length, 0);
    const cases = []; const siteWide = []; const known = [];
    let stopped = null; let idx = 0;
    try {
      await browser.open(root, prep.session);
      log(jobKey, 'run', `▶ browser ${prep.session} opened by the hub · ${total} test case(s) in ${groups.length} session(s)`);
      for (const g of groups) {
        if (job.cancelled) { stopped = 'cancelled by the user'; break; }
        const remaining = Number(settings.maxBudgetUsd) - totals.costUsd;
        if (remaining < 0.05) { stopped = `the run reached its configured budget`; break; }
        mark(g.spec, g.blocks[0].n, 'running');
        const position = g.blocks.length === 1 ? `${idx + 1} of ${total}` : `${idx + 1}–${idx + g.blocks.length} of ${total}`;
        const pick = settings.models[g.phase];
        const reviewer = settings.models.uicheck;
        const allowReview = !pendingReview && settings.modelRouting === 'smart' && g.visual && g.phase === 'run'
          && (pick.model !== reviewer.model || pick.effort !== reviewer.effort);
        log(jobKey, 'run', `▶ test case ${position}: ${g.blocks.map((b) => b.name).join(' → ')} · ${pick.model || 'default'}${pick.effort ? ` · ${pick.effort}` : ''}`);
        // Clean state for every session (cookies, storage) and the start page already open —
        // free for the hub, and it stops one test case's cart leaking into the next.
        const startUrl = settings.targetUrl || g.target || prep.portalUrl || null;
        await browser.reset(root, prep.session, startUrl);
        const jira = (g.header.find((h) => /^Jira:/i.test(h)) || '').replace(/^Jira:\s*/i, '').trim();
        const fixtures = testData.relevant(root, jira, g.blocks.map((b) => b.text).join('\n'));
        const transitionPlan = g.blocks.length > 1 ? `${prep.runDir.split(path.sep).join('/')}/case-group-${idx + 1}.json` : null;
        if (transitionPlan) writeJsonAtomic(path.join(root, transitionPlan), {
          progressFile: progressRel, spec: g.spec, session: prep.session, startUrl,
          chain: g.chain, cases: g.blocks.map((block) => block.n),
        });
        const { child, done } = runClaude({
          prompt: prompts.scenarioCard({ pluginRoot: PLUGIN_ROOT, spec: g.spec, header: g.header, blocks: g.blocks, ...prep, drivers: g.drivers, target: settings.targetUrl, known, position, startUrl, chain: g.chain, transitionPlan, fixtures, allowReview }),
          jsonSchema: prompts.SCENARIO_RESULT_SCHEMA, tools: prompts.CARD_TOOLS, allowedTools: prompts.CARD_ALLOWED_TOOLS, lean: true,
          disallowedTools: [...prompts.RUN_DISALLOWED_TOOLS, ...prompts.cardDisallowed(g.visual ? 'uicheck' : 'run')], permissionMode: 'acceptEdits',
          model: pick.model, effort: pick.effort, maxBudgetUsd: remaining,
        }, { cwd: root, claudeBin, spawn, env, onLine: (l) => log(jobKey, 'run', `   ${l}`) });
        job.child = child;
        const r = await done;
        job.child = null;
        recordSession(r, g.spec, g.blocks.map(b => b.n), g.phase, pick);
        const o = r.ok ? structuredFrom(r, 'results') : null;
        const list = o && Array.isArray(o.results) ? o.results.map(coerceJson).filter((x) => x && typeof x === 'object') : [];
        const groupEnd = Date.now();
        const recorded = store.readArtifact(jobKey, 'progress', {}).scenarios || {};
        for (const b of g.blocks) {
          const timing = recorded[`${g.spec}#${b.n}`];
          const res = list.find((x) => Number(x.n) === b.n) || (g.blocks.length === 1 && list.length === 1 ? list[0] : null);
          let status; let note;
          if (!res && timing?.endedAt) { status = timing.status; note = timing.note || ''; }
          else if (!r.ok && !timing) { status = 'notrun'; note = 'session stopped before this case started'; }
          else if (!r.ok) { status = job.cancelled ? 'notrun' : 'blocked'; note = job.cancelled ? 'cancelled by the user' : `the session stopped: ${String(r.error || '').slice(0, 200)}`; }
          else if (!timing) { status = 'blocked'; note = 'the runner could not confirm the start of this case'; }
          else if (!res) { status = 'blocked'; note = 'the session returned no verdict for this test case'; }
          else { status = ['passed', 'failed', 'blocked', 'warning', 'flaky'].includes(res.status) ? res.status : 'warning'; note = String(res.note || '').slice(0, 300); }
          const shots = (res && Array.isArray(res.screenshots) ? res.screenshots : []).map(String).filter((x) => /^executions\//.test(x) && !x.includes('..'));
          if (status !== 'notrun') mark(b.spec || g.spec, b.n, status, note, status === 'failed' ? shots[0] : undefined);
          const start = Date.parse(timing?.startedAt);
          const end = timing?.endedAt ? Date.parse(timing.endedAt) : (!r.ok || b === g.blocks.at(-1)) ? groupEnd : NaN;
          const durationMs = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
          cases.push({ spec: g.spec, n: b.n, name: b.name, status, note, durationMs, steps: (res && Array.isArray(res.steps)) ? res.steps : [], screenshots: shots });
          if (allowReview && !pendingReview && status === 'warning') {
            const input = reviewInput(root, prep.sessionDir, b, { status, note, screenshots: shots });
            if (input) pendingReview = { input, n: b.n, spec: g.spec };
          }
          for (const d of (res && Array.isArray(res.defects) ? res.defects : [])) {
            if (!d || !d.title) continue;
            if (d.siteWide) {
              if (!known.includes(d.title)) { known.push(d.title); siteWide.push({ ...d, scenario: 'site-wide' }); }
            } else cases[cases.length - 1].defects = [...(cases[cases.length - 1].defects || []), d];
          }
        }
        idx += g.blocks.length;
        const f = !r.ok && !job.cancelled ? require('./friendly.js').friendly(r.error) : null;
        if (f && f.fix && /projects/.test(f.fix.href)) { stopped = f.message; break; } // sign-in or quota problem: later cases would fail the same way
        if (!r.ok && /usage limit|rate limit|budget/i.test(String(r.error))) { stopped = String(r.error).slice(0, 200); break; }
      }
      // Spend only the remaining budget on one evidence review after primary testing.
      const remaining = Number(settings.maxBudgetUsd) - totals.costUsd;
      if (pendingReview && budgetKnown && !job.cancelled && !stopped && remaining >= 0.1) {
        const { input, spec, n } = pendingReview;
        const reviewer = settings.models.uicheck;
        log(jobKey, 'run', `▶ reviewing visual evidence for ${spec}#${n} · ${reviewer.model}`);
        const { child, done } = runClaude({ ...input, ...reviewer, maxBudgetUsd: remaining }, {
          cwd: root, claudeBin, spawn, env, onLine: line => log(jobKey, 'run', `   ${line}`),
        });
        job.child = child;
        const result = await done;
        job.child = null;
        recordSession(result, spec, [n], 'visualReview', reviewer);
        const assessment = result.ok && structuredFrom(result, 'assessment')?.assessment;
        const session = modelSessions.at(-1);
        session.assessment = typeof assessment === 'string' && assessment.trim()
          ? assessment.trim().slice(0, 800) : 'Review unavailable';
        if (typeof assessment === 'string' && assessment.trim()) {
          cases.find(c => c.spec === spec && c.n === n).visualReview = session.assessment;
        }
        log(jobKey, 'run', `Visual review · ${session.assessment}`);
      }
    } catch (e) {
      stopped = e.message;
    } finally {
      try { await browser.close(root, prep.session); } catch { /* best effort */ }
    }
    // Write the run's artifacts (no Claude needed).
    const usage = totals.sessions > 0 && totals.sessionsWithUsage === totals.sessions ? totals.usage : null;
    const summary = writeRunArtifacts(root, { prep, specFiles, settings, cases, siteWide, total, t0, stopped, hub: { ...hub, usage, modelRouting: settings.modelRouting, modelSessions } });
    await makeHtmlReport(root, prep.runDir);
    const u = totals.usage;
    if (usage) log(jobKey, 'run', `Σ ${totals.sessions} session(s) · ${totals.toolCalls} tool calls · ${u.turns} turns · tokens: ${u.input} new input, ${u.cacheWrite} cache write, ${u.cacheRead} cache read, ${u.output} output`);
    const big = [...totals.outputs.entries()].sort((a, b) => b[1].chars - a[1].chars).slice(0, 5);
    if (big.length) log(jobKey, 'run', `Σ largest tool outputs: ${big.map(([n, v]) => `${n} ${(v.chars / 1000).toFixed(1)}k chars ×${v.count}`).join(' · ')}`);
    log(jobKey, 'run', `${stopped ? '⚠' : '✔'} ${prep.runDir}: ${countsLine(summary.summary)}${stopped ? ` — stopped: ${stopped}` : ''}`);
    end(jobKey, 'run', {
      status: cases.some((c) => c.status !== 'notrun') ? 'done' : 'failed', runDir: prep.runDir, summary: summary.summary,
      usage, toolCalls: totals.toolCalls, sessions: totals.sessions, durationMs: Date.now() - t0, mode: single ? 'single' : 'efficient',
      outputs: Object.fromEntries(big.map(([n, v]) => [n, v])),
      model: modelSessions.length && modelSessions.every(s => s.model === modelSessions[0].model) ? modelSessions[0].model : null,
      effort: modelSessions.length && modelSessions.every(s => s.effort === modelSessions[0].effort) ? modelSessions[0].effort : null, ...(stopped ? { error: stopped } : {}),
    });
  }

  const P = {
    jobs,
    integrationEntries: () => integrationEntries(root),

    previewIntegration(key, kind, content) {
      requireDone(key, 'context');
      for (const [id, draft] of integrationDrafts) if (draft.expiresAt < Date.now()) integrationDrafts.delete(id);
      if (integrationDrafts.size >= integrationDraftLimit) throw httpError(429, 'too many pending integration previews; attach or wait for them to expire');
      const preview = integrations.preview(kind, content);
      const previewId = crypto.randomBytes(12).toString('hex');
      integrationDrafts.set(previewId, { key, kind, preview, expiresAt: Date.now() + integrationDraftTtlMs });
      return { ...preview, previewId };
    },

    saveIntegrations(key, selections) {
      requireDone(key, 'context');
      if (!Array.isArray(selections)) throw httpError(400, 'integrations must be a list');
      if (jobs.has(key)) throw httpError(409, `${key} has a stage running`);
      const attached = selections.map((selection) => {
        const draft = integrationDrafts.get(String(selection.previewId));
        if (!draft || draft.key !== key || draft.expiresAt < Date.now()) throw httpError(400, 'integration preview is missing or expired; upload it again');
        const kind = draft.kind;
        const preview = draft.preview;
        return integrations.save(kind, preview, selection.selected);
      });
      const existing = store.readArtifact(key, 'integrations', []);
      const merged = [...existing];
      for (const entry of attached) {
        const index = merged.findIndex((candidate) => candidate.kind === entry.kind && candidate.name === entry.name);
        if (index < 0) merged.push(entry); else merged[index] = entry;
      }
      store.writeArtifact(key, 'integrations', merged);
      for (const selection of selections) integrationDrafts.delete(String(selection.previewId));
      changed(key);
      return merged;
    },

    removeIntegration(key, kind, name) {
      requireDone(key, 'context');
      if (jobs.has(key)) throw httpError(409, `${key} has a stage running`);
      const current = store.readArtifact(key, 'integrations', []);
      const filtered = current.filter((entry) => !(entry.kind === kind && entry.name === name));
      store.writeArtifact(key, 'integrations', filtered);
      changed(key);
      return filtered;
    },

    addStory(key) {
      const st = store.createStory(key);
      changed(st.key);
      return st;
    },

    addManualStory({ key, title, description = '', acceptanceCriteria = [] } = {}) {
      if (typeof title !== 'string' || !title.trim()) throw httpError(400, 'enter a story title');
      if (typeof description !== 'string' || !description.trim()) throw httpError(400, 'enter a story description');
      const normalized = String(key || `MANUAL-${crypto.randomBytes(6).toString('hex')}`).trim().toUpperCase();
      if (!/^MANUAL-[A-Z0-9_]+$/.test(normalized)) throw httpError(400, 'manual story keys must look like MANUAL-checkout');
      if (store.hasStory(normalized)) throw httpError(409, `story ${normalized} is already tracked in the hub`);
      const st = store.createStory(normalized, { title: title.trim().slice(0, 250), manual: true });
      const criteria = Array.isArray(acceptanceCriteria) ? acceptanceCriteria.map(String).map((item) => item.trim()).filter(Boolean) : [];
      const context = { ok: true, source: 'manual', story: { id: normalized, title: st.title, description: String(description).trim().slice(0, 12000), acceptanceCriteria: criteria, links: [], attachments: [] }, epic: null, linkedIssues: [], subtasks: [] };
      store.writeArtifact(normalized, 'context', context);
      store.setStage(normalized, 'context', { status: 'done', source: 'manual' });
      changed(normalized);
      return store.getStory(normalized);
    },

    cancel(key) {
      const j = jobs.get(key);
      if (!j) throw httpError(409, `${key} has nothing running`);
      j.cancelled = true;
      try { if (j.child) j.child.kill('SIGTERM'); } catch { /* already gone */ }
      if (j.stage === 'uat') store.writeArtifact(key, 'uat', { status: 'failed', error: 'cancelled by the user' });
      else log(key, j.stage, '■ cancelled by the user');
      return { cancelled: j.stage };
    },

    // ── 1. context (script) ────────────────────────────────────────────────
    async context(key) {
      begin(key, 'context');
      log(key, 'context', '▶ reading the story, its epic, linked issues and sub-tasks from Jira');
      const { run } = require(SCRIPTS.storyContext);
      const r = await run(['--id', key], { cwd: root, fetch });
      if (!r.out.ok) {
        log(key, 'context', `✖ ${r.out.error.message}`);
        end(key, 'context', { status: 'failed', error: r.out.error.message });
        return r.out;
      }
      store.writeArtifact(key, 'context', r.out);
      store.updateStory(key, (st) => {
        st.title = r.out.story.title; st.url = r.out.story.url; st.state = r.out.story.state;
        st.epic = r.out.epic ? { id: r.out.epic.id, title: r.out.epic.title } : null;
        return st;
      });
      log(key, 'context', `✔ ${r.out.story.id} "${r.out.story.title}" · epic ${r.out.epic ? r.out.epic.id : 'none'} · ${r.out.linkedIssues.length} linked · ${r.out.subtasks.length} sub-tasks`);
      end(key, 'context', { status: 'done' });
      return r.out;
    },

    // ── 2. gap review (Claude) ─────────────────────────────────────────────
    gaps(key) {
      requireDone(key, 'context');
      const context = store.readArtifact(key, 'context');
      begin(key, 'gaps');
      log(key, 'gaps', '▶ Claude is reviewing the story for gaps (no tools, read-only)');
      claudeStage(key, 'gaps', {
        prompt: prompts.gapsPrompt({ context, conventions: readText(path.join(root, '.agentex', 'test-template.md')) }),
        jsonSchema: prompts.GAPS_SCHEMA, tools: '',
      }, (r) => {
        const g = normalizeGaps(structuredFrom(r, 'gaps'));
        if (!g || (!g.gaps.length && !g.summary)) throw new Error('Claude returned no gap list in the expected shape — run the gap review again');
        store.writeArtifact(key, 'gaps', g);
        store.setStage(key, 'answers', { status: g.gaps.length ? 'waiting' : 'pending' });
        log(key, 'gaps', `✔ ${g.gaps.length} gaps, ${g.acceptanceCriteria.length} acceptance criteria`);
        return { count: g.gaps.length };
      });
      return { started: 'gaps' };
    },

    // ── 3. answers (user) ──────────────────────────────────────────────────
    saveAnswers(key, answers) {
      requireDone(key, 'gaps');
      const gaps = (store.readArtifact(key, 'gaps') || {}).gaps || [];
      if (!Array.isArray(answers)) throw httpError(400, 'answers must be a list');
      const byId = new Map(answers.map((a) => [String(a.id), a]));
      const out = gaps.map((g) => {
        const a = byId.get(g.id) || {};
        const text = String(a.answer || '').trim().slice(0, 2000);
        return { id: g.id, question: g.question, answer: text, skipped: !text || !!a.skipped };
      });
      store.resetFrom(key, 'answers');
      store.writeArtifact(key, 'answers', out);
      store.setStage(key, 'answers', { status: 'done', endedAt: new Date().toISOString(), answered: out.filter((a) => !a.skipped).length, skipped: out.filter((a) => a.skipped).length });
      log(key, 'answers', `✔ ${out.filter((a) => !a.skipped).length} answered, ${out.filter((a) => a.skipped).length} left open`);
      changed(key);
      return out;
    },

    // ── 4. draft cases (Claude) ────────────────────────────────────────────
    cases(key) {
      requireDone(key, 'answers');
      const context = store.readArtifact(key, 'context');
      const gaps = store.readArtifact(key, 'gaps');
      const answers = store.readArtifact(key, 'answers', []);
      const selectedIntegrations = integrations.contextForPrompt(store.readArtifact(key, 'integrations', []));
      const brief = prompts.designBrief({ context, gaps, answers, story: key,
        conventions: readText(path.join(root, '.agentex', 'test-template.md')),
        integration: integrationEntries(root),
        testData: testData.forStory(root, key),
        selectedIntegrations,
      });
      begin(key, 'cases');
      store.writeArtifact(key, 'design-brief', brief);
      log(key, 'cases', '▶ Claude is drafting test cases from the ACs and your answers (no tools)');
      claudeStage(key, 'cases', {
        prompt: prompts.casesPrompt({ brief }),
        jsonSchema: prompts.CASES_SCHEMA, tools: '',
      }, (r) => {
        const n = normalizeCases(structuredFrom(r, 'cases'));
        if (!n.cases.length) throw new Error('Claude returned no test cases in the expected shape — draft again');
        if (n.dropped) log(key, 'cases', `⚠ ${n.dropped} malformed case(s) dropped`);
        const cases = n.cases.map((c, i) => ({ id: i + 1, ...c }));
        const quality = coverageReport(brief, cases);
        store.writeArtifact(key, 'cases', { cases, modelUncovered: n.uncovered, uncovered: [...new Set([...n.uncovered, ...quality.uncovered])], quality });
        if (quality.uncovered.length) log(key, 'cases', `⚠ uncovered: ${quality.uncovered.join(', ')}`);
        store.setStage(key, 'select', { status: 'waiting' });
        log(key, 'cases', `✔ ${cases.length} test cases drafted`);
        return { count: cases.length };
      });
      return { started: 'cases' };
    },

    // Edit one drafted case (title/priority/steps) before picking.
    updateCase(key, id, patch) {
      requireDone(key, 'cases');
      const doc = store.readArtifact(key, 'cases');
      const c = doc.cases.find((x) => x.id === Number(id));
      if (!c) throw httpError(404, `no case ${id}`);
      if (typeof patch.title === 'string' && patch.title.trim()) c.title = patch.title.trim().slice(0, 250);
      if (['High', 'Medium', 'Low'].includes(patch.priority)) c.priority = patch.priority;
      if (Array.isArray(patch.steps)) {
        const steps = patch.steps.filter((s) => s && String(s.text || '').trim()).map((s) => (s.type === 'validate'
          ? { type: 'validate', text: String(s.text).trim(), expected: String(s.expected || '').trim() }
          : { type: 'action', text: String(s.text).trim() }));
        if (!steps.length) throw httpError(400, 'a case needs at least one step');
        c.steps = steps;
      }
      const brief = store.readArtifact(key, 'design-brief');
      if (brief) {
        doc.quality = coverageReport(brief, doc.cases);
        doc.uncovered = [...new Set([...(doc.modelUncovered || []), ...doc.quality.uncovered])];
      }
      store.writeArtifact(key, 'cases', doc);
      store.resetFrom(key, 'select');
      store.setStage(key, 'select', { status: 'waiting' });
      changed(key);
      return c;
    },

    // Optional independent UAT lens. It never writes to Jira or changes the case draft.
    uat(key) {
      requireDone(key, 'cases');
      if (jobs.has(key)) throw httpError(409, `${key} already has a stage running`);
      const brief = store.readArtifact(key, 'design-brief');
      const doc = store.readArtifact(key, 'cases');
      if (!brief || !doc) throw httpError(409, 'draft the cases again to prepare a UAT brief');
      store.writeArtifact(key, 'uat', { status: 'running' });
      changed(key);
      const settings = store.settings();
      const { child, done } = runClaude({
        prompt: prompts.uatPrompt({ brief, cases: doc.cases }), jsonSchema: prompts.UAT_SCHEMA,
        tools: '', lean: true, ...store.modelFor('cases'), maxBudgetUsd: settings.maxBudgetUsd,
      }, { cwd: root, claudeBin, spawn, env });
      jobs.set(key, { stage: 'uat', child, startedAt: Date.now() });
      done.then((r) => {
        jobs.delete(key);
        if (!r.ok) store.writeArtifact(key, 'uat', { status: 'failed', error: r.error });
        else {
          const out = structuredFrom(r, 'journeys');
          const journeys = Array.isArray(out && out.journeys) ? out.journeys.map((j, i) => ({
            id: i + 1, title: String(j.title || '').trim(), persona: String(j.persona || '').trim(), outcome: String(j.outcome || '').trim(),
            covers: Array.isArray(j.covers) ? j.covers.map(String) : [],
            coveredBy: Array.isArray(j.coveredBy) ? j.coveredBy.map(Number).filter((id) => doc.cases.some((c) => c.id === id)) : [],
            steps: normalizeCases({ cases: [j] }).cases[0]?.steps || [],
          })).filter((j) => j.title && j.steps.length) : [];
          store.writeArtifact(key, 'uat', { status: journeys.length ? 'done' : 'failed', journeys, usage: r.usage || null });
        }
        changed(key);
      });
      return { started: 'uat' };
    },

    addUatCase(key, id) {
      const st = requireDone(key, 'cases');
      if (st.stages.create.status === 'done' || st.stages.create.created > 0) throw httpError(409, 'UAT cases must be added before Jira creation; existing Jira cases are already filed');
      const uat = store.readArtifact(key, 'uat');
      const journey = uat && uat.status === 'done' && uat.journeys.find((j) => j.id === Number(id));
      if (!journey) throw httpError(404, 'UAT journey not found');
      const doc = store.readArtifact(key, 'cases');
      if (doc.cases.some((c) => c.title.toLowerCase() === journey.title.toLowerCase())) throw httpError(409, 'a case with this title already exists');
      const nextId = Math.max(0, ...doc.cases.map((c) => c.id)) + 1;
      const c = { id: nextId, title: journey.title, kind: 'uat', priority: 'Medium', covers: journey.covers, steps: journey.steps };
      doc.cases.push(c);
      const brief = store.readArtifact(key, 'design-brief') || store.readArtifact(key, 'gaps') || {};
      doc.quality = coverageReport(brief, doc.cases);
      doc.uncovered = [...new Set([...(doc.modelUncovered || []), ...doc.quality.uncovered])];
      store.writeArtifact(key, 'cases', doc);
      journey.coveredBy = [...new Set([...(journey.coveredBy || []), nextId])];
      journey.addedCaseId = nextId;
      store.writeArtifact(key, 'uat', uat);
      store.resetFrom(key, 'select');
      for (const name of ['selection', 'plan', 'create-spec']) fs.rmSync(store.artifactPath(key, name), { force: true });
      store.setStage(key, 'cases', { count: doc.cases.length });
      store.setStage(key, 'select', { status: 'waiting' });
      changed(key);
      return c;
    },

    // ── 5. pick + dry run (script, zero writes) ────────────────────────────
    async validate(key, { selected, artifactType, linkType, assignee, assigneeAccountId, unassigned, documentOnly } = {}) {
      requireDone(key, 'cases');
      if (jiraWrites.has(key) || store.getStory(key).stages.create.status === 'running') throw httpError(409, 'a Jira operation is already running for this story');
      const st = store.getStory(key);
      const doc = store.readArtifact(key, 'cases');
      const ids = (Array.isArray(selected) ? selected : []).map(Number);
      const chosen = doc.cases.filter((c) => ids.includes(c.id));
      if (!chosen.length) throw httpError(400, 'pick at least one test case');
      store.resetFrom(key, 'select');
      const selection = { ids: chosen.map((c) => c.id), artifactType: artifactType || null, linkType: linkType || null,
        assignee: assignee || null, assigneeAccountId: assigneeAccountId || null, unassigned: unassigned === true, documentOnly: !!documentOnly };
      store.writeArtifact(key, 'selection', selection);

      if (documentOnly) {
        store.writeArtifact(key, 'plan', { ok: true, documentOnly: true, hash: hashOf({ selection, chosen }) });
        store.setStage(key, 'select', { status: 'done', endedAt: new Date().toISOString(), picked: chosen.length, documentOnly: true });
        store.setStage(key, 'create', { status: 'skipped', note: 'document only — nothing written to Jira' });
        log(key, 'select', `✔ ${chosen.length} cases picked, document only (no Jira writes)`);
        changed(key);
        return { ok: true, documentOnly: true };
      }

      const spec = {
        storyId: key, layout: store.settings().testCaseLayout,
        ...(assignee ? { assignee } : {}),
        ...(assigneeAccountId ? { assigneeAccountId } : {}),
        ...(unassigned === true ? { unassigned: true } : {}),
        ...(artifactType ? { artifactType } : {}),
        ...(linkType ? { linkType } : {}),
        cases: chosen.map((c) => ({ title: c.title, steps: c.steps })),
      };
      const specFile = store.artifactPath(key, 'create-spec');
      store.writeArtifact(key, 'create-spec', spec);
      log(key, 'select', `▶ dry run for ${chosen.length} cases on Jira (no writes)`);
      const { run } = require(SCRIPTS.createCases);
      const r = await run(['--spec', specFile], { cwd: root, fetch });
      const plan = { ok: r.code === 0 && r.out.ok !== false, out: r.out, hash: hashOf({ spec }), title: st.title };
      store.writeArtifact(key, 'plan', plan);
      if (plan.ok) {
        store.setStage(key, 'select', { status: 'done', endedAt: new Date().toISOString(), picked: chosen.length });
        store.setStage(key, 'create', { status: 'waiting' });
        log(key, 'select', `✔ plan ready: ${(r.out.plan || []).length} Jira writes — waiting for your approval`);
      } else {
        store.setStage(key, 'select', { status: 'waiting', blocked: true });
        const reasons = (r.out.blocked || []).map((b) => b.reason).join(', ') || (r.out.error && r.out.error.message) || 'blocked';
        log(key, 'select', `⚠ dry run blocked: ${reasons}`);
      }
      changed(key);
      return plan;
    },

    // ── 6. create on Jira (script, writes — explicit approval only) ────────
    async create(key, { approve, planHash } = {}) {
      requireDone(key, 'select');
      const plan = store.readArtifact(key, 'plan');
      if (!plan || !plan.ok || plan.documentOnly) throw httpError(409, 'there is no approved-able plan — validate the picked cases first');
      if (approve !== true) throw httpError(400, 'creating on Jira needs an explicit approval');
      if (planHash !== plan.hash) throw httpError(409, 'the plan changed since you reviewed it — review the new plan and approve again');
      const spec = store.readArtifact(key, 'create-spec');
      if (hashOf({ spec }) !== plan.hash) throw httpError(409, 'the picked cases changed since the dry run — validate again');
      const previous = store.readArtifact(key, 'created');
      if (store.getStory(key).stages.create.status === 'running' || jiraWrites.has(key)) {
        throw httpError(409, 'a Jira operation is already running for this story');
      }
      const knownCases = [...(previous?.previousTestCases || []), ...(previous?.created?.testCases || [])];
      const ledger = previous?.ledger || [];
      const uncertainAttempts = [
        ...(previous?.previousWriteAttempts || []),
        ...ledger.filter((entry) => entry.step === 'create-artifact' && entry.status === 'failed' && !createWasRejected(entry)).map(({ title }) => ({ title })),
      ];
      const selectedTitles = new Set(spec.cases.map((c) => c.title.trim().toLowerCase()));
      if ([...knownCases, ...uncertainAttempts].some((c) => selectedTitles.has(c.title.trim().toLowerCase()))) {
        throw httpError(409, 'This selection contains cases with an existing Jira write result. Review those cases and select the remaining cases.');
      }
      if (ledger.some((entry) => entry.step === 'link-artifact' && entry.status === 'failed')) {
        throw httpError(409, 'Resolve the existing Jira link failure before starting a new creation plan');
      }
      begin(key, 'create');
      log(key, 'create', `▶ creating ${spec.cases.length} test cases on Jira (approved by you)`);
      jiraWrites.add(key);
      try {
        let r;
        try {
          const { run } = require(SCRIPTS.createCases);
          r = await run(['--spec', store.artifactPath(key, 'create-spec'), '--execute'], { cwd: root, fetch });
        } catch (e) {
          r = { code: 1, out: { ok: false, error: { message: e.message || String(e) } } };
          uncertainAttempts.push(...spec.cases.map(({ title }) => ({ title })));
        }
        r.out.planHash = planHash;
        r.out.previousTestCases = knownCases;
        r.out.previousWriteAttempts = uncertainAttempts;
        r.out.canRetryCreation = !r.out.created?.testCases?.length && (
          Boolean(r.out.blocked?.length || r.out.ledger?.some((entry) => entry.step === 'create-artifact' && entry.status === 'failed' && createWasRejected(entry)))
        );
        store.writeArtifact(key, 'created', r.out);
        const made = ((r.out.created || {}).testCases || []);
        for (const c of made) log(key, 'create', `✔ ${c.id} ${c.title}`);
        if (r.code === 0) {
          end(key, 'create', { status: 'done', created: made.length });
        } else {
          const msg = r.out.error?.message || r.out.blocked?.[0]?.message || `${made.length} of ${spec.cases.length} created — see the ledger`;
          log(key, 'create', `✖ ${msg}`);
          end(key, 'create', { status: 'failed', error: msg, created: made.length });
        }
        return r.out;
      } finally {
        jiraWrites.delete(key);
      }
    },

    async retryCaseLink(key, { caseIndex, issueId } = {}) {
      const result = store.readArtifact(key, 'created');
      const ledger = result?.ledger || [];
      if (!Number.isInteger(caseIndex) || caseIndex < 0) throw httpError(400, 'a valid case index is required');
      const create = ledger.find((entry) => entry.caseIndex === caseIndex && entry.step === 'create-artifact');
      const link = ledger.find((entry) => entry.caseIndex === caseIndex && entry.step === 'link-artifact');
      if (create?.status !== 'done' || create.id !== issueId || !link || result.created?.storyId !== key) {
        throw httpError(409, 'there is no existing Jira test case with a link to retry');
      }
      if (link.status === 'done') return result;
      const previousLink = (link.describe || '').split(` -> story ${key} (`).at(-1);
      const legacyLinkType = /^(.*), POST \/rest\/api\/3\/issueLink\)$/.exec(previousLink)?.[1];
      const linkType = result.linkType || legacyLinkType;
      if (typeof linkType !== 'string' || !linkType || linkType === 'parent') throw httpError(409, 'the approved Jira link type is unavailable');
      if (store.getStory(key).stages.create.status === 'running' || jiraWrites.has(key)) {
        throw httpError(409, 'a Jira operation is already running for this story');
      }
      jiraWrites.add(key);
      try {
        const { resolveTracker } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'tracker', 'index.js'));
        const adapter = resolveTracker(root, { fetch });
        if (adapter.name !== 'jira') throw httpError(409, 'the configured tracker is not Jira');
        const existing = await adapter.getWorkItem(create.id);
        // addRelation sends the created case as outwardIssue. When Jira returns
        // the case's links, the story is the other endpoint, inwardIssue.
        const alreadyLinked = (existing.fields?.issuelinks || []).some((relation) =>
          relation.type?.name === linkType && (relation.inwardIssue?.key === key ||
            (relation.type.inward && relation.type.inward === relation.type.outward && relation.outwardIssue?.key === key)));
        if (!alreadyLinked) await adapter.addRelation(create.id, linkType, key, { execute: true });
        Object.assign(link, { status: 'done', id: create.id });
        delete link.reason;
        log(key, 'create', `✔ linked ${create.id} to ${key}`);
      } catch (e) {
        Object.assign(link, { status: 'failed', reason: e.message });
        log(key, 'create', `✖ link ${create.id}: ${e.message}`);
      } finally {
        jiraWrites.delete(key);
      }
      result.ok = ledger.every((entry) => entry.status === 'done');
      store.writeArtifact(key, 'created', result);
      if (result.ok) end(key, 'create', { status: 'done', error: null, created: result.created.testCases.length });
      else changed(key);
      return result;
    },

    // ── 7. spec (script) ───────────────────────────────────────────────────
    spec(key, { target, environment, force } = {}) {
      requireDone(key, 'select');
      const st = store.getStory(key);
      const c = st.stages.create.status;
      if (c !== 'done' && c !== 'skipped' && c !== 'failed') throw httpError(409, 'create the cases on Jira first, or pick "document only"');
      const settings = store.settings();
      const context = store.readArtifact(key, 'context') || {};
      const gaps = store.readArtifact(key, 'gaps') || {};
      const answers = store.readArtifact(key, 'answers', []);
      const selectedIntegrations = integrations.contextForPrompt(store.readArtifact(key, 'integrations', []));
      const sel = store.readArtifact(key, 'selection');
      const doc = store.readArtifact(key, 'cases');
      const chosen = doc.cases.filter((x) => sel.ids.includes(x.id));
      store.writeArtifact(key, 'spec-input', {
        storyId: key, storyKey: key, storyTitle: st.title, storyUrl: st.url, manual: st.manual === true, epic: st.epic,
        acceptanceCriteria: gaps.acceptanceCriteria || [],
        clarifications: answers.filter((a) => !a.skipped).map((a) => ({ question: a.question, answer: a.answer })),
        layout: settings.testCaseLayout,
        cases: chosen.map((x) => ({ title: x.title, priority: x.priority, covers: x.covers, steps: x.steps })),
        selectedIntegrations,
      });
      const t = (target || settings.targetUrl || '').trim();
      const e = (environment || settings.environment || '').trim();
      const args = ['--cases', store.artifactPath(key, 'spec-input')];
      const createdFile = store.artifactPath(key, 'created');
      if (fs.existsSync(createdFile)) args.push('--created', createdFile);
      if (t) args.push('--target', t);
      if (e) args.push('--env', e);
      if (force) args.push('--force');
      const { run } = require(SCRIPTS.casesToSpec);
      const r = run(args, { cwd: root });
      if (!r.out.ok) {
        store.setStage(key, 'spec', { status: 'failed', error: r.out.error.message });
        changed(key);
        throw httpError(409, r.out.error.message);
      }
      // Open questions (skipped answers) go into the spec so they stay visible.
      const open = answers.filter((a) => a.skipped);
      if (open.length) {
        fs.appendFileSync(path.join(root, r.out.spec), `\n## Open questions\n${open.map((a) => `- ${a.id}: ${a.question}`).join('\n')}\n`);
      }
      store.resetFrom(key, 'spec');
      store.setStage(key, 'spec', { status: 'done', endedAt: new Date().toISOString(), path: r.out.spec, suite: r.out.suite, scenarios: r.out.scenarios });
      log(key, 'spec', `✔ wrote ${r.out.spec} (${r.out.scenarios} scenarios, ${r.out.linkedToJira} linked to Jira)`);
      changed(key);
      return r.out;
    },

    // Turn draft cases into a normal spec before saving a named collection.
    // This keeps collections runnable even when the story has never reached the
    // Jira creation stage (document-only is an intentional path).
    async createCollection(key, name, selected, options = {}) {
      requireDone(key, 'cases');
      savedSuites.validateName(root, String(name || '').trim());
      const doc = store.readArtifact(key, 'cases') || { cases: [] };
      if (!Array.isArray(selected) || !selected.length) throw httpError(400, 'pick at least one test case');
      const ids = selected.map(Number);
      if (ids.some(id => !doc.cases.some(c => c.id === id))) throw httpError(409, 'the selected cases have changed');
      const chosen = doc.cases.filter((c) => ids.includes(c.id));
      if (!chosen.length) throw httpError(400, 'pick at least one test case');
      const canonical = savedSuites.catalog(root).filter((row) => row.spec === `test/${key}/${key}.md`);
      const { conditionOf } = require(SCRIPTS.casesToSpec);
      const condition = title => conditionOf(title).trim().toLowerCase();
      const canonicalRows = chosen.map((item) => canonical.filter((row) => condition(row.name) === condition(item.title)));
      if (canonicalRows.length === chosen.length && canonicalRows.every((matches) => matches.length === 1)) {
        return savedSuites.save(root, name, canonicalRows.map((matches) => matches[0].id));
      }
      const collectionKey = `COLLECTION-${crypto.randomUUID()}`;
      const st = store.getStory(key);
      const gaps = store.readArtifact(key, 'gaps') || {};
      const answers = store.readArtifact(key, 'answers', []);
      const input = path.join(store.hubDir, 'collections', `${collectionKey}.json`);
      writeJsonAtomic(input, { storyId: key, storyKey: key, manual: !!st.manual, layout: store.settings().testCaseLayout, storyTitle: st.title, storyUrl: st.url, epic: st.epic,
        acceptanceCriteria: gaps.acceptanceCriteria || [],
        clarifications: answers.filter((a) => !a.skipped).map((a) => ({ question: a.question, answer: a.answer })),
        cases: chosen.map((c) => ({ title: c.title, covers: c.covers, priority: c.priority, steps: c.steps })) });
      const out = path.join('test', collectionKey, `${collectionKey}.md`);
      const args = ['--cases', path.relative(root, input), '--out', out];
      const settings = store.settings();
      const target = options.target || settings.targetUrl;
      const environment = options.environment || settings.environment;
      if (target) args.push('--target', target);
      if (environment) args.push('--env', environment);
      const createdFile = store.artifactPath(key, 'created');
      if (fs.existsSync(createdFile)) args.push('--created', createdFile);
      const generated = require(SCRIPTS.casesToSpec).run(args, { cwd: root });
      if (!generated.out.ok) throw httpError(409, generated.out.error.message);
      const selectedRows = savedSuites.catalog(root).filter((row) => row.spec === generated.out.spec);
      if (!selectedRows.length) throw httpError(409, 'the generated spec contains no runnable scenarios');
      return savedSuites.save(root, name, selectedRows.map((row) => row.id));
    },

    // ── 8. execute (Claude + test-execution) ───────────────────────────────
    run(key, { mode } = {}) {
      const st = requireDone(key, 'spec');
      return P.runSuite(st.stages.spec.suite.replace(/\/$/, ''), { mode, key });
    },

    retryRun(sourceRunId, cases) {
      const scenarioSelection = new Map();
      for (const { spec, n } of cases) {
        if (!scenarioSelection.has(spec)) scenarioSelection.set(spec, new Set());
        scenarioSelection.get(spec).add(n);
      }
      const suite = path.posix.dirname(cases[0].spec).slice('test/'.length);
      return P.runSuite(suite, { mode: 'efficient', scenarioSelection, sourceRunId, retryCases: cases });
    },

    // Run any suite folder under test/ (also used by the Suites page).
    runSuite(suite, { mode, key = null, specs = null, scenarioSelection = null, sourceRunId = null, retryCases = [] } = {}) {
      if (!SUITE_RE.test(String(suite)) || String(suite).includes('..')) throw httpError(400, `bad suite name "${suite}"`);
      const named = !sourceRunId && Object.hasOwn(savedSuites.read(root), suite);
      if (!named && !fs.existsSync(path.join(root, 'test', suite))) throw httpError(404, `test/${suite} does not exist`);
      const settings = store.settings();
      // 'sequential' (older settings) always meant one browser, one session → single.
      const pickMode = (m) => (m === 'sequential' ? 'single' : m);
      const asked = ['parallel', 'efficient', 'single', 'sequential'].includes(mode) ? pickMode(mode) : pickMode(settings.runMode);
      const runMode = asked === 'parallel' ? 'parallel' : asked === 'efficient' ? 'efficient' : 'single';
      if ((named || scenarioSelection) && runMode === 'parallel') throw httpError(400, 'selected scenarios run in single or per-test-case mode to preserve selection');
      const selected = named ? savedSuites.selection(root, suite) : scenarioSelection;
      const onlySpecs = Array.isArray(specs) ? [...new Set(specs.map(String))].filter((f) => /^test\/[^\0]+\.md$/.test(f) && !f.includes('..') && fs.existsSync(path.join(root, f))) : null;
      if (Array.isArray(specs) && !onlySpecs.length) throw httpError(400, 'none of those spec files exist any more');
      const jobKey = key || (sourceRunId
        ? store.createStory(`RETRY-${BigInt(`0x${hashOf(sourceRunId)}`)}`, { title: 'Failed case retry', suiteOnly: suite }).key
        : store.createStory(`SUITE-${(hashOf(suite).replace(/\D/g, '') || '1').slice(0, 6)}`, { title: `Suite ${suite}`, suiteOnly: suite }).key);
      if (jobs.has(jobKey)) throw httpError(409, `${jobKey} already has a run in progress`);
      const startedAt = Date.now();
      require('./setup.js').ensurePlaywrightWorkspace(root); // so the Playwright dashboard sees this run's browsers
      // The scenarios are known before the run starts: list them all as pending, then let the
      // run report each one (progress.js) while the hub watches the progress file.
      const specFiles = selected ? [...selected.keys()] : onlySpecs || listSpecFiles(root, suite);
      const progressRel = path.relative(root, store.artifactPath(jobKey, 'progress')).split(path.sep).join('/');
      // Efficient mode: the hub does the setup (drivers, tool check, run folder, settings) with
      // plain scripts — no tokens — and hands Claude a short run card instead of the skill docs.
      const prep = runMode !== 'parallel' ? prepare(root, specFiles, settings) : null;
      begin(jobKey, 'run');
      try { fs.rmSync(store.artifactPath(jobKey, 'progress'), { force: true }); } catch { /* ignore */ }
      const rows = live.scenariosFor(root, specFiles).filter((row) => !selected || selected.get(row.spec)?.has(row.n));
      const scope = runScope(root, specFiles, selected, settings);
      const workload = scope.specs.map(({ spec, content, cases }) => {
        const { header, blocks, stateful } = live.scenarioBlocks(content || '');
        return { spec, header, stateful, steps: blocks.length ? blocks.filter((b) => !cases || cases.includes(b.n)).map((b) => b.text) : content };
      });
      const owners = Object.fromEntries(scope.specs.map(({ spec, content }) => [spec, key || ownerFromSpec(content)]).filter(([, owner]) => owner));
      const tickets = Object.fromEntries(rows.filter(row => row.jira).map(row => [row.id, row.jira]));
      const hub = { suite, mode: runMode, storyKey: key, owners, tickets, scope: comparisonScope(scope, runMode, settings),
        workload: hashOf({ workload, environment: scope.environment, target: settings.targetUrl || scope.portalUrl }), sourceRunId };
      store.writeArtifact(jobKey, 'live', { startedAt: new Date(startedAt).toISOString(), suite, specs: specFiles, rows,
        runDir: prep ? prep.runDir : null, sourceRunId, retryCases });
      let lastMtime = 0;
      const watch = setInterval(() => {
        try { const m = fs.statSync(store.artifactPath(jobKey, 'progress')).mtimeMs; if (m !== lastMtime) { lastMtime = m; emit({ type: 'live', key: jobKey }); } } catch { /* no progress yet */ }
      }, 700);
      log(jobKey, 'run', `▶ Claude is running test/${suite}${sourceRunId ? ` — ${rows.length} cases in the retry` : onlySpecs ? ` — ${onlySpecs.length} selected specs` : ''} (${runMode === 'efficient' ? 'efficient: one session per test case' : runMode === 'single' ? 'grouped by spec' : 'parallel: full skill'}, autonomous)`);
      if (prep) log(jobKey, 'run', `▶ prepared by the hub: ${prep.runDir} · session ${prep.session} · drivers ${prep.drivers.join(', ')}`);
      const runDone = prep ? runEfficient(jobKey, { prep, specFiles, settings, progressRel, single: runMode === 'single', selected, hub }) : claudeStage(jobKey, 'run', {
        prompt: prompts.runPrompt({ suite, pluginRoot: PLUGIN_ROOT, mode: 'parallel', target: settings.targetUrl, env: settings.environment, specs: onlySpecs, progressFile: progressRel }),
        allowedTools: prompts.RUN_ALLOWED_TOOLS,
        disallowedTools: prompts.RUN_DISALLOWED_TOOLS,
        permissionMode: 'acceptEdits',
      }, (r) => {
        const reported = /RUN_DIR=(executions\/execu_[A-Za-z0-9_-]+)(?:\/)?(?=[\s`'"]|$)/.exec(String(r.result || ''))?.[1];
        const runDir = reported && fs.existsSync(path.join(root, reported)) ? reported : newestRunSince(root, startedAt);
        if (!runDir) throw new Error('the run finished but no executions/ folder was written');
        const summary = readSummary(root, runDir);
        if (runDir === reported && Date.parse(summary?.run?.startedAt) >= startedAt) {
          summary.run.hub = { ...hub, usage: r.usage || null };
          writeJsonAtomic(path.join(root, runDir, 'run-summary.json'), summary);
        }
        log(jobKey, 'run', `✔ ${runDir}: ${summary ? countsLine(summary.summary) : 'no run-summary.json'}`);
        return { runDir, summary: summary ? summary.summary : null };
      }, specFiles.some((f) => { try { return /^\s*(?:\d+[.)]\s*|-\s*)?ui-check:/im.test(fs.readFileSync(path.join(root, f), 'utf8')); } catch { return false; } }) ? 'uicheck' : 'run');
      runDone.catch((e) => {
        log(jobKey, 'run', `✖ ${e.message}`);
        end(jobKey, 'run', { status: 'failed', error: e.message, runDir: prep?.runDir || null });
      }).finally(() => {
        if (prep) jobs.delete(jobKey);
        clearInterval(watch);
        emit({ type: 'live', key: jobKey });
      });
      return { started: 'run', key: jobKey };
    },

    // One short browser session for a focused follow-up or platform exploration.
    runCharter({ kind, charter, scope, sourceRunId = null } = {}) {
      if (!['ad-hoc', 'exploratory'].includes(kind)) throw httpError(400, 'unknown testing mode');
      const charterText = String(charter || '').trim().slice(0, 1000);
      const charterScope = kind === 'exploratory' ? (scope || (charterText ? 'focused' : 'discovery')) : 'focused';
      if (!['focused', 'discovery'].includes(charterScope) || (kind !== 'exploratory' && charterScope === 'discovery')) throw httpError(400, 'unknown exploration scope');
      if (kind === 'ad-hoc' && !/^execu_[A-Za-z0-9_-]+$/.test(String(sourceRunId || ''))) throw httpError(400, 'choose a completed run');
      const previous = sourceRunId ? readSummary(root, `executions/${sourceRunId}`) : null;
      if (kind === 'ad-hoc' && !previous) throw httpError(404, 'the source run has no summary');
      const settings = store.settings();
      const prep = prepare(root, [], settings, true);
      const target = settings.targetUrl || prep.portalUrl;
      if (!target) throw httpError(409, 'set an app URL in Setup before exploring');
      const focus = previous ? (previous.testCases || []).filter((c) => ['failed', 'blocked', 'warning', 'flaky'].includes(c.status)).map((c) => ({ name: c.name, status: c.status, note: (c.steps || []).map((s) => s.note).filter(Boolean).slice(0, 2) })).slice(0, 8) : [];
      const id = `CHARTER-${Date.now()}`;
      const title = kind === 'ad-hoc' ? 'Ad hoc follow-up' : charterScope === 'discovery' ? 'Platform discovery' : 'Platform exploration';
      store.createStory(id, { title, suiteOnly: kind, charterOnly: true });
      store.writeArtifact(id, 'charter', { kind, scope: charterScope, charter: charterText, sourceRunId, focus });
      begin(id, 'run');
      const startedAt = Date.now();
      const job = { stage: 'run', child: null, cancelled: false };
      jobs.set(id, job);
      (async () => {
        let result = null;
        try {
          await browser.open(root, prep.session);
          await browser.reset(root, prep.session, target);
          const pick = store.modelFor('run');
          const { child, done } = runClaude({
            prompt: prompts.charterPrompt({ kind, scope: charterScope, charter: charterText || (kind === 'ad-hoc' ? 'Investigate nearby paths and unresolved findings.' : 'Map visible areas, sample the main user journeys, and check for reproducible defects.'), focus, target, pluginRoot: PLUGIN_ROOT, ...(kind === 'exploratory' ? explorationLanguages(root) : {}), ...prep }),
            jsonSchema: kind === 'exploratory' ? (charterScope === 'discovery' ? prompts.DISCOVERY_SCHEMA : prompts.EXPLORATORY_SCHEMA) : prompts.CHARTER_SCHEMA,
            tools: prompts.CARD_TOOLS, allowedTools: prompts.CARD_ALLOWED_TOOLS,
            disallowedTools: [...prompts.RUN_DISALLOWED_TOOLS, ...prompts.cardDisallowed(kind)], permissionMode: 'acceptEdits',
            lean: true, model: pick.model, effort: pick.effort, maxBudgetUsd: settings.maxBudgetUsd,
          }, { cwd: root, claudeBin, spawn, env, onLine: (line) => log(id, 'run', line) });
          job.child = child;
          result = await done;
          if (!result.ok) throw new Error(result.error || 'exploration stopped');
          const out = structuredFrom(result, 'findings');
          if (!out || !Array.isArray(out.findings)) throw new Error('exploration returned no structured findings');
          if (charterScope === 'discovery' && (!out.platformBrief || !Array.isArray(out.platformBrief.mainAreas) || !Array.isArray(out.platformBrief.journeys))) throw new Error('discovery returned no structured platform brief');
          const observedFindings = out.findings.filter((f) => f && f.title).map((f) => ({
            ...f, evidence: (Array.isArray(f.evidence) ? f.evidence : []).filter((p) => typeof p === 'string' && p.startsWith(`${prep.runDir}/`) && !p.includes('..') && fs.existsSync(path.join(root, p))),
          }));
          const verified = (f) => f.reproduced === true && typeof f.oracle === 'string' && f.oracle.trim() && f.evidence.length;
          const findings = kind === 'exploratory' ? observedFindings.filter(verified) : observedFindings;
          const unconfirmed = kind === 'exploratory' ? observedFindings.filter((f) => !verified(f)) : [];
          const note = String(out.brief || '').slice(0, 2000);
          const notes = Array.isArray(out.notes) ? out.notes.filter((x) => x && ['I', 'R'].includes(x.kind) && typeof x.text === 'string') : [];
          notes.push(...unconfirmed.map((f) => ({ kind: 'R', text: `Unconfirmed: ${f.title}. Reproduce it, identify the expected-behavior source, and capture evidence before filing a defect.` })));
          const questions = Array.isArray(out.questions) ? out.questions.filter((x) => typeof x === 'string') : [];
          const gaps = Array.isArray(out.coverageGaps) ? out.coverageGaps.filter((x) => typeof x === 'string') : [];
          const createdData = Array.isArray(out.createdData) ? out.createdData.filter((x) => typeof x === 'string') : [];
          const endedAt = Date.now();
          const summary = writeRunArtifacts(root, { prep, specFiles: [], title: `${title} — ${new Date(startedAt).toISOString().slice(0, 10)}`, settings,
            cases: [{ spec: '', n: 1, name: title, status: findings.length ? 'failed' : 'passed', note, durationMs: endedAt - startedAt, steps: [], screenshots: [], defects: findings }],
            siteWide: [], total: 1, t0: startedAt, stopped: null, hub: { usage: result.usage || null, charterKind: kind, charterScope } });
          const md = [`# ${title}`, '', `Target: ${target}`, `Charter: ${charterText || 'General platform review'}`,
            `Started: ${new Date(startedAt).toISOString()}`, `Ended: ${new Date(endedAt).toISOString()}`,
            `Duration: ${Math.round((endedAt - startedAt) / 1000)} s`, `Experiments: ${Number.isInteger(out.experiments) ? out.experiments : 'Not recorded'}`,
            '', '## Brief', note, '', '## Areas observed', ...(out.areas || []).map((x) => `- ${x}`),
            '', '## Information and risks', ...(notes.length ? notes.map((x) => `- (${x.kind}) ${x.text}`) : ['- None recorded']),
            '', '## Confirmed findings', ...(findings.length ? findings.flatMap((x, i) => [
              `### ${i + 1}. ${x.title} (${x.severity})`, `Expected: ${x.expected}`, `Oracle: ${x.oracle || 'Not recorded'}`,
              `Actual: ${x.actual}`, `Reproduced: ${x.reproduced === true ? 'yes' : 'not recorded'}`,
              'Steps:', ...(x.steps || []).map((step, n) => `${n + 1}. ${step}`),
              'Evidence:', ...(x.evidence?.length ? x.evidence.map((p) => `- ${p}`) : ['- None recorded']), '',
            ]) : ['- None confirmed']),
            '', '## Questions', ...(questions.length ? questions.map((x) => `- ${x}`) : ['- None recorded']),
            '', '## Coverage gaps', ...(gaps.length ? gaps.map((x) => `- ${x}`) : ['- None recorded']),
            '', '## Test data created', ...(createdData.length ? createdData.map((x) => `- ${x}`) : ['- None recorded']),
            '', '## Suggested next tests', ...(out.nextTests || []).map((x) => `- ${x}`), '', '## Limits', ...(out.limitations || []).map((x) => `- ${x}`), ''].join('\n');
          fs.writeFileSync(path.join(root, prep.runDir, 'exploration.md'), md);
          if (charterScope === 'discovery') {
            const brief = out.platformBrief;
            const bullet = (items, empty = 'None observed') => items.length ? items.map((x) => `- ${x}`) : [`- ${empty}`];
            const platformMd = ['# Starter platform brief', '', `Target: ${target}`, `Observed: ${new Date(startedAt).toISOString()}`,
              'Scope: First pass, limited to 12 meaningful browser actions. This maps observed behavior; unvisited features are not verified.',
              '', '## What the platform appears to do', brief.overview || 'Purpose not established from the visited pages.',
              '', '## Roles observed', ...bullet(brief.roles || [], 'No roles established'),
              '', '## Main areas observed', ...(brief.mainAreas.length ? brief.mainAreas.map((area) => `- **${area.name}** (${area.url}): ${area.observedPurpose}`) : ['- No areas reached']),
              '', '## Journeys sampled', ...(brief.journeys.length ? brief.journeys.flatMap((journey) => [`### ${journey.name}`, ...journey.stepsObserved.map((step, i) => `${i + 1}. ${step}`), `Observed result: ${journey.observedResult}`, '']) : ['- No journeys completed']),
              '## Confirmed defects', ...bullet(findings.map((f) => `${f.title} (${f.severity}); reproduction and evidence in exploration.md`), 'None confirmed'),
              '', '## Open questions and unknowns', ...bullet([...new Set([...(brief.unknowns || []), ...questions])], 'None recorded'),
              '', '## Not covered', ...bullet([...new Set([...gaps, ...(out.limitations || [])])], 'No additional gaps recorded'),
              '', '## Suggested next tests', ...bullet(out.nextTests || [], 'None suggested'), ''].join('\n');
            fs.writeFileSync(path.join(root, prep.runDir, 'platform-brief.md'), platformMd);
          }
          store.writeArtifact(id, 'exploration', { ...out, notes, findings });
          await makeHtmlReport(root, prep.runDir);
          end(id, 'run', { status: 'done', runDir: prep.runDir, summary: summary.summary, usage: result.usage || null, toolCalls: result.toolCalls || 0, durationMs: Date.now() - startedAt });
        } catch (e) { log(id, 'run', `✖ ${e.message}`); end(id, 'run', { status: 'failed', error: e.message, runDir: prep.runDir, usage: result?.usage || null }); }
        finally { try { await browser.close(root, prep.session); } catch { /* best effort */ } jobs.delete(id); changed(id); }
      })();
      return { started: kind, key: id, runDir: prep.runDir };
    },
  };
  return P;
}

// The browser for an efficient run: opened once by the hub and closed at the end.
function pwBin(root) {
  const local = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'playwright-cli.cmd' : 'playwright-cli');
  return fs.existsSync(local) ? { cmd: local, pre: [] } : { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', pre: ['playwright-cli'] };
}
function runCmd(root, cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const { spawn: sp } = require('node:child_process');
    let out = '';
    const c = sp(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    const t = setTimeout(() => { try { c.kill('SIGTERM'); } catch { /* gone */ } }, timeoutMs);
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
const realBrowser = {
  async open(root, session) {
    const b = pwBin(root);
    const r = await runCmd(root, b.cmd, [...b.pre, `-s=${session}`, 'open', 'about:blank'], 120000);
    if (r.code !== 0) throw new Error(`the browser could not be opened: ${String(r.out).trim().slice(0, 200)}`);
  },
  // Storage can only be cleared for the page that is open, so: open the target, clear
  // cookies and storage, then reload it clean.
  async reset(root, session, url) {
    const b = pwBin(root);
    const cli = async (...args) => {
      const r = await runCmd(root, b.cmd, [...b.pre, `-s=${session}`, ...args], 90000);
      if (r.code !== 0 || /^### Error/m.test(r.out)) throw new Error(`browser reset failed at ${args[0]}: ${String(r.out).trim().slice(0, 160)}`);
    };
    if (url) await cli('goto', url);
    await cli('cookie-clear');
    if (url) {
      await cli('localstorage-clear');
      await cli('reload');
    } else {
      // A fresh about:blank page has no origin storage to clear.
      await cli('eval', "() => { if (location.href !== 'about:blank') localStorage.clear(); }");
    }
  },
  async close(root, session) {
    const b = pwBin(root);
    await runCmd(root, b.cmd, [...b.pre, `-s=${session}`, 'close'], 30000);
  },
};

// run-summary.json (schemaVersion 2) and report.md from the per-test-case verdicts.
function writeRunArtifacts(root, { prep, specFiles, title, settings, cases, siteWide, total, t0, stopped, hub }) {
  const runAbs = path.join(root, prep.runDir);
  const rel = (p) => { const x = String(p); return x.startsWith(`${prep.runDir}/`) ? x.slice(prep.runDir.length + 1) : x; };
  const count = (st) => cases.filter((c) => c.status === st).length;
  const defects = [];
  let id = 0;
  for (const d of siteWide) defects.push({ id: ++id, title: d.title, severity: d.severity, scenario: 'site-wide', ...(hub?.storyKey ? { storyKey: hub.storyKey } : {}), steps: d.steps || [], expected: d.expected || '', actual: d.actual || '', evidence: (d.evidence || []).map(rel) });
  for (const c of cases) for (const d of c.defects || []) defects.push({ id: ++id, title: d.title, severity: d.severity, scenario: `${c.n}. ${c.name}`, spec: c.spec, ...(hub?.storyKey ? { storyKey: hub.storyKey } : {}), steps: d.steps || [], expected: d.expected || '', actual: d.actual || '', evidence: (d.evidence || []).map(rel) });
  const summary = {
    schemaVersion: 2,
    title: title || `${specFiles.map((f) => path.basename(f, '.md')).join(', ')} — ${new Date(t0).toISOString().slice(0, 10)}`,
    date: new Date(t0).toISOString().slice(0, 10),
    run: { startedAt: new Date(t0).toISOString(), endedAt: new Date().toISOString(), durationMs: Date.now() - t0, mode: 'sequential', environment: prep.environment || '', targetUrl: settings.targetUrl || prep.portalUrl || '', loginMode: prep.loginMode, sessions: [{ session: prep.session, spec: specFiles.join(', '), label: 'run' }], ...(hub ? { hub } : {}) },
    summary: { total, passed: count('passed'), failed: count('failed'), blocked: count('blocked'), naDescoped: 0, notRun: total - cases.filter((c) => c.status !== 'notrun').length, warnings: count('warning'), flaky: count('flaky') },
    testCases: cases.map((c) => ({ name: `${c.n}. ${c.name}`, spec: c.spec, ...(hub?.storyKey ? { storyKey: hub.storyKey } : {}), ...(c.spec ? { scenarioId: `${c.spec}#${c.n}` } : {}), note: c.note, ...(c.visualReview ? { visualReview: c.visualReview } : {}), status: c.status === 'notrun' ? 'notrun' : c.status, durationMs: c.durationMs, session: prep.session,
      screenshots: c.screenshots.map((p) => ({ path: rel(p), caption: path.basename(p) })),
      steps: c.steps.length ? c.steps.map((x) => ({ desc: String(x.desc || ''), status: String(x.status || c.status), note: String(x.note || '') })) : [{ desc: c.name, status: c.status, note: c.note }] })),
    defects,
  };
  fs.mkdirSync(runAbs, { recursive: true });
  fs.writeFileSync(path.join(runAbs, 'run-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const md = [
    `# Test report — ${summary.title}`, '',
    `- Environment: ${summary.run.environment || '—'} · target: ${summary.run.targetUrl || '—'} · login mode: ${summary.run.loginMode}`,
    `- Result: ${summary.summary.passed} passed · ${summary.summary.failed} failed · ${summary.summary.blocked} blocked · ${summary.summary.warnings} warnings${summary.summary.notRun ? ` · ${summary.summary.notRun} not run` : ''}${stopped ? ` — stopped early: ${stopped}` : ''}`,
    '', '| # | Test case | Verdict | Note |', '|---|---|---|---|',
    ...cases.map((c) => `| ${c.n} | ${c.name.replace(/\|/g, '/')} | ${c.status.toUpperCase()} | ${String(c.note || '').replace(/\|/g, '/')} |`),
    '', '## Defects', ...(defects.length ? defects.flatMap((d) => [`### ${d.id}. ${d.title}`, `- Severity: ${d.severity} · found by: ${d.scenario}`, ...(d.steps.length ? ['- Steps:', ...d.steps.map((x, i) => `  ${i + 1}. ${x}`)] : []), `- Expected: ${d.expected}`, `- Actual: ${d.actual}`, ...(d.evidence.length ? [`- Evidence: ${d.evidence.join(', ')}`] : []), '']) : ['None.']),
    '', '**Interactive report:** [extent-report.html](./extent-report.html)', '**Run summary (JSON):** [run-summary.json](./run-summary.json)', '',
  ].join('\n');
  fs.writeFileSync(path.join(runAbs, 'report.md'), md);
  return summary;
}

async function makeHtmlReport(root, runDir) {
  const script = path.join(PLUGIN_ROOT, 'skills', 'extent-report', 'scripts', 'make_html_report.js');
  await runCmd(root, process.execPath, [script, `${runDir}/run-summary.json`, `${runDir}/extent-report.html`], 60000);
}

// Run the plugin's own setup scripts for a card run and read the non-secret settings.
function prepareRun(root, specFiles, settings, forceBrowser = false) {
  const S = path.join(PLUGIN_ROOT, 'skills', 'test-execution', 'scripts');
  const call = (script, args) => {
    const r = spawnSync(process.execPath, [path.join(S, script), ...args], { cwd: root, encoding: 'utf8', timeout: 90000 });
    const line = String(r.stdout || '').trim().split('\n').pop();
    try { return JSON.parse(line); } catch { throw httpError(500, `${script} did not answer: ${String(r.stderr || r.stdout || '').trim().slice(0, 200)}`); }
  };
  const drivers = forceBrowser ? ['browser'] : (call('spec_drivers.js', specFiles).drivers || ['browser']);
  if (drivers.includes('mobile')) throw httpError(409, 'mobile specs run in the chat with /execute-mobile-test — not from the hub');
  if (drivers.includes('browser')) {
    const tools = call('preflight.js', ['--needs', drivers.join(',')]);
    if (!tools['playwright-cli'] || !tools['playwright-cli'].ok) throw httpError(409, 'the browser driver is not installed in this project — Setup → Install browser');
  }
  const init = call('init_run.js', []);
  const session = Object.keys(init.sessions || {})[0];
  if (!init.runDir || !session) throw httpError(500, 'init_run.js did not create a run folder');
  return { runDir: init.runDir, session, sessionDir: init.sessions[session].dir, drivers, ...runEnvironment(root, settings) };
}

function runEnvironment(root, settings) {
  const cfg = readJson(path.join(root, 'config', 'project.json'), {}) || {};
  const environment = settings.environment || cfg.defaultEnvironment || null;
  const env = environment ? readJson(path.join(root, 'environments', `${environment}.json`), {}) || {} : {};
  return { environment, portalUrl: env.portalUrl || null, userHandles: Object.keys(env.users || {}),
    loginMode: cfg.login?.mode === 'session' ? 'session' : 'fresh' };
}

function listSpecFiles(root, suite) {
  try { return fs.readdirSync(path.join(root, 'test', suite)).filter((f) => f.endsWith('.md') && f !== 'README.md').sort().map((f) => `test/${suite}/${f}`); } catch { return []; }
}

function runScope(root, specFiles, selected, settings) {
  const specs = [...specFiles].sort().map((spec) => ({
    spec, content: readText(path.join(root, spec), Infinity), cases: selected ? [...selected.get(spec)].sort((a, b) => a - b) : null,
  }));
  return { specs, ...runEnvironment(root, settings), target: settings.targetUrl,
    model: settings.models?.run, uiModel: settings.models?.uicheck, budget: settings.maxBudgetUsd };
}

function comparisonScope(scope, mode, settings) {
  const routing = mode !== 'parallel' && settings.modelRouting === 'smart'
    ? { routing: 'smart-v1', routineModel: settings.models.routine } : {};
  return hashOf({ ...scope, mode, ...routing });
}

function comparableRuns(root, runs, suite, settings) {
  if (!suite) return {};
  const history = runs.filter((r) => r.hub?.suite === suite && r.hub.scope && !r.hub.sourceRunId &&
    r.summary?.total > 0 && r.summary.notRun === 0 && (Number.isFinite(r.durationMs) || r.hub.usage))
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  if (!history.length) return {};
  let selected = null;
  if (Object.hasOwn(savedSuites.read(root), suite)) {
    try { selected = savedSuites.selection(root, suite); } catch { return {}; }
  }
  const specs = selected ? [...selected.keys()] : listSpecFiles(root, suite);
  if (!specs.length) return {};
  const comparisons = {};
  const scope = runScope(root, specs, selected, settings);
  for (const mode of (selected ? ['single', 'efficient'] : ['single', 'efficient', 'parallel'])) {
    const key = comparisonScope(scope, mode, settings);
    const last = history.find((r) => r.hub.scope === key);
    if (last) comparisons[mode] = { id: last.id, durationMs: last.durationMs, usage: last.hub.usage };
  }
  return comparisons;
}

function newestRunSince(root, sinceMs) {
  let names = [];
  try { names = fs.readdirSync(path.join(root, 'executions')); } catch { return null; }
  const dirs = names.filter((n) => n.startsWith('execu_'))
    .map((n) => ({ n, t: fs.statSync(path.join(root, 'executions', n)).mtimeMs }))
    .filter((d) => d.t >= sinceMs - 5000)
    .sort((a, b) => b.t - a.t);
  return dirs.length ? `executions/${dirs[0].n}` : null;
}

function readSummary(root, runDir) {
  try { return JSON.parse(fs.readFileSync(path.join(root, runDir, 'run-summary.json'), 'utf8')); } catch { return null; }
}

function countsLine(s) {
  if (!s) return '';
  const parts = [`${s.passed || 0} passed`, `${s.failed || 0} failed`, `${s.blocked || 0} blocked`];
  if (s.warnings) parts.push(`${s.warnings} warnings`);
  if (s.flaky) parts.push(`${s.flaky} flaky`);
  return parts.join(', ');
}

// All runs in executions/, newest first, from their run-summary.json.
function listRuns(root) {
  let names = [];
  try { names = fs.readdirSync(path.join(root, 'executions')); } catch { return []; }
  const runs = names.filter((n) => n.startsWith('execu_')).map((n) => {
    const dir = `executions/${n}`;
    const s = readSummary(root, dir);
    const has = (f) => fs.existsSync(path.join(root, dir, f));
    return {
      dir, id: n,
      title: s ? s.title : n,
      startedAt: s && s.run ? s.run.startedAt : null,
      durationMs: s && s.run ? s.run.durationMs : null,
      environment: s && s.run ? s.run.environment : null,
      hub: s?.run?.hub || null,
      summary: s ? s.summary : null,
      defects: (s?.defects || []).map(d => ({ id: d.id, title: d.title, severity: d.severity, scenario: d.scenario, spec: d.spec || null, storyKey: d.storyKey || s.run?.hub?.owners?.[d.spec] })),
      cases: (s?.testCases || []).map(t => ({ name: t.name, spec: t.spec || null, status: t.status,
        jira: s.run?.hub?.tickets?.[t.scenarioId] || t.jira || null,
        storyKey: t.storyKey || s.run?.hub?.owners?.[t.spec] || null })),
      report: has('extent-report.html') ? `${dir}/extent-report.html` : null,
      markdown: has('report.md') ? `${dir}/report.md` : null,
    };
  }).sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || b.id.localeCompare(a.id));
  const previousByWorkload = new Map();
  for (const run of [...runs].reverse()) {
    const key = run.hub?.workload;
    if (!key || !run.hub.usage || !run.summary?.total || run.summary.notRun !== 0) continue;
    run.previousUsage = previousByWorkload.get(key) || null;
    previousByWorkload.set(key, { id: run.id, usage: run.hub.usage, mode: run.hub.mode });
  }
  return runs;
}

// Suite folders under test/ with their spec files.
function listSuites(root) {
  let names = [];
  try { names = fs.readdirSync(path.join(root, 'test'), { withFileTypes: true }); } catch { return []; }
  return names.filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => {
      let specs = [];
      try { specs = fs.readdirSync(path.join(root, 'test', d.name)).filter((f) => f.endsWith('.md') && f !== 'README.md'); } catch { /* ignore */ }
      return { name: d.name, specs };
    }).filter((s) => s.specs.length);
}

module.exports = { comparableRuns, createPipeline, listRuns, listSuites, integrationEntries, normalizeCases, normalizeGaps, coverageReport, structuredFrom, realBrowser, PLUGIN_ROOT, STAGES };
