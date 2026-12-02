'use strict';
// QA Pilot Hub — everything a project needs before its first story, done from the
// browser: status checklist, quick settings, secrets, permissions, Jira and Claude
// checks, and background tasks (initialise, git, browser install, setup wizard,
// plugin update / project migration).
//
// Secrets: the hub WRITES secret values to the project's .env and only ever reports
// whether a name is set. No function here returns, logs or emits a secret value.

const fs = require('node:fs');
const path = require('node:path');
const { spawn: nodeSpawn, spawnSync } = require('node:child_process');
const { childEnv } = require('./claude_runner.js');

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..', '..');
const pc = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'project_config.js'));
const NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BASE_SECRETS = ['JIRA_EMAIL', 'JIRA_API_TOKEN'];
const SECRET_HINT = {
  JIRA_EMAIL: 'The Atlassian account email the API token belongs to',
  JIRA_API_TOKEN: 'Create one at id.atlassian.com → Security → API tokens',
};

function err(status, message) { const e = new Error(message); e.status = status; return e; }
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Every { "envSecret": "NAME" } referenced by the project's config and environments.
function referencedSecrets(root) {
  const names = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.envSecret === 'string' && NAME_RE.test(v.envSecret)) names.add(v.envSecret);
    for (const x of Object.values(v)) walk(x);
  };
  walk(readJson(path.join(root, 'config', 'project.json')));
  let envs = [];
  try { envs = fs.readdirSync(path.join(root, 'environments')).filter((f) => f.endsWith('.json')); } catch { /* none */ }
  for (const f of envs) walk(readJson(path.join(root, 'environments', f)));
  return [...names];
}

