// Exercise the same entry that directory installs select, not just index.ts.
const assert=require('node:assert/strict');
const test=require('node:test');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const cp=require('node:child_process');
const {createHash}=require('node:crypto');
const {inspect}=require('../switch-check.cjs');
const load=require('jiti').createJiti(__filename,{fsCache:false});
const entries=require('../package.json').openclaw.extensions;
assert.deepEqual(entries,['./rollout.ts']);
const installed=load(path.resolve(__dirname,'..',entries[0]));
const {packagedPlugin}=load('../index.ts');
const sha=v=>createHash('sha256').update(v).digest('hex');
function project(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-prepare-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
let seq=0;
function adapter(plugin,repos) {
  const hooks={},warnings=[];
  plugin.register({pluginConfig:{repos},runtime:{agent:{resolveAgentWorkspaceDir:()=>repos[0].repoRoot}},
    config:{},logger:{warn:v=>warnings.push(v)},on:(k,f)=>{hooks[k]=f;}});
  async function read(file,sessionKey='A',probe=false){
    const ctx={sessionKey,toolCallId:'call-'+ ++seq,runId:'r'+seq};
    const ev={...ctx,toolName:'read',params:{path:file}};
    const before=await hooks.before_tool_call(ev,ctx);
    if(probe)return before.blockReason;
    assert.equal(before,undefined);
    await hooks.after_tool_call({...ev,result:{content:[{type:'text',text:fs.readFileSync(file,'utf8')}]}},ctx);
  }
  return {read,warnings};
}
function observation(root,session,name) {
  return path.join(root,'.tmf','script-observed',sha(session),sha(name));
}
for(const build of ['prepare-only','opt-in','installed']){
  test('rollout '+build+': config is frozen per repo, JS survives, JSON is opt-in',async t=>{
    const pkg=build==='installed'?installed.default:packagedPlugin(build);
    const cap=build==='installed'?installed.rolloutBuild:build;
    assert.ok(['prepare-only','opt-in'].includes(cap));
    const repos=[{repoRoot:project(t)},{repoRoot:project(t),sourceRollout:'active'},
      {repoRoot:project(t),sourceRollout:'prepare'}];
    const {read,warnings}=adapter(pkg,repos);
    assert.equal(warnings.length,cap==='prepare-only'?1:0);
    for(const [i,repo] of repos.entries()){
      const root=repo.repoRoot;
      const active=i===1 && cap==='opt-in';
      repo.sourceRollout=active?'prepare':'active';
      const probe=await read(path.join(root,'.tmf-route-'+'e'.repeat(32)+'.txt'),'A',true);
      assert.ok(probe.includes('source_rollout='+(active?'active':'prepare')),probe);
      for(const file of ['data.json','lib.js']){
        const name=path.join(root,file);fs.writeFileSync(name,'1\n');
        await read(name);
        assert.equal(fs.existsSync(observation(root,'A',file)),active||file==='lib.js');
      }
    }
  });
}
test('prepare: existing JSON reread refreshes only its owner; no new JSON records',async t=>{
  const root=project(t),name=path.join(root,'item.json');
  fs.writeFileSync(name,'1\n');
  const active=adapter(packagedPlugin('opt-in'),[{repoRoot:root,sourceRollout:'active'}]);
  await active.read(name);await active.read(name,'B');
  const digest=who=>fs.readFileSync(observation(root,who,'item.json'),'utf8');
  const old=digest('A');
  fs.writeFileSync(name,'2\n');
  const frozen=adapter(packagedPlugin('prepare-only'),[{repoRoot:root}]);
  await frozen.read(name);await frozen.read(name,'C');
  assert.notEqual(digest('A'),old);assert.equal(digest('B'),old);
  assert.equal(fs.existsSync(observation(root,'C','item.json')),false);
});
test('rollout: invalid opt-in is rejected, never treated as active',t=>{
  const root=project(t);
  for(const sourceRollout of ['automatic',true,null,'ACTIVE'])
    assert.throws(()=>adapter(installed.default,[{repoRoot:root,sourceRollout}]),/sourceRollout/);
});
test('switch: only the staged pair understands pending JSON; invalid evidence still stops',t=>{
  const root=path.join(project(t),'.tmf'),dir=path.join(root,'work-basis',sha('s'));
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,sha('a')),blob='a'.repeat(40);
  const data=JSON.stringify([['dep.json',blob]]);
  fs.writeFileSync(file,data);
  for(const target of ['to-prepare','to-active']){
    const r=inspect(root,target);
    assert.equal(r.status,'no_known_format_conflict');
    assert.equal(r.counts.work,1);assert.equal(r.inFlight,'not_checked');
  }
  assert.equal(inspect(root,'to-rc10').status,'stop');
  assert.equal(fs.readFileSync(file,'utf8'),data);
  fs.writeFileSync(file,JSON.stringify([['../else.json',blob]]));
  assert.equal(inspect(root,'to-prepare').status,'stop');
});
test('prepare: retain direct and protocol signatures on caller rewrite but create no new ones',t=>{
  const root=project(t);
  const dep='class Units:\n    def __len__(self): return 8 # count\ndef price(): return 1 # yuan\ndef tax(): return 10\n';
  const first='from units import Units, price, tax\ndef total(): return len(Units())+price()\n';
  const next=first.trimEnd()+'+tax()\n';
  fs.writeFileSync(path.join(root,'units.py'),dep);
  function observe(text,previous,protocols) {
    fs.writeFileSync(path.join(root,'cart.py'),text);
    const req={root,rel:'cart.py',expected:sha(text),previous,protocols,basis:'source-v1',
      reads:{'units.py':{sha:sha(dep),pages:[[1,4]]}}};
    return JSON.parse(cp.execFileSync(process.env.PYTHON||'python3',
      ['-E','-s','-B',path.join(__dirname,'../../scripts/implicit_dependencies.py')],
      {input:JSON.stringify(req),encoding:'utf8'}));
  }
  const prior=observe(first,[],true);
  assert.deepEqual(prior.map(e=>e.qualname).sort(),['Units.__len__','price']);
  assert.deepEqual(observe(next,[],false),[]);
  assert.deepEqual(observe(next,prior,false),prior);
  assert.equal(observe(next,prior,true).length,3);
});
