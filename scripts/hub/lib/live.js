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

// summary.testCases → status per scenario id (by spec + number/name).
function statusFromSummary(rows, summary) {
  const by = new Map();
  for (const tc of (summary && summary.testCases) || []) {
    const r = matchScenario(rows, tc.name, tc.spec || undefined) || matchScenario(rows, tc.name);
    if (r && STATUSES.includes(tc.status)) by.set(r.id, { status: tc.status, name: tc.name, durationMs: tc.durationMs || null, steps: tc.steps || [], screenshots: tc.screenshots || [] });
  }
  return by;
}

// Final live view: rows with status, note, evidence, bugs.
//   L        {rows:[…scenario rows…], startedAt}
//   progress {scenarios: {id: {status, note, startedAt, endedAt, evidence[]}}}
//   summary  run-summary.json of the finished run (optional)
//   filed    [{defectKey, key, url}]   Jira bugs already filed for the run's defects
function buildLive({ L, progress, summary, filed = [], finished = false }) {
  if (!L) return null;
  const prog = (progress && progress.scenarios) || {};
  const fromSummary = summary ? statusFromSummary(L.rows, summary) : new Map();
  const defects = ((summary && summary.defects) || []).map((d, i) => ({ key: String(d.id != null ? d.id : i + 1), title: d.title, severity: d.severity, scenario: d.scenario || null }));
  const rows = L.rows.map((r) => {
    const p = prog[r.id] || {};
    const s = fromSummary.get(r.id);
    let status = s ? s.status : p.status && STATUSES.includes(p.status) ? p.status : finished ? 'notrun' : 'pending';
    if (finished && (status === 'running' || status === 'pending')) status = 'notrun'; // the run ended before reaching it
    return {
      ...r, status, note: p.note || null, startedAt: p.startedAt || null, endedAt: p.endedAt || null,
      durationMs: s && s.durationMs ? s.durationMs : p.startedAt && p.endedAt ? Date.parse(p.endedAt) - Date.parse(p.startedAt) : null,
      evidence: [...new Set([...(p.evidence || []), ...((s && s.screenshots) || []).map((x) => x.path).filter(Boolean)])],
      bugs: [],
    };
  });
  const orphan = [];
  for (const d of defects) {
    const row = d.scenario ? matchScenario(L.rows, d.scenario) : null;
    const f = filed.find((x) => x.defectKey === d.key) || null;
    const bug = { ...d, filed: f ? { key: f.key, url: f.url } : null };
    const target = row && rows.find((r) => r.id === row.id);
    if (target) target.bugs.push(bug); else orphan.push(bug);
  }
  // A running scenario with progress reports counts as live; the counts feed the header.
  const counts = { total: rows.length };
  for (const st of STATUSES) counts[st] = rows.filter((r) => r.status === st).length;
  counts.done = rows.filter((r) => FINAL.has(r.status)).length;
  return { rows, orphanBugs: orphan, counts, startedAt: L.startedAt || null, finished };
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

module.exports = { parseSpecScenarios, scenariosFor, matchScenario, buildLive, testCaseKeyFor, statusFromSummary, STATUSES, FINAL };
