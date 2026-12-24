// The pinned host contract runs in temporary projects. It cannot prove live activation.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const supported = '2026.12.17';
const tests = [
  'route probe: current host hook without creating a file or read basis',
  'source basis direct: a note is a change, a confirmed write resolves it, another note re-arms',
  'data basis: helper JSON exact read, changed bytes, explicit keep, restart',
  'keep: native write preserves exact draft and rearms on next change',
  'keep: native edit preserves exact draft and rearms on next change',
  'keep: native apply_patch preserves exact draft and rearms on next change',
  'keep: native Python unchanged use needs no rewrite',
  'verified Python protocol: caller-specific, partial reread, keep and a new change',
  'protocol discovery cannot make an unwarmed Python workspace unusable',
  'protocol: old evidence survives reset, but the unsent keep decision does not',
];
const report = {liveGateway:'not_checked', realRepository:'not_checked', java:'not_checked', passed:[]};

function finish(status, next, code=2) {
  process.exitCode = code;
  console.log(JSON.stringify({...report, status, next}, null, 2));
}
function run(command, args, timeout=10000) {
  return spawnSync(command, args, {cwd:__dirname, timeout, encoding:'utf8', windowsHide:true});
}
function check() {
  if (Number(process.versions.node.split('.')[0])<24)
    return finish('node_unsupported','Use Node.js 24 for this host check.');
  if (run('git',['--version']).status!==0)
    return finish('git_unavailable','Install Git or check PATH.');
  const python=process.env.PYTHON || 'python3';
  if (run(python,['-I','-B','-c','import sys; sys.exit(sys.version_info < (3, 10))']).status!==0)
    return finish('python_unavailable','Set PYTHON to a working Python 3.10+ interpreter.');
  try {
    for (const module of ['typescript','jiti']) require.resolve(module);
  } catch {
    return finish('missing_dependencies','Run npm ci --ignore-scripts in the plugin directory.');
  }
  try {
    const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'openclaw.plugin.json'),'utf8'));
    if (manifest.id!=='tmf-reflex' || !manifest.contracts?.tools?.includes('tmf_keep'))
      return finish('incomplete_manifest','Use the matching manifest with the tmf_keep declaration.');
    for (const name of ['index.ts','../scripts/implicit_dependencies.py','../scripts/local_warm.py',
                        '../hooks/pre_tool_use.py','../../../tmf/__init__.py','tests/host/keep.test.mjs'])
      fs.accessSync(path.join(__dirname,name),fs.constants.R_OK);
  } catch {
    return finish('incomplete_checkout','Keep the plugin, tests, engine and sibling scripts from the same checkout.');
  }
  const dist=run(python,['-I','-B','-c',
    'import importlib.metadata as m, tmf; print(m.version("true-memory-fragments"))']);
  report.pythonDistribution=dist.status===0 ? dist.stdout.trim() : 'not_verified';
  report.checkout='files_present';
  const root=process.env.TMF_OPENCLAW_ROOT;
  if (!root || !path.isAbsolute(root))
    return finish('host_not_checked','Set TMF_OPENCLAW_ROOT to the absolute path of a trusted OpenClaw '+supported+' package.');
  try {
    const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    if (pkg.name!=='openclaw' || pkg.version!==supported)
      return finish('host_unsupported','Only the '+supported+' private tool contract is tested. No other host was loaded.');
    report.testHost=pkg.version;
  } catch {
    return finish('host_not_checked','Check TMF_OPENCLAW_ROOT and its package.json.');
  }
  // Check individual TAP results. An empty selection must never report success.
  const pattern=tests.map(name=>name.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&')).join('|');
  const result=run(process.execPath,['--test','--test-reporter=tap','--test-concurrency=1',
    '--test-name-pattern=^(?:'+pattern+')$','tests/host/keep.test.mjs'],180000);
  const outcomes=(result.stdout || '').split(/\r?\n/).map(line=>line.match(/^ok \d+ - (.+)$/)?.[1]);
  report.passed=tests.filter(name=>outcomes.includes(name));
  if (result.status!==0 || report.passed.length!==tests.length)
    return finish('failed','Run npm run test:host for the full error. Do not change the live plugin.',1);
  return finish('host_verified','Local fixtures only. Check live registration, workspace routing and indexing separately.',0);
}
check();
