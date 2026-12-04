#!/usr/bin/env node
// QA Pilot Hub — one local dashboard for all your QA projects: create and set up a
// project, take Jira stories from gap review to executed tests, file the defects as
// Jira bugs, and track every story, run and defect.
//
//   node <plugin>/scripts/hub/server.js [--port=7380] [--no-open] [--claude=<path>]
//
// Start it from anywhere. Started inside a project folder (config/ or test/ present),
// that project is added to your list and opened. The server listens on 127.0.0.1 only,
// checks the Host header, and every API/file call must carry this launch's random token,
// so other sites open in your browser cannot use it. Background stages run Claude Code
// (`claude -p`) with your own Claude login.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');

const { createStore, normalizeKey, STAGES, STAGE_LABELS, PHASES, MODEL_CHOICES, EFFORTS } = require('./lib/store.js');
const { createPipeline, comparableRuns, listRuns, listSuites, PLUGIN_ROOT } = require('./lib/stages.js');
const { runClaude } = require('./lib/claude_runner.js');
const { createRegistry } = require('./lib/registry.js');
const setup = require('./lib/setup.js');
const { createBugs } = require('./lib/bugs.js');
const { friendly } = require('./lib/friendly.js');
const liveLib = require('./lib/live.js');
const savedSuites = require('./lib/suites.js');
const testData = require('./lib/test_data.js');
const storyHistory = require('./lib/story_history.js');

