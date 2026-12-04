'use strict';
// QA Pilot Hub — live test cases of a run.
//
// A run's scenarios are known BEFORE it starts (parsed from the spec files), so the hub
// can list them all as "pending" straight away. While the run goes, Claude reports each
// scenario through scripts/hub/progress.js into a small progress file; when the run ends,
// its run-summary.json is authoritative. Bugs (the run's defects, and the Jira bugs filed
// for them) hang under the scenario that found them.
//
// Everything here is pure data in / data out, so it is easy to test.

const fs = require('node:fs');
const path = require('node:path');

const STATUSES = ['pending', 'running', 'passed', 'failed', 'blocked', 'warning', 'flaky', 'viewMismatch', 'na', 'notrun'];
const FINAL = new Set(['passed', 'failed', 'blocked', 'warning', 'flaky', 'viewMismatch', 'na']);
const JIRA_KEY = /\[([A-Z][A-Z0-9_]*-\d+)\]/;

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase().replace(/^\d+[.)]\s*/, '').replace(/\*\*|__|`/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// "## Scenarios" numbered list → [{n, name, jira}]. Handles the generated format
// ("1. **condition** [PROJ-71] _(covers…)_") and hand-written ones ("1. **Name** — …",
// "1. Plain sentence").
function parseSpecScenarios(text) {
  const lines = String(text || '').split(/\r?\n/);
  let from = lines.findIndex((l) => /^##\s+scenarios\b/i.test(l));
  let to = lines.length;
  if (from >= 0) { const next = lines.slice(from + 1).findIndex((l) => /^##\s+/.test(l)); if (next >= 0) to = from + 1 + next; from += 1; } else from = 0;
  const out = [];
  let inFence = false;
  for (const line of lines.slice(from, to)) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^(\d+)\.\s+(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[2];
    const bold = /^\*\*(.+?)\*\*/.exec(rest);
    const jira = JIRA_KEY.exec(rest);
    const name = clean(bold ? bold[1] : rest.split(/\s[—–-]\s/)[0]).slice(0, 140);
    if (name) out.push({ n: Number(m[1]), name, jira: jira ? jira[1] : null });
  }
  return out;
}

// The text of each scenario (its numbered line plus the indented lines under it), and the
// spec's header (Target/env/Type/Jira lines) — what one test-case session needs to see.
function scenarioBlocks(text) {
  const lines = String(text || '').split(/\r?\n/);
  const header = [];
  for (const l of lines) { if (/^##\s/.test(l)) break; if (/^(Target|env|Type|Jira|Epic|Drivers):/i.test(l)) header.push(l.trim()); }
  let from = lines.findIndex((l) => /^##\s+scenarios\b/i.test(l));
  from = from < 0 ? 0 : from + 1;
  const blocks = [];
  let cur = null;
  for (const l of lines.slice(from)) {
    if (/^##\s/.test(l)) break;
    const m = /^(\d+)\.\s+/.exec(l);
    if (m) { if (cur) blocks.push(cur); cur = { n: Number(m[1]), lines: [l] }; } else if (cur && (l.trim() === '' || /^\s/.test(l))) cur.lines.push(l);
  }
  if (cur) blocks.push(cur);
  const meta = new Map(parseSpecScenarios(text).map((s) => [s.n, s]));
  return {
    header,
    stateful: /\bstateful\b/i.test(text),
    blocks: blocks.map((b) => ({ n: b.n, name: (meta.get(b.n) || {}).name || `Scenario ${b.n}`, jira: (meta.get(b.n) || {}).jira || null, text: b.lines.join('\n').replace(/\s+$/, '') })),
  };
}

// All scenarios of the specs a run will execute, in order.
function scenariosFor(root, specFiles) {
  const rows = [];
  for (const spec of specFiles) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, spec), 'utf8'); } catch { continue; }
    for (const s of parseSpecScenarios(text)) rows.push({ id: `${spec}#${s.n}`, spec, n: s.n, name: s.name, jira: s.jira });
  }
  return rows;
}

