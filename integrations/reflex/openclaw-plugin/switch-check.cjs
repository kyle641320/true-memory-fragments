// Read-only compatibility check for a QUIESCENT OpenClaw reflex state root.
// No index import, no migration, no guesses about unfinished in-memory work.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hex = /^[0-9a-f]{64}$/;
function inspect(root, direction) {
  if (!['from-rc10','to-rc10'].includes(direction) || !root ||
      !path.isAbsolute(root) || path.basename(root) !== '.tmf')
    throw Error('Usage: node switch-check.cjs from-rc10|to-rc10 /physical/path/.tmf');
  const counts = {work:0, pythonLegacy:0, pythonSource:0, script:0};
  const issues = new Set();
  function dir(file) {
    if (!fs.lstatSync(file).isDirectory() || fs.realpathSync(file)!==file) throw Error('directory');
    return fs.readdirSync(file);
  }
  function check(kind, raw) {
    if (kind === 'script-observed') {
      if (!/^[a-f0-9]{40}$/.test(raw)) throw Error('digest');
      counts.script++;
      return;
    }
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) throw Error('format');
    if (kind === 'work-basis') {
      if (!items.length || !items.every(r=>Array.isArray(r) && r.length===2 &&
          typeof r[0]==='string' && typeof r[1]==='string' && /^[a-f0-9]{40}$/.test(r[1])))
        throw Error('work');
      counts.work++;
      return;
    }
    for (const e of items) {
      if (!e || typeof e.path!=='string' || !e.path.endsWith('.py') ||
          typeof e.qualname!=='string' || typeof e.use!=='string' || !hex.test(e.use) ||
          typeof e.digest!=='string' || !hex.test(e.digest)) throw Error('edge');
      if (e.basis === 'source-v1') counts.pythonSource++;
      else if (e.basis === undefined) counts.pythonLegacy++;
      else throw Error('unknown');
    }
  }
  try {
    const files=dir(root);
    const kinds=['work-basis','python-observed','script-observed'];
    if (!files.some(x=>kinds.includes(x)||x==='claims'||x==='local_identity.json'))
      issues.add('no_recognized_state');
    for (const kind of kinds) {
      if (!files.includes(kind)) continue;
      const folder=path.join(root,kind);
      for (const sid of dir(folder)) {
        if (!hex.test(sid)) throw Error('session');
        const sub=path.join(folder,sid);
        for (const name of dir(sub)) {
          const file=path.join(sub,name), stat=fs.lstatSync(file);
          if (!hex.test(name)|| !stat.isFile() || stat.size>(kind==='work-basis'?1048576:131072))
            throw Error('record');
          check(kind,fs.readFileSync(file,'utf8'));
        }
      }
    }
  } catch { issues.add('unreadable_or_unknown_state'); }
  if (counts.work) issues.add('finish_or_isolate_pending_targets');
  if (direction==='to-rc10') {
    if (counts.pythonSource) issues.add('rc10_cannot_check_source_v1');
    // Script keys are opaque. A JSON observation cannot be ruled out.
    if (counts.script) issues.add('rc10_cannot_guarantee_json_coverage');
  }
  return {direction, counts, issues:[...issues], status:issues.size?'stop':'no_known_format_conflict',
    inFlight:'not_checked', indexCompatibility:'not_checked', liveGateway:'not_checked',
    next:issues.size?'Keep this state and version. See SWITCH.md before changing versions.':
      'Finish active writes, snapshot state and test a copy. Legacy hashes retain their original coverage.'};
}
module.exports={inspect};
if (require.main===module) {
  try {
    const report=inspect(process.argv[3],process.argv[2]);
    console.log(JSON.stringify(report,null,2));
    if (report.status==='stop') process.exitCode=2;
  } catch (error) { console.error(error.message);process.exitCode=1; }
}
