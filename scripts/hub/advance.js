// Complete one case in a shared Claude session and prepare the next selected case.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const progress = require('./progress.js');

async function advance([planFile, number, status, note], { cwd = process.cwd(), reset } = {}) {
  if (!/^executions\/execu_[\w-]+\/case-group-\d+\.json$/.test(planFile) ||
      !['passed', 'failed', 'blocked', 'warning', 'flaky'].includes(status)) {
    throw new Error('Expected a run plan, completed case number, verdict and short observation');
  }
  const file = path.join(cwd, planFile);
  const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
  const n = Number(number);
  const index = plan.cases.indexOf(n);
  const next = plan.cases[index + 1];
  if (index < 0 || !next) throw new Error('No transition for this case');
  const dir = path.dirname(path.join(cwd, plan.progressFile));
  const activeRun = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8'));
  if (activeRun.runDir?.split(path.sep).join('/') !== path.posix.dirname(planFile)) throw new Error('This run is no longer active');
  const lock = file + '.lock';
  const fd = fs.openSync(lock, 'wx');
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(cwd, plan.progressFile), 'utf8')).scenarios;
    const current = rows[plan.spec + '#' + n];
    if (!current) throw new Error('Case has not started');
    if (rows[plan.spec + '#' + next]) return; // repeated command must not clear state twice
    if (current.status !== 'running' && current.status !== status) throw new Error('Case already has a different verdict');
    function mark(id, verdict, observation) {
      const args = ['--file', plan.progressFile, '--spec', plan.spec, '--scenario', String(id), '--status', verdict];
      if (observation) args.push('--note', observation);
      const result = progress.run(args, { cwd });
      if (result.code) throw new Error(result.out.error);
    }
    mark(n, status, note);
    if (!plan.chain) await (reset || require('./lib/stages.js').realBrowser.reset)(cwd, plan.session, plan.startUrl);
    mark(next, 'running');
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

module.exports = { advance };
if (require.main === module) advance(process.argv.slice(2)).then(() => console.log('Ready'), e => {
  console.error(e.message);
  process.exitCode = 1;
});