function envFileNames(root) {
  let text = '';
  try { text = fs.readFileSync(path.join(root, '.env'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    const m = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/.exec(line);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function gitignoreHasEnv(root) {
  let t = '';
  try { t = fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); } catch { return false; }
  return t.split(/\r?\n/).some((l) => ['.env', '/.env', '.env*', '*.env'].includes(l.trim()));
}

// [{ name, set, hint, source }] — `set` is a boolean, never the value.
function listSecrets(root) {
  const names = [...new Set([...BASE_SECRETS, ...referencedSecrets(root), ...envFileNames(root)])];
  const referenced = new Set(referencedSecrets(root));
  return names.map((name) => ({
    name,
    set: !!pc.parseEnvValue(safeRead(path.join(root, '.env')), name),
    hint: SECRET_HINT[name] || (referenced.has(name) ? 'Referenced by your config or environments' : ''),
    source: BASE_SECRETS.includes(name) ? 'jira' : referenced.has(name) ? 'referenced' : 'env',
  }));
}
function safeRead(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }

// Set (or clear, with value '') one secret in .env, keeping every other line as is.
function setSecret(root, name, value) {
  if (!NAME_RE.test(String(name || ''))) throw err(400, 'secret names are UPPER_CASE letters, digits and _');
  const v = String(value == null ? '' : value);
  if (/[\r\n]/.test(v)) throw err(400, 'a secret value cannot contain line breaks');
  if (v.length > 4096) throw err(400, 'that value is too long');
  const file = path.join(root, '.env');
  const quoted = v === '' ? '' : /[\s#"'=]/.test(v) ? (v.includes('"') ? `'${v}'` : `"${v}"`) : v;
  const lines = safeRead(file).split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=`);
  let done = false;
  const next = lines.map((l) => { if (!done && re.test(l)) { done = true; return `${name}=${quoted}`; } return l; });
  if (!done) next.push(`${name}=${quoted}`);
  fs.writeFileSync(file, `${next.join('\n')}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
  return { name, set: v !== '', gitignored: gitignoreHasEnv(root) };
}

// Quick settings: the fields a Jira-first project needs. Everything else stays in
// the full setup wizard. Merges into the existing files; never removes other keys.
function readQuickSettings(root) {
  const cfg = readJson(path.join(root, 'config', 'project.json')) || {};
  const j = cfg.jira || {};
  const env = cfg.defaultEnvironment || 'qc';
  const envFile = readJson(path.join(root, 'environments', `${env}.json`)) || {};
  return {
    name: cfg.name || '', defaultEnvironment: env, portalUrl: envFile.portalUrl || '',
    loginMode: (cfg.login && cfg.login.mode) || 'session',
    mobile: envFile.mobile || {},
    jira: { site: j.site || '', project: j.project || '', storyType: j.storyType || '', acceptanceCriteriaField: j.acceptanceCriteriaField || '', assignee: j.assignee || '', bugLinkType: j.bugLinkType || '', developers: { frontend: (j.developers && j.developers.frontend) || '', backend: (j.developers && j.developers.backend) || '' } },
    hasAzure: !!(cfg.azure && Object.keys(cfg.azure).length),
  };
}

function saveQuickSettings(root, s = {}) {
  if (!exists(root, 'config/project.json')) throw err(409, 'initialise the project first');
  const clean = (x, max = 200) => String(x == null ? '' : x).trim().slice(0, max);
  const env = clean(s.defaultEnvironment, 40) || 'qc';
  if (!/^[A-Za-z0-9_-]+$/.test(env)) throw err(400, 'environment names use letters, digits, - and _');
  if (s.portalUrl && !/^https?:\/\/[^\s]+$/i.test(clean(s.portalUrl, 500))) throw err(400, 'the app URL must start with http:// or https://');
  const cfgFile = path.join(root, 'config', 'project.json');
  const cfg = readJson(cfgFile) || {};
  if (s.name !== undefined) cfg.name = clean(s.name, 100);
  cfg.defaultEnvironment = env;
  if (s.loginMode === 'session' || s.loginMode === 'fresh') cfg.login = { ...(cfg.login || {}), mode: s.loginMode };
  if (s.jira) {
    const j = { ...(cfg.jira || {}) };
    for (const k of ['site', 'project', 'storyType', 'acceptanceCriteriaField', 'assignee', 'bugLinkType']) {
      if (s.jira[k] === undefined) continue;
      const v = clean(s.jira[k]);
      if (v) j[k] = k === 'project' ? v.toUpperCase() : v; else delete j[k];
    }
    if (s.jira.developers) {
      const developers = { ...(j.developers || {}) };
      for (const layer of ['frontend', 'backend']) {
        if (s.jira.developers[layer] === undefined) continue;
        const email = clean(s.jira.developers[layer]);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, `${layer} developer must be an email address`);
        if (email) developers[layer] = email; else delete developers[layer];
      }
      if (Object.keys(developers).length) j.developers = developers; else delete j.developers;
    }
    if (Object.keys(j).length) cfg.jira = j; else delete cfg.jira;
  }
  writeJson(cfgFile, cfg);
  const envFile = path.join(root, 'environments', `${env}.json`);
  const envCfg = readJson(envFile) || {};
  if (s.portalUrl !== undefined) envCfg.portalUrl = clean(s.portalUrl, 500);
  if (s.mobile && typeof s.mobile === 'object') {
    const m = s.mobile;
    const platformName = clean(m.platformName, 20);
    if (platformName && !['Android', 'iOS'].includes(platformName)) throw err(400, 'mobile platform must be Android or iOS');
    const app = clean(m.app, 500);
    if (app && !path.isAbsolute(app)) throw err(400, 'mobile app path must be absolute');
    if (platformName && !clean(m.deviceName, 100)) throw err(400, 'mobile device name is required');
    if (platformName) envCfg.mobile = { ...(envCfg.mobile || {}), platformName,
      automationName: platformName === 'iOS' ? 'XCUITest' : 'UiAutomator2',
      ...(app ? { app } : {}), deviceName: clean(m.deviceName, 100),
      ...(clean(m.bundleId, 150) ? { bundleId: clean(m.bundleId, 150) } : {}),
      ...(clean(m.appPackage, 150) ? { appPackage: clean(m.appPackage, 150) } : {}),
      ...(clean(m.appActivity, 150) ? { appActivity: clean(m.appActivity, 150) } : {}),
    };
    else delete envCfg.mobile;
  }
  writeJson(envFile, envCfg);
  return readQuickSettings(root);
}

function mobilePreflight(root) {
  const quick = readQuickSettings(root);
  const r = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, 'skills', 'mobile-testing', 'scripts', 'preflight.js')], { cwd: root, encoding: 'utf8', timeout: 65000 });
  let tools = {};
  try { tools = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { /* missing tool output */ }
  const mobile = quick.mobile;
  const platform = mobile.platformName;
  const app = mobile.app;
  const appReady = !!(app && fs.existsSync(app)) || !!(platform === 'iOS' ? mobile.bundleId : mobile.appPackage && mobile.appActivity);
  return { environment: quick.defaultEnvironment, mobile, tools, ready: !!(platform && mobile.deviceName && appReady && tools.appium?.ok && (platform === 'iOS' ? tools.xcrun?.ok : tools.adb?.ok)),
    missing: [!platform && 'mobile platform', !mobile.deviceName && 'device name', !appReady && 'app build or installed-app identifier', !tools.appium?.ok && 'Appium', platform === 'iOS' && !tools.xcrun?.ok && 'iOS Simulator', platform === 'Android' && !tools.adb?.ok && 'Android SDK'].filter(Boolean) };
}

// Merge the plugin's recommended permissions into <project>/.claude/settings.json.
function applyPermissions(root) {
  const example = readJson(path.join(PLUGIN_ROOT, 'settings.example.json'));
  if (!example || !example.permissions) throw err(500, 'the plugin\'s settings.example.json has no permissions block');
  const file = path.join(root, '.claude', 'settings.json');
  const cur = readJson(file) || {};
  const perms = { ...(cur.permissions || {}) };
  let added = 0;
  for (const kind of ['allow', 'ask', 'deny']) {
    const want = example.permissions[kind] || [];
    const have = Array.isArray(perms[kind]) ? perms[kind] : [];
    const merged = [...have];
    for (const r of want) if (!merged.includes(r)) { merged.push(r); added++; }
    if (merged.length) perms[kind] = merged;
  }
  writeJson(file, { ...cur, permissions: perms });
  return { added, file: '.claude/settings.json' };
}

function permissionsApplied(root) {
  const example = readJson(path.join(PLUGIN_ROOT, 'settings.example.json')) || {};
  const cur = (readJson(path.join(root, '.claude', 'settings.json')) || {}).permissions || {};
  const want = ((example.permissions || {}).deny || []).concat((example.permissions || {}).allow || []);
  const have = new Set([...(cur.allow || []), ...(cur.deny || []), ...(cur.ask || [])]);
  return want.length > 0 && want.every((r) => have.has(r));
}

async function testJira(root, { fetch } = {}) {
  const { resolveTracker } = require(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'tracker', 'index.js'));
  try {
    const a = resolveTracker(root, { fetch });
    if (a.name !== 'jira') return { ok: false, error: `this project's tracker is ${a.name}, not Jira` };
    const types = await a.listIssueTypes();
    const names = (types || []).map((t) => t.name);
    const storyOk = names.includes(a.config.storyType);
    return { ok: true, project: a.config.project, issueTypes: names, storyType: a.config.storyType, storyTypeFound: storyOk };
  } catch (e) {
    return { ok: false, error: e.serverMessage ? `${e.message} — ${e.serverMessage}` : e.message };
  }
}

