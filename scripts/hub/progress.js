#!/usr/bin/env node
// progress.js — how a running test reports one scenario to the QA Pilot Hub.
//
//   node progress.js --file .agentex/hub/stories/<KEY>/progress.json
//        --spec test/<suite>/<spec>.md --scenario <n>
//        --status running|passed|failed|blocked|warning|flaky|viewMismatch|na
//        [--note "<one line, no secrets>"] [--evidence <path under executions/>]
//
// The hub shows every scenario of the run as it happens. This script only ever writes
// the progress file it is pointed at, and refuses any other path. One JSON line out.
// Exit 0 = recorded · 2 = refused / bad usage.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STATUSES = ['running', 'passed', 'failed', 'blocked', 'warning', 'flaky', 'viewMismatch', 'na'];
const FILE_RE = /^\.agentex[\\/]hub[\\/]stories[\\/][A-Z][A-Z0-9_]*-\d+[\\/]progress\.json$/;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[++i];
  return a;
}

function run(argv, { cwd = process.cwd() } = {}) {
  const a = parseArgs(argv);
  const refuse = (message) => ({ code: 2, out: { ok: false, error: message } });
  if (!a.file || !a.spec || !a.scenario || !a.status) return refuse('usage: progress.js --file <progress.json> --spec <spec.md> --scenario <n> --status <status> [--note <text>] [--evidence <path>]');
  const rel = path.relative(cwd, path.resolve(cwd, a.file));
  if (!FILE_RE.test(rel)) return refuse('refusing: --file must be .agentex/hub/stories/<KEY>/progress.json inside the project');
  if (!STATUSES.includes(a.status)) return refuse(`status must be one of ${STATUSES.join(', ')}`);
  const n = Number(a.scenario);
  if (!Number.isInteger(n) || n < 1 || n > 999) return refuse('scenario must be the number from the spec\'s Scenarios list');
  if (!/^test[\\/][^\0]+\.md$/.test(a.spec) || a.spec.includes('..')) return refuse('spec must be a test/…md path');
  const file = path.resolve(cwd, rel);
  let doc = { scenarios: {} };
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  if (!doc.scenarios || typeof doc.scenarios !== 'object') doc.scenarios = {};
  const id = `${a.spec.replace(/\\/g, '/')}#${n}`;
  const now = new Date().toISOString();
  const cur = doc.scenarios[id] || {};
  const next = { ...cur, status: a.status };
  if (a.status === 'running') { next.startedAt = now; delete next.endedAt; } else { next.endedAt = cur.endedAt || now; if (!next.startedAt) next.startedAt = now; }
  if (a.note) next.note = String(a.note).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (a.evidence && /^executions[\\/]/.test(a.evidence) && !a.evidence.includes('..')) next.evidence = [...new Set([...(cur.evidence || []), a.evidence.replace(/\\/g, '/')])];
  doc.scenarios[id] = next;
  doc.updatedAt = now;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return { code: 0, out: { ok: true, scenario: id, status: a.status } };
}

module.exports = { run, STATUSES };

if (require.main === module) {
  const { code, out } = run(process.argv.slice(2));
  console.log(JSON.stringify(out));
  process.exitCode = code;
}