// Find the scenario a free-text name ("2. Submit a review", "max length") belongs to.
function matchScenario(rows, name, spec) {
  const pool = spec ? rows.filter((r) => r.spec === spec) : rows;
  const lead = /^\s*(\d+)[.)]/.exec(String(name || ''));
  if (lead) { const byNum = pool.find((r) => r.n === Number(lead[1])); if (byNum) return byNum; }
  const t = norm(name);
  if (!t) return null;
  return pool.find((r) => norm(r.name) === t) || pool.find((r) => norm(r.name).includes(t) || t.includes(norm(r.name))) || null;
}

// Resolve a recorded result against current specs without guessing across files, or
// treating a reused scenario number as the same test after the title changes.
function recordedScenario(rows, result) {
  if (typeof result.spec !== 'string' || typeof result.name !== 'string' || !result.spec || !result.name) return null;
  const lead = /^\s*(\d+)[.)]/.exec(result.name);
  const title = clean(result.name.replace(/^\s*\d+[.)]\s*/, '')).replace(/\*\*|__|`/g, '');
  const candidates = rows.filter((r) => r.spec === result.spec &&
    (!result.scenarioId || r.id === result.scenarioId) &&
    clean(r.name.replace(/^\s*\d+[.)]\s*/, '')).replace(/\*\*|__|`/g, '') === title);
  // Scenario numbers are presentation details: a case can move when a spec is
  // edited. Prefer the exact title, then use the old number only as a tie-breaker
  // for duplicate titles. This keeps retries and Jira defects trustworthy after
  // reorder while refusing ambiguous matches.
  if (candidates.length === 1) return candidates[0];
  if (lead) {
    const numbered = candidates.filter((r) => r.n === Number(lead[1]));
    if (numbered.length === 1) return numbered[0];
  }
  return null;
}

// summary.testCases → status per scenario id.
function statusFromSummary(rows, summary) {
  const by = new Map();
  for (const tc of (summary && summary.testCases) || []) {
    const r = tc.spec ? recordedScenario(rows, tc) : (() => {
      const candidates = rows.filter((r) => recordedScenario([r], { ...tc, spec: r.spec }));
      return candidates.length === 1 ? candidates[0] : null;
    })();
    if (r && STATUSES.includes(tc.status)) by.set(r.id, tc);
  }
  return by;
}

// Every screenshot a run has written so far (project-relative), for live display.
function screenshotsIn(root, runDir) {
  if (!runDir) return [];
  const out = [];
  let sessions = [];
  try { sessions = fs.readdirSync(path.join(root, runDir, 'browser-sessions')); } catch { return out; }
  for (const s of sessions) {
    let files = [];
    try { files = fs.readdirSync(path.join(root, runDir, 'browser-sessions', s, 'screenshots')); } catch { continue; }
    for (const f of files.sort()) if (/\.(png|jpe?g)$/i.test(f)) out.push(`${runDir}/browser-sessions/${s}/screenshots/${f}`);
  }
  return out;
}

