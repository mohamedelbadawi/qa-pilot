#!/usr/bin/env node
// story_context.js — the read half of the story-to-test flow: one Jira story plus
// everything around it that a QA review needs, in ONE JSON line.
//
//   node story_context.js --id <KEY> [--no-epic] [--max-chars <n>]
//
// Reads (all free, zero writes):
//   1. the story itself            getWorkItem(KEY)  (renderedFields expanded)
//   2. its parent (usually the epic) getWorkItem(parent.key) — skipped with --no-epic
//      or when the story has no parent
//   3. linked issues and sub-tasks — taken from the story read itself (fields.issuelinks,
//      fields.subtasks): ZERO extra requests.
//
// Rich-text fields arrive as server-rendered HTML; this script turns them into plain
// text (links kept as "text (url)") so the agent reads a fraction of the bytes, and it
// lists every link it found under `links` so design references (Figma etc.) are not lost.
// Long texts are cut at --max-chars (default 6000) with `truncated: true`.
//
// Built on the tracker layer (scripts/lib/tracker/): Node's built-in fetch, credentials
// read from .env by the adapter and sent only in the Authorization header — never
// printed. Jira only: an ADO-configured project is refused upfront (exit 2).
//
// Output: ONE JSON line. Exit 0 = ok · 1 = tracker/transport error · 2 = bad usage,
// not configured, wrong provider, or the key is not a story.
'use strict';

const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', '..', 'scripts', 'lib', 'tracker');
const { resolveTracker, TrackerError } = require(path.join(LIB, 'index.js'));

const DEFAULT_MAX_CHARS = 6000;
const USAGE = 'usage: story_context.js --id <KEY> [--no-epic] [--max-chars <n>]';

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--id') a.id = argv[++i];
    else if (t === '--no-epic') a.noEpic = true;
    else if (t === '--max-chars') a.maxChars = Number(argv[++i]);
    else a._.push(t);
  }
  return a;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k in ENTITIES) return ENTITIES[k];
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
    return m;
  });
}

// HTML → readable plain text. Block tags become line breaks, list items become "- ",
// table cells are separated by " | ", anchors keep their target as "text (url)".
// Returns { text, links } — links are the unique hrefs in document order.
function htmlToText(html) {
  if (html === null || html === undefined) return { text: null, links: [] };
  const links = [];
  let s = String(html);
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<a\b[^>]*?href\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (m, q, h1, h2, inner) => {
    const href = decodeEntities(h1 !== undefined ? h1 : h2 || '');
    if (href && !links.includes(href)) links.push(href);
    const label = inner.replace(/<[^>]+>/g, '').trim();
    const labelText = decodeEntities(label);
    return labelText && labelText !== href ? `${label} (${href})` : href;
  });
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/(td|th)>/gi, ' | ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(p|div|tr|ul|ol|h[1-6]|table|thead|tbody|blockquote|pre)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\| *\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ');
  return { text: s.trim() || null, links };
}

