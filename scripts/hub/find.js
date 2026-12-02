#!/usr/bin/env node
// find.js — find elements in a saved playwright-cli snapshot without reading the whole file.
//
//   node find.js <snapshot.yml> "<text>" [--max 10]
//
// A snapshot is ~40 KB (≈10k tokens); reading it into a conversation is the single biggest
// cost of a test run. This prints at most --max short lines, one per matching element:
//
//   e47   link "here"  [clickable]
//   f2e12 button "Proceed To Checkout"  [clickable] [in a frame]
//
// The ref is the element's own `[ref=…]`, or — for a `- text: …` line, which has none — the
// nearest enclosing element above it (preferring a clickable one). Matching is
// case-insensitive on the element's name/text, or on its type (link, button, spinbutton…).
// Exit 0 (with matches, or a "no element" hint), 2 on bad usage.
'use strict';

const fs = require('node:fs');

const indentOf = (l) => l.length - l.trimStart().length;
const refOf = (l) => { const m = /\[ref=([a-z]\d*e\d+|e\d+|[a-z0-9]+)\]/i.exec(l); return m ? m[1] : null; };
// `- link "Add to cart" [ref=e1]` → role "link", name "Add to cart"; `- text: Home` → role "text", name "Home"
function describe(l) {
  const t = l.trim().replace(/^-\s*/, '');
  const quoted = /^([a-zA-Z]+)\s+"([^"]*)"/.exec(t);
  if (quoted) return { role: quoted[1], name: quoted[2] };
  const colon = /^([a-zA-Z/]+)(?:\s+\[[^\]]*\])*\s*:\s*(.+)$/.exec(t);
  if (colon) return { role: colon[1], name: colon[2].trim() };
  const bare = /^([a-zA-Z]+)/.exec(t);
  return { role: bare ? bare[1] : '?', name: '' };
}

function find(text, query, max = 10) {
  const lines = String(text).split(/\r?\n/);
  const q = String(query).toLowerCase().trim();
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const d = describe(lines[i]);
    if (d.role === '/url') continue;
    // match the visible text, or an element type ("spinbutton", "link", "textbox"…)
    const byText = d.name && d.name.toLowerCase().includes(q);
    const byRole = d.role.toLowerCase() === q && refOf(lines[i]);
    if (!byText && !byRole) continue;
    let ref = refOf(lines[i]);
    let line = lines[i];
    if (!ref) {
      // Walk up to the enclosing element; prefer the first clickable ancestor within 4 levels.
      const ind = indentOf(lines[i]);
      let firstRef = null;
      for (let j = i - 1, levels = 0; j >= 0 && levels < 6; j--) {
        if (indentOf(lines[j]) >= ind) continue;
        levels++;
        const r = refOf(lines[j]);
        if (r && !firstRef) firstRef = { ref: r, line: lines[j] };
        if (r && /cursor=pointer/.test(lines[j])) { ref = r; line = lines[j]; break; }
        if (indentOf(lines[j]) === 0) break;
      }
      if (!ref && firstRef) ({ ref, line } = firstRef);
    }
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const owner = describe(line);
    const label = owner.name && owner.name !== d.name ? `${owner.role} "${owner.name}" › "${d.name}"` : `${owner.role} "${d.name}"`;
    out.push(`${ref.padEnd(6)} ${label.slice(0, 120)}${/cursor=pointer/.test(line) ? '  [clickable]' : ''}${/^f\d+e/.test(ref) ? '  [in a frame]' : ''}`);
  }
  return out;
}

function run(argv) {
  const [file, query, ...rest] = argv;
  if (!file || !query) return { code: 2, out: 'usage: find.js <snapshot.yml> "<text>" [--max 10]' };
  const i = rest.indexOf('--max');
  const max = i >= 0 ? Math.max(1, Math.min(30, Number(rest[i + 1]) || 10)) : 10;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { code: 2, out: `cannot read ${file}: ${e.message}` }; }
  const hits = find(text, query, max);
  // Not an error: say so plainly (exit 0) so it is not counted as a failed command.
  if (!hits.length) return { code: 0, out: `no element with "${query}" — take a new snapshot after navigating, or try a shorter part of the visible text` };
  return { code: 0, out: hits.join('\n') };
}

module.exports = { find, run, describe };

if (require.main === module) {
  const { code, out } = run(process.argv.slice(2));
  console.log(out);
  process.exitCode = code;
}
