#!/usr/bin/env node
// QA Pilot Hub — a local dashboard that runs the whole story-to-test flow from the
// browser and tracks every story, stage, test case, run and defect.
//
//   node <plugin>/scripts/hub/server.js [--port=7380] [--no-open] [--claude=<path>]
//
// Run it from your project folder (where config/ and test/ live). It serves
// http://127.0.0.1:<port>/ only — never another interface — and every API call must
// carry this launch's random token, so other sites open in your browser cannot use it.
// Background stages run Claude Code (`claude -p`) with your own Claude login.
//
// Ctrl+C stops it. State is kept in .agentex/hub/ and survives restarts.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');

const { createStore, normalizeKey, STAGES, STAGE_LABELS } = require('./lib/store.js');
const { createPipeline, listRuns, listSuites, PLUGIN_ROOT } = require('./lib/stages.js');
const { runClaude } = require('./lib/claude_runner.js');

const HOST = '127.0.0.1';
const UI_FILE = path.join(__dirname, 'ui', 'index.html');
const MAX_BODY = 1024 * 1024;
const FILE_ROOTS = ['executions', 'test'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.log': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function createHub({ projectRoot, port = 7380, token = crypto.randomBytes(24).toString('hex'), claudeBin = 'claude', spawn, env, fetch } = {}) {
  const store = createStore(projectRoot);
  store.recoverInterrupted();
  const clients = new Set();
  const emit = (ev) => {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) { try { res.write(data); } catch { clients.delete(res); } }
  };
  const pipeline = createPipeline({ store, emit, claudeBin, spawn, env, fetch });
  let claudeCheck = null;

  const sendJson = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(Object.assign(new Error('request too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(Object.assign(new Error('the body is not JSON'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  // Presence checks only — no secret value ever leaves this function.
  function setupStatus() {
    let pc;
    try { pc = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'project_config.js')); } catch { pc = null; }
    const cfg = pc ? pc.loadProjectConfig(projectRoot) : {};
    const jira = cfg.jira || {};
    const envHas = (n) => !!(pc && pc.readEnvVar(projectRoot, n));
    const has = (p) => fs.existsSync(path.join(projectRoot, p));
    let envs = [];
    try { envs = fs.readdirSync(path.join(projectRoot, 'environments')).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')); } catch { /* none */ }
    return {
      projectRoot,
      projectName: cfg.name || path.basename(projectRoot),
      initialized: has('config/project.json'),
      jira: { site: jira.site || null, project: jira.project || null, configured: !!(jira.site && jira.project), email: envHas('JIRA_EMAIL'), token: envHas('JIRA_API_TOKEN') },
      tracker: cfg.jira ? 'jira' : cfg.azure ? 'azure' : null,
      defaultEnvironment: cfg.defaultEnvironment || null,
      environments: envs,
      playwright: has('node_modules/.bin/playwright-cli') || has('node_modules/@playwright/cli'),
      conventions: has('.agentex/test-template.md'),
      permissions: has('.claude/settings.json'),
      claude: claudeCheck,
    };
  }

  async function jiraSearch(q) {
    const { resolveTracker } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'tracker', 'index.js'));
    const adapter = resolveTracker(projectRoot, { fetch });
    if (adapter.name !== 'jira') throw Object.assign(new Error('the configured tracker is not Jira'), { status: 409 });
    const quote = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`;
    const parts = [`project = ${quote(adapter.config.project)}`, `issuetype = ${quote(adapter.config.storyType)}`];
    const text = String(q || '').trim().slice(0, 100);
    if (/^[A-Z][A-Z0-9_]*-\d+$/i.test(text)) parts.push(`key = ${quote(text.toUpperCase())}`);
    else if (text) parts.push(`text ~ ${quote(text)}`);
    const r = await adapter.query(`${parts.join(' AND ')} ORDER BY updated DESC`, { fields: ['summary', 'status', 'parent', 'sprint'], limit: 40 });
    return (r.issues || []).map((i) => ({
      key: i.key, title: (i.fields || {}).summary, state: ((i.fields || {}).status || {}).name,
      epic: (i.fields || {}).parent ? { id: i.fields.parent.key, title: ((i.fields.parent.fields || {}).summary) || null } : null,
      tracked: store.hasStory(i.key),
    }));
  }

  function checkClaude() {
    const started = Date.now();
    const { done } = runClaude(
      { prompt: 'Reply with the single word OK.', model: 'haiku', tools: '', maxBudgetUsd: 0.05 },
      { cwd: projectRoot, claudeBin, spawn, env },
    );
    return done.then((r) => {
      claudeCheck = { ok: r.ok, error: r.ok ? null : r.error, checkedAt: new Date().toISOString(), ms: Date.now() - started };
      emit({ type: 'setup' });
      return claudeCheck;
    });
  }

  function serveFile(res, rel) {
    const clean = path.normalize(String(rel || '')).replace(/^([/\\])+/, '');
    const abs = path.resolve(projectRoot, clean);
    const top = path.relative(projectRoot, abs).split(path.sep)[0];
    if (!FILE_ROOTS.includes(top) || path.relative(projectRoot, abs).startsWith('..')) { sendJson(res, 403, { error: 'only files under executions/ and test/ are served' }); return; }
    if (/(^|[\\/])\.(env|auth)/.test(clean)) { sendJson(res, 403, { error: 'refused' }); return; }
    let stat; try { stat = fs.statSync(abs); } catch { sendJson(res, 404, { error: 'not found' }); return; }
    if (!stat.isFile()) { sendJson(res, 404, { error: 'not a file' }); return; }
    const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(abs).pipe(res);
  }

  function storyView(key) {
    const st = store.getStory(key);
    const art = (n) => store.readArtifact(key, n);
    const logs = {};
    for (const s of STAGES) logs[s] = store.readLog(key, s).split('\n').filter(Boolean).slice(-300);
    return {
      ...st, running: pipeline.jobs.has(st.key) ? pipeline.jobs.get(st.key).stage : null,
      context: art('context'), gaps: art('gaps'), answers: art('answers'), cases: art('cases'),
      selection: art('selection'), plan: art('plan'), created: art('created'), logs,
    };
  }

  function overview() {
    const stories = store.listStories().map((s) => ({
      key: s.key, title: s.title, url: s.url, epic: s.epic, updatedAt: s.updatedAt, suiteOnly: s.suiteOnly || null,
      stages: Object.fromEntries(STAGES.map((n) => [n, s.stages[n].status])),
      running: pipeline.jobs.has(s.key) ? pipeline.jobs.get(s.key).stage : null,
      cost: STAGES.reduce((a, n) => a + (Number(s.stages[n].costUsd) || 0), 0),
      gaps: s.stages.gaps.count || 0, cases: s.stages.cases.count || 0, created: s.stages.create.created || 0,
      lastRun: s.stages.run.summary || null, lastRunDir: s.stages.run.runDir || null,
    }));
    return { stages: STAGES, labels: STAGE_LABELS, stories, runs: listRuns(projectRoot), suites: listSuites(projectRoot), settings: store.settings(), setup: setupStatus() };
  }

  // ── routes ─────────────────────────────────────────────────────────────
  async function api(req, res, url) {
    const m = req.method;
    const p = url.pathname;
    const seg = p.split('/').filter(Boolean); // ['api', …]
    const body = m === 'POST' || m === 'PUT' ? await readBody(req) : {};

    if (m === 'GET' && p === '/api/overview') return sendJson(res, 200, overview());
    if (m === 'GET' && p === '/api/setup') return sendJson(res, 200, setupStatus());
    if (m === 'POST' && p === '/api/setup/check-claude') return sendJson(res, 200, await checkClaude());
    if (m === 'GET' && p === '/api/jira/search') return sendJson(res, 200, { issues: await jiraSearch(url.searchParams.get('q')) });
    if (m === 'PUT' && p === '/api/settings') { const s = store.saveSettings(body); emit({ type: 'settings' }); return sendJson(res, 200, s); }
    if (m === 'POST' && p === '/api/suites/run') return sendJson(res, 202, pipeline.runSuite(String(body.suite || ''), { mode: body.mode }));
    if (m === 'POST' && p === '/api/stories') {
      const st = pipeline.addStory(normalizeKey(body.key));
      if (body.start !== false && st.stages.context.status === 'pending') pipeline.context(st.key).catch(() => {});
      return sendJson(res, 201, st);
    }

    if (seg[1] === 'stories' && seg[2]) {
      const key = normalizeKey(decodeURIComponent(seg[2]));
      const action = seg[3];
      if (m === 'GET' && !action) return sendJson(res, 200, storyView(key));
      store.getStory(key); // 404 for an untracked key
      if (m !== 'POST' && !(m === 'PUT' && action === 'cases')) return sendJson(res, 405, { error: 'method not allowed' });
      switch (action) {
        case 'context': pipeline.context(key).catch(() => {}); return sendJson(res, 202, { started: 'context' });
        case 'gaps': return sendJson(res, 202, pipeline.gaps(key));
        case 'answers': return sendJson(res, 200, pipeline.saveAnswers(key, body.answers));
        case 'cases':
          if (m === 'PUT') return sendJson(res, 200, pipeline.updateCase(key, seg[4], body));
          return sendJson(res, 202, pipeline.cases(key));
        case 'validate': return sendJson(res, 200, await pipeline.validate(key, body));
        case 'create': return sendJson(res, 200, await pipeline.create(key, body));
        case 'spec': return sendJson(res, 200, pipeline.spec(key, body));
        case 'run': return sendJson(res, 202, pipeline.run(key, body));
        case 'cancel': return sendJson(res, 200, pipeline.cancel(key));
        default: return sendJson(res, 404, { error: `unknown action ${action}` });
      }
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  const allowedHosts = () => new Set([`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`]);

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, `http://${HOST}`); } catch { res.writeHead(400); res.end(); return; }
    // DNS-rebinding guard: only our own host names.
    if (!allowedHosts().has(String(req.headers.host || ''))) { res.writeHead(403); res.end('forbidden host'); return; }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8').replace('__HUB_TOKEN__', token);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(html);
      return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

    const tokenOk = req.headers['x-hub-token'] === token || url.searchParams.get('t') === token;
    if (!tokenOk) { sendJson(res, 403, { error: 'forbidden — open the hub from the link it printed' }); return; }

    if (req.method === 'GET' && url.pathname === '/files') { serveFile(res, url.searchParams.get('p')); return; }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('data: {"type":"hello"}\n\n');
      clients.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      try { await api(req, res, url); }
      catch (e) { sendJson(res, e.status || (e.exitCode === 2 ? 409 : 500), { error: e.message }); }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  return {
    server, store, pipeline, token,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, () => resolve(`http://${HOST}:${server.address().port}/?t=${token}`));
      });
    },
    close() { for (const c of clients) { try { c.end(); } catch { /* */ } } return new Promise((r) => server.close(() => r())); },
  };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') execSync(`start "" "${url}"`, { stdio: 'ignore' });
    else if (process.platform === 'darwin') execSync(`open "${url}"`, { stdio: 'ignore' });
    else execSync(`xdg-open "${url}"`, { stdio: 'ignore' });
  } catch { console.log(`[qa-pilot-hub] open this link in your browser: ${url}`); }
}

module.exports = { createHub };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
  const projectRoot = process.cwd();
  if (path.resolve(projectRoot) === PLUGIN_ROOT) {
    console.error('[qa-pilot-hub] run this from your project folder, not from the plugin itself');
    process.exit(1);
  }
  const hub = createHub({ projectRoot, port: Number(opt('port', 7380)), claudeBin: opt('claude', 'claude') });
  hub.listen().then((link) => {
    console.log(`\n[qa-pilot-hub] QA Pilot Hub for ${projectRoot}`);
    console.log(`[qa-pilot-hub] open: ${link}`);
    console.log('[qa-pilot-hub] Ctrl+C to stop.\n');
    if (!args.includes('--no-open')) openBrowser(link);
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `[qa-pilot-hub] port ${opt('port', 7380)} is in use — try --port=7381` : `[qa-pilot-hub] ${e.message}`);
    process.exit(1);
  });
  process.on('SIGINT', () => { hub.close().then(() => process.exit(0)); });
}
