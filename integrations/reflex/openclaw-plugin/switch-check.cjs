// Read-only compatibility check for a QUIESCENT OpenClaw reflex state root.
// No index import, no migration, no guesses about unfinished in-memory work.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hex = /^[0-9a-f]{64}$/;
function inspect(root, direction) {
  if (!['from-rc10','to-rc12','to-rc11','to-rc10','to-prepare','to-active'].includes(direction) || !root ||
      !path.isAbsolute(root) || path.basename(root) !== '.tmf')
    throw Error('Usage: node switch-check.cjs from-rc10|to-rc12|to-rc11|to-rc10|to-prepare|to-active /physical/path/.tmf');
  const counts = {work:0, pythonLegacy:0, pythonSource:0, script:0};
  const issues = new Set();
  function dir(file) {
    if (!fs.lstatSync(file).isDirectory() || fs.realpathSync(file)!==file) throw Error('directory');
    return fs.readdirSync(file);
  }
  function relative(file) {
    return typeof file==='string' && file.length>0 && !path.isAbsolute(file) &&
      path.normalize(file)===file && !/[\x00-\x1f]/.test(file) &&
      !file.split(path.sep).some(x=>['','..','.','.tmf','.git','node_modules'].includes(x));
  }
  function check(kind, raw) {
    if (kind === 'script-absence') {
      if (!hex.test(raw)) throw Error('absence');
      if (direction==='to-rc10' || direction==='to-rc11') issues.add(direction.slice(3)+'_cannot_check_missing_imports');
      return;
    }
    if (kind === 'script-observed') {
      if (!/^[a-f0-9]{40}$/.test(raw)) throw Error('digest');
      counts.script++;
      return;
    }
    const items = JSON.parse(raw);
    if (!Array.isArray(items)) throw Error('format');
    if (kind === 'work-basis') {
      if (!items.length || !items.every(r=>Array.isArray(r) && r.length===2 &&
          relative(r[0]) && typeof r[1]==='string' && /^[a-f0-9]{40}$/.test(r[1])))
        throw Error('work');
      counts.work++;
      return;
    }
    const uses=new Set();
    for (const e of items) {
      if (!e || !relative(e.path) || !e.path.endsWith('.py') ||
          (e.resource!==undefined && !relative(e.resource)) ||
          (e.basis!==undefined && e.resource!==undefined) || uses.has(e.use) ||
          typeof e.qualname!=='string' || typeof e.use!=='string' || !hex.test(e.use) ||
          typeof e.digest!=='string' || !hex.test(e.digest)) throw Error('edge');
      uses.add(e.use);
      if (e.basis === 'source-v1') {
        counts.pythonSource++;
        if (e.qualname.startsWith('<dict>.') && direction.startsWith('to-rc'))
          issues.add(direction.slice(3)+'_cannot_check_imported_dicts');
      }
      else if (e.basis === undefined) counts.pythonLegacy++;
      else throw Error('unknown');
    }
  }
  try {
    const files=dir(root);
    const kinds=['work-basis','python-observed','script-observed','script-absence'];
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
  // The two staged builds consume exactly the same work-basis format.
  // This never authorizes transferring live operations between processes.
  const staged=direction==='to-prepare'||direction==='to-active';
  if (counts.work && !staged) issues.add('finish_or_isolate_pending_targets');
  if (direction==='to-rc11' && counts.script) issues.add('rc11_cannot_guarantee_reader_or_missing_import_coverage');
  if (direction==='to-rc10') {
    if (counts.pythonSource) issues.add('rc10_cannot_check_source_v1');
    // Script keys are opaque. A JSON observation cannot be ruled out.
    if (counts.script) issues.add('rc10_cannot_guarantee_json_coverage');
  }
  return {direction, counts, issues:[...issues], status:issues.size?'stop':'no_known_format_conflict',
    inFlight:'not_checked', indexCompatibility:'not_checked', liveGateway:'not_checked',
    next:issues.size?'Keep this state and version. See SWITCH.md before changing versions.':
      'Drain tool calls, snapshot and test a copy. Recheck unfinished targets in their original sessions. No in-memory choices transfer.'};
}
module.exports={inspect};
if (require.main===module) {
  try {
    const report=inspect(process.argv[3],process.argv[2]);
    console.log(JSON.stringify(report,null,2));
    if (report.status==='stop') process.exitCode=2;
  } catch (error) { console.error(error.message);process.exitCode=1; }
}
