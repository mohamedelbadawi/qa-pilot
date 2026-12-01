'use strict';
// QA Pilot Hub — the list of QA projects this machine works on.
//
// Stored in <QA_PILOT_HOME or ~/.qa-pilot>/projects.json as [{id, path, addedAt}].
// The id is a short hash of the absolute path, stable across restarts, and is what
// the UI and API use to address a project.
//
// Folder rules (a project is a folder the hub will write into):
//   - absolute path only; resolved and normalised;
//   - never the filesystem root, the home folder itself, a system folder, or the
//     plugin's own folder;
//   - "create" makes the folder and any missing parents; "existing" requires it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SYSTEM_DIRS = ['/bin', '/sbin', '/usr', '/etc', '/var', '/private', '/System', '/Library', '/Applications', '/opt', '/dev', '/proc', '/sys', '/boot',
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)'];

function hubHome(env = process.env) { return env.QA_PILOT_HOME || path.join(os.homedir(), '.qa-pilot'); }
function idFor(p) { return crypto.createHash('sha1').update(path.resolve(p)).digest('hex').slice(0, 10); }

function badPath(message) { const e = new Error(message); e.status = 400; return e; }

function checkFolder(p, { pluginRoot, home = os.homedir() } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw badPath('choose a folder');
  const raw = p.trim().replace(/^~(?=$|[\\/])/, home);
  if (!path.isAbsolute(raw)) throw badPath('use a full folder path, e.g. /Users/you/Projects/my-app-qa');
  const abs = path.resolve(raw);
  if (abs === path.parse(abs).root) throw badPath('the disk root cannot be a project folder');
  if (abs === path.resolve(home)) throw badPath('your home folder itself cannot be a project folder — use a folder inside it');
  const lower = abs.toLowerCase();
  for (const d of SYSTEM_DIRS) {
    const dl = d.toLowerCase();
    if (lower === dl || lower.startsWith(`${dl}${path.sep}`)) {
      // Temp folders live under /var (macOS also spells them /private/var) — allowed.
      const tmps = [path.resolve(os.tmpdir())];
      try { tmps.push(fs.realpathSync(os.tmpdir())); } catch { /* ignore */ }
      if (tmps.some((t) => lower.startsWith(t.toLowerCase()))) break;
      throw badPath(`${d} is a system folder — choose a folder of your own`);
    }
  }
  if (pluginRoot && (abs === path.resolve(pluginRoot) || abs.startsWith(`${path.resolve(pluginRoot)}${path.sep}`))) {
    throw badPath('that is the QA Pilot plugin itself — choose your project folder');
  }
  return abs;
}

function createRegistry({ env = process.env, pluginRoot } = {}) {
  const file = path.join(hubHome(env), 'projects.json');
  const read = () => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; } };
  const write = (list) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`);
    fs.renameSync(tmp, file);
  };
  const reg = {
    file,
    list() { return read().filter((p) => p && p.path && fs.existsSync(p.path)); },
    get(id) {
      const p = read().find((x) => x.id === id);
      if (!p) { const e = new Error('unknown project — open it from the Projects page'); e.status = 404; throw e; }
      return p;
    },
    add(folder, { create = false } = {}) {
      const abs = checkFolder(folder, { pluginRoot });
      if (create) {
        if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw badPath(`${abs} is a file, not a folder`);
        fs.mkdirSync(abs, { recursive: true }); // missing parent folders are created too
      } else if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        throw badPath(`${abs} is not an existing folder`);
      }
      const list = read();
      const id = idFor(abs);
      if (!list.some((x) => x.id === id)) { list.push({ id, path: abs, addedAt: new Date().toISOString() }); write(list); }
      return list.find((x) => x.id === id) || { id, path: abs };
    },
    remove(id) {
      const list = read();
      const next = list.filter((x) => x.id !== id);
      if (next.length === list.length) { const e = new Error('unknown project'); e.status = 404; throw e; }
      write(next);
      return { removed: id };
    },
  };
  return reg;
}

module.exports = { createRegistry, checkFolder, idFor, hubHome };