function clip(text, max) {
  if (!text || text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

// One issue's QA-relevant facts. `acField` is the configured acceptance-criteria field id.
function summarizeIssue(raw, { acField, maxChars, webUrl }) {
  const f = (raw && raw.fields) || {};
  const rf = (raw && raw.renderedFields) || {};
  const key = raw && raw.key;
  const desc = htmlToText(rf.description);
  const ac = acField ? htmlToText(rf[acField]) : { text: null, links: [] };
  const d = clip(desc.text, maxChars);
  const a = clip(ac.text, maxChars);
  const links = [...new Set([...desc.links, ...ac.links])];
  return {
    id: key || null,
    type: (f.issuetype || {}).name || null,
    title: f.summary || null,
    state: (f.status || {}).name || null,
    url: key ? webUrl(key) : null,
    priority: (f.priority || {}).name || null,
    labels: Array.isArray(f.labels) ? f.labels : [],
    components: Array.isArray(f.components) ? f.components.map((c) => c && c.name).filter(Boolean) : [],
    fixVersions: Array.isArray(f.fixVersions) ? f.fixVersions.map((v) => v && v.name).filter(Boolean) : [],
    description: d.text,
    acceptanceCriteria: a.text,
    ...(d.truncated || a.truncated ? { truncated: true } : {}),
    links,
    attachments: Array.isArray(f.attachment)
      ? f.attachment.map((x) => ({ filename: x && x.filename, mimeType: x && x.mimeType })).filter((x) => x.filename)
      : [],
  };
}

// fields.issuelinks → [{ relation, id, type, title, state }] — the relation is the
// phrase Jira shows on the story ("blocks", "is blocked by", "relates to", …).
function summarizeLinks(issuelinks) {
  if (!Array.isArray(issuelinks)) return [];
  return issuelinks.map((l) => {
    const t = (l && l.type) || {};
    const other = l.outwardIssue || l.inwardIssue || {};
    const of = other.fields || {};
    return {
      relation: l.outwardIssue ? t.outward || t.name || null : t.inward || t.name || null,
      id: other.key || null,
      type: (of.issuetype || {}).name || null,
      title: of.summary || null,
      state: (of.status || {}).name || null,
    };
  }).filter((x) => x.id);
}

function summarizeSubtasks(subtasks) {
  if (!Array.isArray(subtasks)) return [];
  return subtasks.map((s) => {
    const sf = (s && s.fields) || {};
    return { id: (s || {}).key || null, title: sf.summary || null, state: (sf.status || {}).name || null };
  }).filter((x) => x.id);
}

async function run(argv, { cwd = process.cwd(), fetch } = {}) {
  const args = parseArgs(argv);
  try {
    if (!args.id) return { code: 2, out: { ok: false, error: { message: `--id is required. ${USAGE}` } } };
    const maxChars = Number.isFinite(args.maxChars) && args.maxChars > 0 ? args.maxChars : DEFAULT_MAX_CHARS;
    const adapter = resolveTracker(cwd, { fetch });
    if (adapter.name !== 'jira') {
      return { code: 2, out: { ok: false, error: { message: `story-to-test reads Jira stories; this project's tracker is "${adapter.name}". Use /design-test for Azure DevOps.` } } };
    }
    const cfg = adapter.config;
    const opts = { acField: cfg.acceptanceCriteriaField, maxChars, webUrl: adapter.webUrl };

    const raw = await adapter.getWorkItem(args.id);
    const f = (raw && raw.fields) || {};
    const type = (f.issuetype || {}).name || null;
    if (type !== cfg.storyType) {
      return { code: 2, out: { ok: false, error: { message: `${args.id} is a "${type || '?'}", not a "${cfg.storyType}" — ask the user for a story key (jira.storyType in config/project.json sets the type)` } } };
    }
    const story = summarizeIssue(raw, opts);

    let parent = null;
    const parentRef = f.parent && f.parent.key;
    if (parentRef && !args.noEpic) {
      const praw = await adapter.getWorkItem(parentRef);
      parent = summarizeIssue(praw, opts);
    } else if (parentRef) {
      const pf = f.parent.fields || {};
      parent = { id: parentRef, type: (pf.issuetype || {}).name || null, title: pf.summary || null, state: (pf.status || {}).name || null, url: adapter.webUrl(parentRef), skipped: true };
    }

    return {
      code: 0,
      out: {
        ok: true,
        story,
        epic: parent,
        linkedIssues: summarizeLinks(f.issuelinks),
        subtasks: summarizeSubtasks(f.subtasks),
        ...(cfg.acceptanceCriteriaField ? {} : { note: 'no jira.acceptanceCriteriaField configured — the acceptance criteria are inside the description' }),
      },
    };
  } catch (e) {
    if (e instanceof TrackerError) {
      return { code: 1, out: { ok: false, error: { message: e.message, op: e.op, status: e.status, serverMessage: e.serverMessage, ...(e.credentialHint ? { credentialHint: e.credentialHint } : {}) } } };
    }
    return { code: e.exitCode === 2 ? 2 : 1, out: { ok: false, error: { message: e.message } } };
  }
}

module.exports = { run, htmlToText, summarizeLinks };

if (require.main === module) {
  run(process.argv.slice(2)).then(({ code, out }) => {
    console.log(JSON.stringify(out));
    process.exitCode = code;
  });
}