function setupStatus(root, { claude } = {}) {
  const cfg = readJson(path.join(root, 'config', 'project.json')) || {};
  const jira = cfg.jira || {};
  const envRead = safeRead(path.join(root, '.env'));
  let envs = [];
  try { envs = fs.readdirSync(path.join(root, 'environments')).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')); } catch { /* none */ }
  const defEnv = cfg.defaultEnvironment || null;
  const portal = defEnv ? (readJson(path.join(root, 'environments', `${defEnv}.json`)) || {}).portalUrl : null;
  return {
    projectRoot: root,
    projectName: cfg.name || path.basename(root),
    git: exists(root, '.git'),
    initialized: exists(root, 'config/project.json'),
    jira: { site: jira.site || null, project: jira.project || null, configured: !!(jira.site && jira.project), email: !!pc.parseEnvValue(envRead, 'JIRA_EMAIL'), token: !!pc.parseEnvValue(envRead, 'JIRA_API_TOKEN') },
    tracker: cfg.jira ? 'jira' : cfg.azure ? 'azure' : null,
    defaultEnvironment: defEnv,
    portalUrl: portal && !/example\.com/.test(portal) ? portal : null,
    environments: envs,
    envGitignored: gitignoreHasEnv(root),
    playwright: exists(root, 'node_modules/.bin/playwright-cli') || exists(root, 'node_modules/@playwright/cli'),
    conventions: exists(root, '.agentex/test-template.md'),
    permissions: permissionsApplied(root),
    claude: claude || null,
  };
}

// `claude auth status` (JSON) → { loggedIn, method, plan, email } — never a token.
function claudeStatus({ claudeBin = 'claude', spawn = nodeSpawn, env = process.env } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try { child = spawn(claudeBin, ['auth', 'status'], { env: childEnv(env), stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }); }
    catch (e) { resolve({ loggedIn: false, error: e.message }); return; }
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', (e) => resolve({ loggedIn: false, error: e.code === 'ENOENT' ? 'the claude command is not installed' : e.message }));
    child.on('close', () => {
      try {
        const j = JSON.parse(out);
        resolve({ loggedIn: !!j.loggedIn, method: j.authMethod || null, plan: j.subscriptionType || null, email: j.email || null, apiKeySource: j.apiKeySource || null });
      } catch { resolve({ loggedIn: false, error: out.trim().slice(0, 200) || 'could not read claude auth status' }); }
    });
  });
}