// Final live view: rows with status, note, evidence, bugs.
//   L        {rows:[…scenario rows…], startedAt}
//   progress {scenarios: {id: {status, note, startedAt, endedAt, evidence[]}}}
//   summary  run-summary.json of the finished run (optional)
//   filed    [{defectKey, key, url}]   Jira bugs already filed for the run's defects
//   runDir   the run folder (project-relative): screenshot paths in the summary are relative to it
//   shots    screenshotsIn(root, runDir) — files named s<N>-… are shown under scenario N while running
function buildLive({ L, progress, summary, filed = [], finished = false, runDir = null, shots = [] }) {
  if (!L) return null;
  const inRun = (p) => {
    if (typeof p !== 'string' || !p || path.isAbsolute(p) || p.split('/').includes('..')) return null;
    if (!runDir) return p;
    if (/^executions\//.test(p)) return p.startsWith(`${runDir}/`) ? p : null;
    return `${runDir}/${p.replace(/^\.\//, '')}`;
  };
  const oneSpec = new Set(L.rows.map((r) => r.spec)).size <= 1;
  const prog = (progress && progress.scenarios) || {};
  const fromSummary = summary ? statusFromSummary(L.rows, summary) : new Map();
  const defects = ((summary && summary.defects) || []).map((d, i) => ({ key: String(d.id != null ? d.id : i + 1), title: d.title, severity: d.severity, scenario: d.scenario || null, spec: d.spec || null, expected: d.expected, actual: d.actual, evidence: (d.evidence || []).map(inRun).filter(Boolean) }));
  const rows = L.rows.map((r) => {
    const p = prog[r.id] || {};
    const s = r.result || fromSummary.get(r.id);
    const steps = Array.isArray(s?.steps) ? s.steps : [];
    let status = STATUSES.includes(s?.status) ? s.status : STATUSES.includes(p.status) ? p.status : finished ? 'notrun' : 'pending';
    if (finished && (status === 'running' || status === 'pending')) status = 'notrun'; // the run ended before reaching it
    return {
      id: r.id, spec: r.spec, n: r.n, name: r.name, jira: r.jira,
      status, note: p.note || s?.note || null, startedAt: p.startedAt || s?.startedAt || null, endedAt: p.endedAt || s?.endedAt || null,
      steps,
      ...(s?.visualReview ? { visualReview: s.visualReview } : {}),
      blockedBy: s?.blockedBy || null,
      durationMs: s && s.durationMs ? s.durationMs : p.startedAt && p.endedAt ? Date.parse(p.endedAt) - Date.parse(p.startedAt) : null,
      evidence: [...new Set([
        ...(p.evidence || []),
        ...((s && s.screenshots) || []).map((x) => inRun(x.path)).filter(Boolean),
        ...steps.flatMap((x) => (x.evidence || []).map((e) => inRun(typeof e === 'string' ? e : e.path))).filter(Boolean),
        ...(oneSpec ? shots.filter((f) => new RegExp(`/s${r.n}[-_.][^/]*$`).test(f)) : []),
      ])],
      bugs: [],
    };
  });
  const orphan = [];
  for (const d of defects) {
    const candidates = d.scenario ? L.rows.filter((r) => recordedScenario([r], { name: d.scenario, spec: d.spec || r.spec })) : [];
    const row = candidates.length === 1 ? candidates[0] : null;
    const f = filed.find((x) => x.defectKey === d.key) || null;
    const bug = { ...d, filed: f ? { key: f.key, url: f.url } : null };
    const target = row && rows.find((r) => r.id === row.id);
    if (target) target.bugs.push(bug); else orphan.push(bug);
  }
  // A running scenario with progress reports counts as live; the counts feed the header.
  const counts = { total: rows.length };
  for (const st of STATUSES) counts[st] = rows.filter((r) => r.status === st).length;
  counts.done = rows.filter((r) => FINAL.has(r.status)).length;
  return { rows, orphanBugs: orphan, counts, startedAt: L.startedAt || null, durationMs: summary?.run?.durationMs ?? null, finished };
}

// For a run folder: which Jira test-case key belongs to the scenario a defect came from.
function testCaseKeyFor(root, summary, defect) {
  if (!defect || !defect.scenario) return null;
  const tcs = (summary && summary.testCases) || [];
  const tc = tcs.find((t) => matchScenario([{ id: 'x', spec: t.spec, n: 0, name: t.name }], defect.scenario)) || null;
  const specs = [...new Set(tcs.map((t) => t.spec).filter(Boolean))];
  const rows = scenariosFor(root, tc && tc.spec ? [tc.spec] : specs);
  const r = matchScenario(rows, tc ? tc.name : defect.scenario, tc && tc.spec ? tc.spec : undefined) || matchScenario(rows, defect.scenario);
  return r && r.jira ? r.jira : null;
}

module.exports = { parseSpecScenarios, scenarioBlocks, scenariosFor, matchScenario, buildLive, screenshotsIn, testCaseKeyFor, recordedScenario, statusFromSummary, STATUSES, FINAL };