const HOST = '127.0.0.1';
const UI_FILE = path.join(__dirname, 'ui', 'index.html');
const MAX_BODY = 1024 * 1024;
const FILE_ROOTS = ['executions', 'test'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.log': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function createHub({ projectRoot = null, port = 7380, token = crypto.randomBytes(24).toString('hex'), claudeBin = 'claude', spawn, env = process.env, fetch, home, prepareRun, browser } = {}) {
  const registry = createRegistry({ env, pluginRoot: PLUGIN_ROOT });
  const clients = new Set();
  const emit = (ev) => {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) { try { res.write(data); } catch { clients.delete(res); } }
  };
  const tasks = setup.createTasks({ emit, spawn, env });
  const contexts = new Map();
  let claudeCheck = null;
  let claudeAuth = null;
  let startProject = null;
  // The folder the hub was started from, when it is not a project yet: the Projects page
  // offers to turn it into one (an empty folder made for QA is the usual case).
  let launchDir = null;

  // Start inside a project folder → add it and open it.
  if (projectRoot && path.resolve(projectRoot) !== PLUGIN_ROOT
    && (fs.existsSync(path.join(projectRoot, 'config', 'project.json')) || fs.existsSync(path.join(projectRoot, 'test')))) {
    try { startProject = registry.add(projectRoot).id; } catch { /* not a valid project folder */ }
  }
  if (!startProject && projectRoot) {
    try {
      const { checkFolder } = require('./lib/registry.js');
      launchDir = checkFolder(projectRoot, { pluginRoot: PLUGIN_ROOT, home: home || os.homedir() });
    } catch { launchDir = null; /* home, root, system or plugin folder — never offered */ }
  }

  function ctx(pid) {
    if (contexts.has(pid)) return contexts.get(pid);
    const p = registry.get(pid);
    const store = createStore(p.path);
    store.recoverInterrupted();
    const pemit = (ev) => emit({ ...ev, pid });
    const pipeline = createPipeline({ store, emit: pemit, claudeBin, spawn, env, fetch, ...(prepareRun ? { prepare: prepareRun } : {}), ...(browser ? { browser } : {}) });
    const findStoryForRun = (runDir) => {
      const st = store.listStories().find((s) => s.stages.run && s.stages.run.runDir === runDir && !s.suiteOnly);
      return st ? st.key : null;
    };
    const bugs = createBugs({ store, emit: pemit, claudeBin, spawn, env, fetch, findStoryForRun });
    const c = { pid, root: p.path, store, pipeline, bugs };
    contexts.set(pid, c);
    return c;
  }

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

  async function refreshClaudeAuth() {
    claudeAuth = await setup.claudeStatus({ claudeBin, spawn, env });
    claudeAuth.checkedAt = new Date().toISOString();
    return claudeAuth;
  }
  function checkClaude() {
    const started = Date.now();
    const pick = startProject ? ctx(startProject).store.modelFor('check') : { model: 'claude-haiku-5-5', effort: 'low' };
    const { done } = runClaude({ prompt: 'Reply with the single word OK.', ...pick, tools: '', maxBudgetUsd: 0.05 }, { cwd: os.tmpdir(), claudeBin, spawn, env });
    return done.then(async (r) => {
      claudeCheck = { ok: r.ok, error: r.ok ? null : r.error, checkedAt: new Date().toISOString(), ms: Date.now() - started };
      await refreshClaudeAuth();
      emit({ type: 'setup' });
      return { ...claudeCheck, auth: claudeAuth };
    });
  }

  async function jiraSearch(c, q) {
    const { resolveTracker } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'tracker', 'index.js'));
    const adapter = resolveTracker(c.root, { fetch });
    if (adapter.name !== 'jira') throw Object.assign(new Error('the configured tracker is not Jira'), { status: 409 });
    const quote = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`;
    const parts = [`project = ${quote(adapter.config.project)}`, `issuetype = ${quote(adapter.config.storyType)}`];
    const text = String(q || '').trim().slice(0, 100);
    if (/^[A-Z][A-Z0-9_]*-\d+$/i.test(text)) parts.push(`key = ${quote(text.toUpperCase())}`);
    else if (text) parts.push(`text ~ ${quote(text)}`);
    const r = await adapter.query(`${parts.join(' AND ')} ORDER BY updated DESC`, { fields: ['summary', 'status', 'parent'], limit: 40 });
    return (r.issues || []).map((i) => ({
      key: i.key, title: (i.fields || {}).summary, state: ((i.fields || {}).status || {}).name,
      epic: (i.fields || {}).parent ? { id: i.fields.parent.key, title: ((i.fields.parent.fields || {}).summary) || null } : null,
      tracked: c.store.hasStory(i.key),
    }));
  }

  async function jiraChoices(c) {
    const { resolveTracker } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'tracker', 'index.js'));
    const adapter = resolveTracker(c.root, { fetch });
    if (adapter.name !== 'jira') throw Object.assign(new Error('the configured tracker is not Jira'), { status: 409 });
    const [issueTypes, links, assignable] = await Promise.all([
      adapter.listIssueTypes(), adapter.listLinkTypes(), adapter.listAssignableUsers(),
    ].map((call) => call.then((value) => ({ value }), (error) => ({ error: String(error.message || error) }))));
    if (issueTypes.error) throw new Error(`work item types could not be loaded: ${issueTypes.error}`);
    const linkTypes = links.value || [];
    const users = assignable.value || [];
    const bugFields = issueTypes.value.some((type) => type.name === 'Bug') ? await adapter.listFields('Bug').catch(() => []) : [];
    return {
      bugPriorities: bugFields.find((field) => field.referenceName === 'priority')?.allowedValues || [],
      issueTypes: issueTypes.value,
      linkTypes: linkTypes.map((x) => ({ name: x.name })),
      assignees: users.filter((x) => x.accountId).map((x) => ({ accountId: x.accountId, displayName: x.displayName || x.accountId, emailAddress: x.emailAddress || '' })),
      linkTypeError: links.error || '',
      assigneeError: assignable.error || '',
      configuredAssignee: adapter.config.assignees.length === 1 ? adapter.config.assignees[0] : '',
      configuredLinkType: adapter.config.bugLinkType || '',
    };
  }

  function serveFile(res, root, rel) {
    const clean = path.normalize(String(rel || '')).replace(/^([/\\])+/, '');
    const abs = path.resolve(root, clean);
    const relOut = path.relative(root, abs);
    if (relOut.startsWith('..') || !FILE_ROOTS.includes(relOut.split(path.sep)[0])) { sendJson(res, 403, { error: 'only files under executions/ and test/ are served' }); return; }
    if (/(^|[\\/])\.(env|auth)/.test(clean)) { sendJson(res, 403, { error: 'refused' }); return; }
    let real, stat; try { real = fs.realpathSync(abs); stat = fs.statSync(real); } catch { sendJson(res, 404, { error: 'not found' }); return; }
    const relReal = path.relative(fs.realpathSync(root), real);
    if (relReal.startsWith('..') || !FILE_ROOTS.includes(relReal.split(path.sep)[0]) || /(^|[\\/])\.(env|auth)/.test(relReal)) { sendJson(res, 403, { error: 'refused' }); return; }
    if (!stat.isFile()) { sendJson(res, 404, { error: 'not a file' }); return; }
    const html = path.extname(real).toLowerCase() === '.html';
    res.writeHead(200, { 'Content-Type': MIME[path.extname(real).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...(html ? { 'Content-Security-Policy': 'sandbox allow-scripts' } : {}) });
    fs.createReadStream(real).pipe(res);
  }

  function projectSummary(p) {
    const st = setup.setupStatus(p.path);
    let stories = []; let runs = [];
    try { const c = ctx(p.id); stories = c.store.listStories(); runs = listRuns(c.root); } catch { /* unreadable */ }
    const last = runs[0] || null;
    return {
      id: p.id, path: p.path, name: st.projectName, initialized: st.initialized, jira: st.jira.project ? `${st.jira.project} · ${st.jira.site}` : null,
      ready: st.initialized && st.jira.configured && st.jira.token && st.playwright,
      stories: stories.filter((s) => !s.suiteOnly).length,
      waiting: stories.filter((s) => STAGES.some((n) => s.stages[n].status === 'waiting')).length,
      runs: runs.length, lastRun: last ? { id: last.id, startedAt: last.startedAt, summary: last.summary } : null,
    };
  }

  function storyView(c, key) {
    const st = c.store.getStory(key);
    st.stages.spec.fileExists = fs.existsSync(path.join(c.root, 'test', key, key + '.md'));
    const art = (n) => c.store.readArtifact(key, n);
    const logs = {};
    for (const s of STAGES) logs[s] = c.store.readLog(key, s).split('\n').filter(Boolean).slice(-300);
    // Failed stages carry the raw error; add a plain-language version and a fix link.
    for (const n of STAGES) {
      const g = st.stages[n];
      if (g && g.status === 'failed' && g.error) { const f = friendly(g.error); g.errorPlain = f.message; if (f.fix) g.errorFix = f.fix; }
    }
    // Live test cases of the (latest) run: every scenario with its status, and its bugs.
    let liveView = null;
    const L = art('live');
    if (L) {
      const rs = st.stages.run || {};
      const runDir = rs.runDir || null;
      let summary = null;
      try { if (runDir) summary = JSON.parse(fs.readFileSync(path.join(c.root, runDir, 'run-summary.json'), 'utf8')); } catch { /* not written yet */ }
      const finished = rs.status === 'done' || rs.status === 'failed';
      const runFolder = runDir || (L.runDir || null);
      liveView = liveLib.buildLive({ L, progress: art('progress'), summary, finished, filed: runDir ? c.bugs.filedByDefect(path.basename(runDir)) : [], runDir: runFolder, shots: liveLib.screenshotsIn(c.root, runFolder) });
      if (liveView) {
        liveView.runId = runDir ? path.basename(runDir) : null;
        liveView.sourceRunId = L.sourceRunId || null;
        liveView.retryCases = L.retryCases || [];
      }
    }
    return {
      ...st, live: liveView,
      running: c.pipeline.jobs.has(st.key) ? c.pipeline.jobs.get(st.key).stage : null,
      context: art('context'), integrations: art('integrations', []), gaps: art('gaps'), answers: art('answers'), cases: art('cases'), uat: art('uat'), charter: art('charter'), exploration: art('exploration'),
      selection: art('selection'), plan: art('plan'), created: art('created'), logs,
    };
  }

  function overview(c, { includeSuiteComparisons, comparisonStory }) {
    const allStories = c.store.listStories();
    const stories = allStories.map((s) => ({
      key: s.key, title: s.title, url: s.url, epic: s.epic, updatedAt: s.updatedAt, suiteOnly: s.suiteOnly || null, charterOnly: !!s.charterOnly,
      stages: Object.fromEntries(STAGES.map((n) => [n, s.stages[n].status])),
      running: c.pipeline.jobs.has(s.key) ? c.pipeline.jobs.get(s.key).stage : null,
      gaps: s.stages.gaps.count || 0, cases: s.stages.cases.count || 0, created: s.stages.create.created || 0,
      lastRun: s.stages.run.summary || null, lastRunDir: s.stages.run.runDir || null,
    }));
    const runs = listRuns(c.root);
    const settings = c.store.settings();
    const suites = listSuites(c.root);
    const story = comparisonStory && allStories.find((s) => s.key === comparisonStory);
    const active = story && c.pipeline.jobs.has(story.key);
    const suite = story && !active && !story.charterOnly && !story.key.startsWith('RETRY-')
      ? story.suiteOnly || (story.stages.spec.suite || '').replace(/\/$/, '') : null;
    return {
      pid: c.pid, stages: STAGES, labels: STAGE_LABELS, stories, runs, suites,
      ...(includeSuiteComparisons ? { suiteComparisons: Object.fromEntries([...new Set([...suites.map((s) => s.name), ...Object.keys(savedSuites.read(c.root))])]
        .map((name) => [name, comparableRuns(c.root, runs, name, settings)])) } : {}),
      ...(suite ? { storyComparison: comparableRuns(c.root, runs, suite, settings) } : {}),
      savedSuites: savedSuites.read(c.root), caseCatalog: savedSuites.catalog(c.root),
      exploration: { skill: 'exploratory-testing', actionLimit: 12, discovery: true },
      settings, phases: PHASES, modelChoices: MODEL_CHOICES, efforts: EFFORTS,
      setup: setup.setupStatus(c.root, { claude: claudeCheck }), tasks: tasks.all(c.pid),
    };
  }

  function startWizard(c) {
    return new Promise((resolve, reject) => {
      let url = null;
      const wport = 7373 + Math.floor(Math.random() * 20);
      const timer = setTimeout(() => { if (!url) reject(Object.assign(new Error('the setup wizard did not start in time'), { status: 504 })); }, 15000);
      tasks.run(c.pid, 'wizard', [{
        cmd: process.execPath, args: [path.join(PLUGIN_ROOT, 'scripts', 'wizard', 'server.js'), c.root, '--lang=en', '--no-open', `--port=${wport}`],
        onLine: (l) => { const m = /(http:\/\/127\.0\.0\.1:\d+\/setup[^\s]*)/.exec(l); if (m && !url) { url = m[1]; clearTimeout(timer); resolve({ url }); } },
      }], { cwd: c.root, onDone: () => { clearTimeout(timer); emit({ type: 'setup', pid: c.pid }); if (!url) reject(Object.assign(new Error('the setup wizard stopped before it opened'), { status: 500 })); } });
    });
  }

  // Playwright's own dashboard (`playwright-cli show`): the live browser sessions of a
  // run — one per project, started on demand on a free port, reused while it runs.
  const pwDashboards = new Map(); // pid → url
  // `show` hands the dashboard to a background process. When one is already running it
  // only prints "Dashboard is running pid=N" — find that process's port to open it.
  function listenUrlOf(procId) {
    if (process.platform === 'win32') return null;
    try {
      const out = require('node:child_process').spawnSync('lsof', ['-nP', '-a', '-p', String(procId), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 5000 }).stdout || '';
      const m = /:(\d+)\s+\(LISTEN\)/.exec(out);
      return m ? `http://localhost:${m[1]}` : null;
    } catch { return null; }
  }
  function startPlaywrightDashboard(c) {
    if (pwDashboards.has(c.pid)) return Promise.resolve({ url: pwDashboards.get(c.pid), reused: true });
    const local = path.join(c.root, 'node_modules', '.bin', process.platform === 'win32' ? 'playwright-cli.cmd' : 'playwright-cli');
    setup.ensurePlaywrightWorkspace(c.root);
    if (!fs.existsSync(local)) {
      return Promise.reject(Object.assign(new Error('the browser driver is not installed in this project — Setup → Install browser'), { status: 409 }));
    }
    return new Promise((resolve, reject) => {
      let url = null;
      const timer = setTimeout(() => { if (!url) reject(Object.assign(new Error('the Playwright dashboard did not start in time'), { status: 504 })); }, 20000);
      tasks.run(c.pid, 'pw-dashboard', [{
        cmd: local, args: ['show', '--port', '0'],
        onLine: (l) => {
          if (url) return;
          const m = /(https?:\/\/(?:localhost|127\.0\.0\.1):\d+\S*)/.exec(l);
          const running = /Dashboard is running pid=(\d+)/.exec(l);
          const found = m ? m[1] : running ? listenUrlOf(running[1]) : null;
          if (found) { url = found; pwDashboards.set(c.pid, url); clearTimeout(timer); resolve({ url, reused: !!running }); }
          else if (running) { clearTimeout(timer); reject(Object.assign(new Error(`a Playwright dashboard is already running (process ${running[1]}) but its address could not be found — stop it with "Stop dashboard" and try again`), { status: 409 })); }
        },
      }], { cwd: c.root, onDone: () => { clearTimeout(timer); emit({ type: 'setup', pid: c.pid }); if (!url) reject(Object.assign(new Error('the Playwright dashboard stopped before it opened'), { status: 500 })); } });
    });
  }

  // Which version is this hub, and is a newer one installed? (A hub keeps running the code
  // it started with, so an update needs a restart — a very common reason for "I don't see it".)
  function versionInfo() {
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).version; } catch { return null; } };
    const running = read(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'));
    let newest = running;
    if (/[\\/]plugins[\\/]cache[\\/]/.test(PLUGIN_ROOT)) {
      try {
        const { compareVersions } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'version.js'));
        const dir = path.dirname(PLUGIN_ROOT);
        for (const v of fs.readdirSync(dir)) if (/^\d+\.\d+\.\d+/.test(v) && read(path.join(dir, v, '.claude-plugin', 'plugin.json')) && compareVersions(v, newest) > 0) newest = v;
      } catch { /* keep running */ }
    }
    return { running, newest, outdated: !!(running && newest && running !== newest) };
  }

  function createLauncher() {
    const desk = path.join(home || os.homedir(), 'Desktop');
    const dir = fs.existsSync(desk) ? desk : (home || os.homedir());
    const cacheParent = path.dirname(PLUGIN_ROOT); // …/cache/<marketplace>/<plugin> when installed
    const installed = /[\\/]plugins[\\/]cache[\\/]/.test(PLUGIN_ROOT);
    const pick = installed
      ? `"${process.execPath}" -e "const fs=require('fs'),p=require('path');const d=process.argv[1];const v=fs.readdirSync(d).filter(x=>/^\\d+\\.\\d+\\.\\d+/.test(x)).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).pop();process.stdout.write(p.join(d,v))" "${cacheParent}"`
      : null;
    let file; let body;
    if (process.platform === 'win32') {
      file = path.join(dir, 'QA Pilot Hub.cmd');
      body = `@echo off\r\ncd /d "%USERPROFILE%"\r\n"${process.execPath}" "${path.join(PLUGIN_ROOT, 'scripts', 'hub', 'server.js')}"\r\n`;
    } else {
      file = path.join(dir, process.platform === 'darwin' ? 'QA Pilot Hub.command' : 'qa-pilot-hub.sh');
      body = `#!/bin/bash\n# QA Pilot Hub launcher — opens the dashboard in your browser. Close this window to stop it.\ncd "$HOME"\n${pick ? `ROOT=$(${pick})` : `ROOT="${PLUGIN_ROOT}"`}\nexec "${process.execPath}" "$ROOT/scripts/hub/server.js"\n`;
    }
    fs.writeFileSync(file, body, { mode: 0o755 });
    return { file };
  }

  // ── routes ───────────────────────────────────────────────────────────────
  async function api(req, res, url) {
    const m = req.method;
    const seg = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', …]
    const body = m === 'POST' || m === 'PUT' || m === 'PATCH' ? await readBody(req) : {};
    const ok = (data, status = 200) => sendJson(res, status, data);

    // global
    if (seg[1] === 'projects' && !seg[2]) {
      if (m === 'GET') {
        const list = registry.list();
        const offer = launchDir && !list.some((p) => p.path === launchDir) ? { path: launchDir, empty: (() => { try { return fs.readdirSync(launchDir).filter((n) => !n.startsWith('.')).length === 0; } catch { return false; } })() } : null;
        return ok({ projects: list.map(projectSummary), startProject, launchDir: offer, home: home || os.homedir(), platform: process.platform, globalTasks: tasks.all('global') });
      }
      if (m === 'POST') { const p = registry.add(body.path, { create: body.create === true }); contexts.delete(p.id); return ok({ ...p, summary: projectSummary(p) }, 201); }
    }
    if (seg[1] === 'projects' && seg[2] && seg[3] === 'remove' && m === 'POST') { contexts.delete(seg[2]); return ok(registry.remove(seg[2])); }
    if (seg[1] === 'claude') {
      if (m === 'GET' && !seg[2]) return ok({ auth: claudeAuth || await refreshClaudeAuth(), check: claudeCheck });
      if (m === 'POST' && seg[2] === 'check') return ok(await checkClaude());
      if (m === 'POST' && seg[2] === 'login') {
        tasks.run('global', 'claude-login', [{ cmd: claudeBin, args: ['auth', 'login'] }], { onDone: () => refreshClaudeAuth().then(() => emit({ type: 'setup' })) });
        return ok({ started: 'claude-login' }, 202);
      }
    }
    if (seg[1] === 'update' && m === 'POST' && (seg[2] === 'check' || seg[2] === 'pull')) {
      tasks.run('global', `update-${seg[2]}`, setup.setupTaskSteps(`update-${seg[2]}`, os.tmpdir()), {});
      return ok({ started: `update-${seg[2]}` }, 202);
    }
    if (seg[1] === 'global-tasks' && m === 'GET') return ok(tasks.all('global'));
    if (seg[1] === 'launcher' && m === 'POST') return ok(createLauncher(), 201);
    if (seg[1] === 'version' && m === 'GET') return ok(versionInfo());

    // project-scoped: /api/p/<pid>/…
    if (seg[1] !== 'p' || !seg[2]) return ok({ error: 'not found' }, 404);
    const c = ctx(seg[2]);
    const r = seg.slice(3); // route inside the project
    const R = (path0, method) => r[0] === path0 && m === method;
    const rejectManualJira = (key) => {
      if (key && c.store.getStory(key).manual === true) throw Object.assign(new Error('manual stories do not use Jira'), { status: 409 });
    };

    if (R('overview', 'GET')) return ok(overview(c, {
      includeSuiteComparisons: url.searchParams.get('comparisons') === 'suites',
      comparisonStory: url.searchParams.get('comparisonStory'),
    }));
    if (R('setup', 'GET')) return ok({ status: setup.setupStatus(c.root, { claude: claudeCheck }), quick: setup.readQuickSettings(c.root), secrets: setup.listSecrets(c.root), tasks: tasks.all(c.pid) });
    if (R('quick-settings', 'PUT')) { const q = setup.saveQuickSettings(c.root, body); emit({ type: 'setup', pid: c.pid }); return ok(q); }
    if (R('mobile', 'POST') && r[1] === 'preflight') return ok(setup.mobilePreflight(c.root));
    if (R('secrets', 'PUT')) { const s = setup.setSecret(c.root, body.name, body.value); emit({ type: 'setup', pid: c.pid }); return ok(s); }
    if (R('permissions', 'POST')) { const s = setup.applyPermissions(c.root); emit({ type: 'setup', pid: c.pid }); return ok(s); }
    if (R('jira-test', 'POST')) return ok(await setup.testJira(c.root, { fetch }));
    if (R('wizard', 'POST')) return ok(await startWizard(c));
    if (r[0] === 'pw-dashboard' && m === 'POST' && !r[1]) return ok(await startPlaywrightDashboard(c));
    if (r[0] === 'pw-dashboard' && m === 'POST' && r[1] === 'stop') {
      // `show --kill` stops the background dashboard process itself, not just our launcher.
      tasks.stop(c.pid, 'pw-dashboard');
      const local = path.join(c.root, 'node_modules', '.bin', process.platform === 'win32' ? 'playwright-cli.cmd' : 'playwright-cli');
      pwDashboards.delete(c.pid);
      if (fs.existsSync(local)) tasks.run(c.pid, 'pw-dashboard-stop', [{ cmd: local, args: ['show', '--kill'] }], { cwd: c.root });
      return ok({ stopped: true });
    }
    if (r[0] === 'pw-dashboard' && m === 'GET') return ok({ url: pwDashboards.get(c.pid) || null });
    if (r[0] === 'tasks' && r[1] && m === 'POST') {
      return ok(tasks.run(c.pid, r[1], setup.setupTaskSteps(r[1], c.root), { cwd: c.root, onDone: () => emit({ type: 'setup', pid: c.pid }) }), 202);
    }
    if (R('settings', 'POST') && body.preview === true) {
      c.store.validateLayouts(body);
      const layout = { ...c.store.settings(), ...body };
      const { buildSpec } = require('../../skills/story-to-test/scripts/cases_to_spec.js');
      const { buildStepsAdf } = require('../../skills/test-design/scripts/create-cases.js');
      const { buildReproAdf } = require('../../skills/bug-report-azure/scripts/create-bug.js');
      const steps = [{ type: 'action', text: 'Add one item to an empty cart' }, { type: 'validate', text: 'Read cart count', expected: '1 item' }];
      const testCase = buildSpec({ storyId: 'PREVIEW-1', manual: true, layout: layout.testCaseLayout,
        cases: [{ title: 'Cart count updates', priority: 'High', covers: ['AC1'], steps }] });
      const bug = buildReproAdf({ layout: layout.bugReportLayout, summary: 'Cart count stays at zero',
        steps: [steps[0].text], expected: steps[1].expected, actual: '0 items', testConfig: 'Chrome · QA' });
      const plain = node => node.text ?? (node.content || []).map(plain).join(node.type === 'paragraph' ? '' : '\n');
      return ok({ testCase, jiraCase: plain(buildStepsAdf(steps, layout.testCaseLayout)), bugReport: plain(bug) });
    }
    if (R('settings', 'PUT')) { const s = c.store.saveSettings(body); emit({ type: 'settings', pid: c.pid }); return ok(s); }
    if (R('test-data', 'GET')) return ok(testData.read(c.root));
    if (R('test-data', 'PUT')) return ok(testData.save(c.root, body.scope, body.storyKey, body.fixture));
    if (R('test-data', 'POST') && r[1] === 'remove') return ok(testData.remove(c.root, body.scope, body.storyKey, body.name));
    if (R('jira', 'GET') && r[1] === 'search') return ok({ issues: await jiraSearch(c, url.searchParams.get('q')) });
    if (R('jira', 'GET') && r[1] === 'choices') return ok(await jiraChoices(c));
    if (R('explore', 'POST')) return ok(c.pipeline.runCharter({ kind: 'exploratory', scope: body.scope, charter: body.charter }), 202);
    if (r[0] === 'suites' && r[1] && m === 'PUT') { const result = savedSuites.save(c.root, r[1], body.cases); emit({ type: 'suites', pid: c.pid }); return ok(result); }
    if (r[0] === 'suites' && r[1] && m === 'PATCH') { const result = savedSuites.rename(c.root, r[1], body.name); emit({ type: 'suites', pid: c.pid }); return ok(result); }
    if (r[0] === 'suites' && r[1] && m === 'DELETE') { const result = savedSuites.remove(c.root, r[1]); emit({ type: 'suites', pid: c.pid }); return ok(result); }
    if (R('suites', 'POST') && r[1] === 'run') return ok(c.pipeline.runSuite(String(body.suite || ''), { mode: body.mode }), 202);

    if (r[0] === 'runs' && r[1]) {
      const runId = r[1];
      if (m === 'GET' && !r[2]) {
        const v = c.bugs.view(runId);
        return ok({ ...v, retry: savedSuites.retryPlan(c.root, v.summary) });
      }
      if (m === 'POST' && r[2] === 'ad-hoc') return ok(c.pipeline.runCharter({ kind: 'ad-hoc', charter: body.charter, sourceRunId: runId }), 202);
      if (m === 'POST' && r[2] === 'bugs' && r[3] === 'local') return ok(c.bugs.local(runId), 201);
      if (m === 'POST' && r[2] === 'rerun-failed') {
        const { summary } = c.bugs.view(runId);
        const retry = savedSuites.retryPlan(c.root, summary);
        if (!retry.failed) return ok({ error: 'This run has no failed cases to retry.' }, 409);
        if (retry.unresolved.length) return ok({ error: 'Some failed cases no longer match their specs. Open the original run to review them.' }, 409);
        if (body.cases && JSON.stringify(body.cases) !== JSON.stringify(retry.cases.map((r) => r.id))) {
          return ok({ error: 'The retry scope changed. Refresh the run before retrying.' }, 409);
        }
        return ok(c.pipeline.retryRun(runId, retry.cases), 202);
      }
      if (r[2] === 'bugs') {
        if (m === 'POST' && r[3] === 'draft') return ok(c.bugs.draft(runId, body), 202);
        if (m === 'PUT' && r[3]) return ok(c.bugs.updateDraft(runId, r[3], body));
        if (m === 'POST' && r[3] === 'validate') return ok(await c.bugs.validate(runId));
        if (m === 'POST' && r[3] === 'file') return ok(await c.bugs.file(runId, body));
      }
    }

    // Draft cases can become a runnable named collection before Jira creation.
    if (r[0] === 'stories' && r[1] && r[2] === 'collections' && m === 'POST') {
      const key = normalizeKey(r[1]);
      c.store.getStory(key);
      const name = String(body.name || '').trim();
      const saved = await c.pipeline.createCollection(key, name, body.cases, { target: body.target, environment: body.environment });
      emit({ type: 'suites', pid: c.pid });
      return ok({ name, cases: saved[name] || [] }, 201);
    }

    if (r[0] === 'stories' && r[1] && r[2] === 'integrations') {
      const key = normalizeKey(r[1]);
      c.store.getStory(key);
      if (r[3] === 'preview' && m === 'POST') return ok(c.pipeline.previewIntegration(key, body.kind, body.content));
      if (r[3] === 'remove' && m === 'POST') return ok(c.pipeline.removeIntegration(key, body.kind, body.name));
      if (!r[3] && m === 'PUT') return ok(c.pipeline.saveIntegrations(key, body.integrations));
    }

    if (r[0] === 'stories' && !r[1] && m === 'POST') {
      if (body.manual === true || body.source === 'manual') return ok(c.pipeline.addManualStory(body), 201);
      const st = c.pipeline.addStory(normalizeKey(body.key));
      if (body.start !== false && st.stages.context.status === 'pending') c.pipeline.context(st.key).catch(() => {});
      return ok(st, 201);
    }
    if (r[0] === 'stories' && r[1]) {
      const key = normalizeKey(r[1]);
      const action = r[2];
      if (m === 'GET' && action === 'history') {
        c.store.getStory(key);
        const history = storyHistory.historyFor(c.root, key, listRuns(c.root), runId => c.bugs.filedByDefect(runId));
        const drafted = c.store.readArtifact(key, 'cases')?.cases || [];
        const published = c.store.readArtifact(key, 'created');
        const tickets = [...(published?.previousTestCases || []), ...(published?.created?.testCases || [])];
        const ticketByTitle = new Map(tickets.map(ticket => [ticket.title, ticket]));
        const cases = drafted.map(draft => ({ id: draft.id, name: draft.title, jira: ticketByTitle.get(draft.title)?.id, url: ticketByTitle.get(draft.title)?.url }));
        const included = new Set(cases.map(c => c.jira).filter(Boolean));
        for (const ticket of tickets) if (!included.has(ticket.id)) {
          cases.push({ name: ticket.title, jira: ticket.id, url: ticket.url });
          included.add(ticket.id);
        }
        return ok({ history, cases });
      }
      if (m === 'GET' && !action) return ok(storyView(c, key));
      c.store.getStory(key);
      if (m !== 'POST' && !(m === 'PUT' && action === 'cases')) return ok({ error: 'method not allowed' }, 405);
      switch (action) {
        case 'context':
          rejectManualJira(key);
          if (c.pipeline.jobs.has(key)) return ok({ error: `${key} already has a stage running` }, 409);
          c.pipeline.context(key).catch(() => {});
          return ok({ started: 'context' }, 202);
        case 'gaps': return ok(c.pipeline.gaps(key), 202);
        case 'answers': return ok(c.pipeline.saveAnswers(key, body.answers));
        case 'cases': return m === 'PUT' ? ok(c.pipeline.updateCase(key, r[3], body)) : ok(c.pipeline.cases(key), 202);
        case 'uat': return r[3] === 'add' ? ok(c.pipeline.addUatCase(key, body.id)) : ok(c.pipeline.uat(key), 202);
        case 'validate': if (c.store.getStory(key).manual && body.documentOnly !== true) throw Object.assign(new Error('manual stories must be saved without Jira'), { status: 409 }); return ok(await c.pipeline.validate(key, body));
        case 'create': rejectManualJira(key); return ok(await c.pipeline.create(key, body));
        case 'retry-case-link': return ok(await c.pipeline.retryCaseLink(key, body));
        case 'spec': return ok(c.pipeline.spec(key, body));
        case 'run': return ok(c.pipeline.run(key, body), 202);
        case 'cancel': return ok(c.pipeline.cancel(key));
        default: return ok({ error: `unknown action ${action}` }, 404);
      }
    }
    return ok({ error: 'not found' }, 404);
  }

  const allowedHosts = () => new Set([`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`]);
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, `http://${HOST}`); } catch { res.writeHead(400); res.end(); return; }
    if (!allowedHosts().has(String(req.headers.host || ''))) { res.writeHead(403); res.end('forbidden host'); return; }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8').replace('__HUB_TOKEN__', token);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(html);
      return;
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    const tokenOk = req.headers['x-hub-token'] === token || (req.method === 'GET' && (url.pathname === '/files' || url.pathname === '/api/events') && url.searchParams.get('t') === token);
    if (!tokenOk) { sendJson(res, 403, { error: 'forbidden — open the hub from the link it printed' }); return; }
    if (req.method === 'GET' && url.pathname === '/files') {
      try { serveFile(res, ctx(String(url.searchParams.get('pid'))).root, url.searchParams.get('p')); }
      catch (e) { sendJson(res, e.status || 500, { error: e.message }); }
      return;
    }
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
      catch (e) {
        const f = friendly(e.message);
        sendJson(res, e.status || (e.exitCode === 2 ? 409 : 500), { error: f.message, ...(f.fix ? { fix: f.fix } : {}), ...(f.detail ? { detail: f.detail } : {}) });
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  return {
    server, token, registry, tasks, ctx, get startProject() { return startProject; },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, () => resolve(`http://${HOST}:${server.address().port}/?t=${token}${startProject ? `#/p/${startProject}/` : ''}`));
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
  const hub = createHub({ projectRoot: process.cwd(), port: Number(opt('port', 7380)), claudeBin: opt('claude', 'claude') });
  hub.listen().then((link) => {
    console.log('\n[qa-pilot-hub] QA Pilot Hub is running');
    console.log(`[qa-pilot-hub] open: ${link}`);
    console.log('[qa-pilot-hub] Ctrl+C (or closing this window) stops it.\n');
    if (!args.includes('--no-open')) openBrowser(link);
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `[qa-pilot-hub] port ${opt('port', 7380)} is in use — the hub may already be running; try --port=7381` : `[qa-pilot-hub] ${e.message}`);
    process.exit(1);
  });
  process.on('SIGINT', () => { hub.close().then(() => process.exit(0)); });
}