// ── background tasks ───────────────────────────────────────────────────────
// One task at a time per (project, name). Output streams to a log and to listeners.
function createTasks({ emit = () => {}, spawn = nodeSpawn, env = process.env } = {}) {
  const running = new Map(); // `${pid}:${name}` → child
  const state = new Map();   // `${pid}:${name}` → { status, startedAt, endedAt, error, lines[] }

  function run(pid, name, steps, { cwd, onDone } = {}) {
    const key = `${pid}:${name}`;
    if (running.has(key)) throw err(409, `${name} is already running`);
    const st = { status: 'running', startedAt: new Date().toISOString(), lines: [] };
    state.set(key, st);
    const line = (t) => {
      const text = `${new Date().toISOString().slice(11, 19)} ${String(t).replace(/\s+$/, '')}`;
      st.lines.push(text); if (st.lines.length > 400) st.lines.shift();
      emit({ type: 'task', pid, task: name, line: text });
    };
    const finish = (status, error) => {
      running.delete(key);
      Object.assign(st, { status, error: error || null, endedAt: new Date().toISOString() });
      emit({ type: 'task-done', pid, task: name, status });
      if (onDone) { try { onDone(status); } catch { /* ignore */ } }
    };
    const next = (i) => {
      if (i >= steps.length) { line('✔ done'); finish('done'); return; }
      const s = steps[i];
      if (typeof s === 'function') {
        Promise.resolve().then(s).then((msg) => { if (msg) line(`✔ ${msg}`); next(i + 1); })
          .catch((e) => { line(`✖ ${e.message}`); finish('failed', e.message); });
        return;
      }
      line(`$ ${[s.cmd, ...s.args].join(' ')}`);
      let child;
      try { child = spawn(s.cmd, s.args, { cwd: s.cwd || cwd, env: s.env || childEnv(env), stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }); }
      catch (e) { line(`✖ ${e.message}`); finish('failed', e.message); return; }
      running.set(key, child);
      let buf = '';
      const feed = (d) => {
        buf += d.toString('utf8').replace(/\r(?!\n)/g, '\n');
        let k;
        while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k); buf = buf.slice(k + 1); if (l.trim()) line(l); if (s.onLine) s.onLine(l); }
      };
      child.stdout.on('data', feed); child.stderr.on('data', feed);
      child.on('error', (e) => { line(`✖ ${e.code === 'ENOENT' ? `${s.cmd} is not installed` : e.message}`); finish('failed', e.message); });
      child.on('close', (code) => {
        if (buf.trim()) line(buf);
        if (st.status !== 'running') return;
        if (code === 0 || (s.okCodes || []).includes(code)) next(i + 1);
        else { const m = `${s.cmd} exited with code ${code}`; line(`✖ ${m}`); finish('failed', m); }
      });
    };
    next(0);
    return { started: name };
  }

  return {
    run,
    get(pid, name) { const s = state.get(`${pid}:${name}`); return s ? { ...s } : null; },
    all(pid) { const o = {}; for (const [k, v] of state) if (k.startsWith(`${pid}:`)) o[k.slice(pid.length + 1)] = { status: v.status, error: v.error, endedAt: v.endedAt, lines: v.lines.slice(-200) }; return o; },
    isRunning(pid, name) { return running.has(`${pid}:${name}`); },
    stop(pid, name) { const c = running.get(`${pid}:${name}`); if (c) { try { c.kill('SIGTERM'); } catch { /* gone */ } return true; } return false; },
  };
}

// Playwright groups browser sessions by "workspace": the nearest parent folder holding a
// `.playwright` folder. Without one, every session is filed under the playwright install's
// own folder, and the dashboard (which is told the project folder) looks elsewhere and shows
// nothing. An empty marker folder in the project makes runs and the dashboard agree.
function ensurePlaywrightWorkspace(root) {
  try { fs.mkdirSync(path.join(root, '.playwright'), { recursive: true }); return true; } catch { return false; }
}

// The concrete setup tasks.
function setupTaskSteps(name, root, { npm = process.platform === 'win32' ? 'npm.cmd' : 'npm', npx = process.platform === 'win32' ? 'npx.cmd' : 'npx', node = process.execPath, gitBin = 'git' } = {}) {
  switch (name) {
    case 'init': return [
      ...(fs.existsSync(path.join(root, '.git')) ? [] : [{ cmd: gitBin, args: ['init'] }]),
      { cmd: node, args: [path.join(PLUGIN_ROOT, 'scripts', 'init.js')] },
    ];
    case 'git': return [{ cmd: gitBin, args: ['init'] }];
    case 'browser': return [
      ...(fs.existsSync(path.join(root, 'package.json')) ? [] : [{ cmd: npm, args: ['init', '-y'] }]),
      { cmd: npm, args: ['install', '-D', '@playwright/cli'] },
      { cmd: npx, args: ['playwright-cli', 'install-browser', 'chromium'] },
    ];
    case 'migrate': return [{ cmd: node, args: [path.join(PLUGIN_ROOT, 'scripts', 'migrate.js'), root] }];
    case 'update-check': return [{ cmd: node, args: [path.join(PLUGIN_ROOT, 'scripts', 'self_update.js'), 'check'], okCodes: [2] }];
    case 'update-pull': return [{ cmd: node, args: [path.join(PLUGIN_ROOT, 'scripts', 'self_update.js'), 'pull'] }];
    default: throw err(404, `unknown setup task ${name}`);
  }
}

module.exports = {
  setupStatus, listSecrets, setSecret, readQuickSettings, saveQuickSettings, mobilePreflight, applyPermissions, testJira,
  claudeStatus, createTasks, setupTaskSteps, referencedSecrets, ensurePlaywrightWorkspace, PLUGIN_ROOT,
};
