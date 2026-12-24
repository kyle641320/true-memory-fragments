// Run from the opt-in checkout, passing the prepare-only plugin directory.
// Every phase is a fresh process. File operations use the pinned real host.
// The single "mismatch" event deliberately injects a success WITHOUT a write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createJiti} from 'jiti';
const self=fileURLToPath(import.meta.url), active=path.resolve(path.dirname(self),'..');
const [prepare,base,stage,arm]=process.argv.slice(2);
assert.ok(prepare && path.isAbsolute(prepare),'Expected absolute path to the trusted prepare plugin directory');
const host=process.env.TMF_OPENCLAW_ROOT, python=process.env.PYTHON||'python3';
assert.ok(host && path.isAbsolute(host));
const pkg=dir=>JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
assert.equal(pkg(host).version,'2026.12.17');
const kinds=['json','direct','protocol'];
if (!base) {
  const sandbox=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-transition-')));
  try {
    const outcomes=[];
    for (const group of ['continuous','rollback']) {
      const folder=path.join(sandbox,group);
      fs.mkdirSync(folder);
      const traces=[];
      for (const step of ['seed','third','retry','fourth','verify','leave','resume']) {
        const output=execFileSync(process.execPath,[self,prepare,folder,step,group],
          {encoding:'utf8',timeout:180000,stdio:['ignore','pipe','inherit']});
        const result=JSON.parse(output.trim().split('\n').at(-1));
        console.log(group,step,JSON.stringify(result));
        traces.push(result);
      }
      outcomes.push(traces);
    }
    assert.deepEqual(outcomes[0],outcomes[1]);
    console.log('Matched 3 dependency kinds across 7 processes per arm.');
  } finally {fs.rmSync(sandbox,{recursive:true,force:true});}
} else {
  Object.assign(process.env,{HOME:base,OPENCLAW_STATE_DIR:path.join(base,'state'),
    OPENCLAW_CONFIG_PATH:path.join(base,'no-config.json')});
  delete process.env.TMF_MODEL_COMMAND;
  delete process.env.TMF_JAVA_CLASSPATH;
  const switched=arm==='rollback' && ['third','retry','fourth','resume'].includes(stage);
  const dir=switched?prepare:active;
  const entry=pkg(dir).openclaw.extensions;
  assert.equal(entry.length,1);
  const chunk=name=>import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
  const {discoverConfiguredPluginLoadPaths}=await chunk('discovery-Cv34-7Ml');
  const found=discoverConfiguredPluginLoadPaths({loadPaths:[dir],deduplicate:true});
  assert.equal(found.candidates.length,1);
  assert.equal(found.candidates[0].idHint,'tmf-reflex');
  assert.equal(found.candidates[0].source,path.resolve(dir,entry[0]));
  const load=createJiti(import.meta.url,{fsCache:false});
  const plugin=load(found.candidates[0].source).default;
  const {inspect}=load(path.resolve(dir,'switch-check.cjs'));
  const {t:createTools}=await chunk('core-coding-tools-EKo-PFuA');
  const {o:initHooks}=await chunk('hook-runner-global-DcL0_mi5');
  const {t:dispatchAfter}=await chunk('hook-helpers-S0nQEMXK');
  const {s:wrapBefore}=await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
  const {t:emptyRegistry}=await chunk('registry-empty-zFwjoaX9');
  const result={};
  for (const kind of kinds) {
    const cwd=path.join(base,kind), json=kind==='json', direct=kind==='direct';
    const dep=json?'units.json':'units.py', dest=json?'cart.ts':'cart.py';
    const source=v=>json?'{"price":'+v+'}\n':
      (direct?'def price():\n    ':'class Cost:\n    def __len__(self):\n        ')+'return 10  # v'+v+'\n';
    const draft=v=>json?"import u from './units.json';\nexport const value=u.price+"+v+";\n":
      (direct?'from units import price\ndef total(): return price()':'from units import Cost\ndef total(): return len(Cost())')+'+'+v+'\n';
    const disk=f=>fs.readFileSync(path.join(cwd,f),'utf8');
    const run=(cmd,...args)=>execFileSync(cmd,args,{cwd,stdio:'pipe',env:{...process.env,
      TMF_WORKTREE:path.resolve(dir,'../../..'),PYTHONPATH:path.resolve(dir,'../../..')}});
    if (stage==='seed') {
      fs.mkdirSync(cwd);run('git','init','-q');fs.writeFileSync(path.join(cwd,dep),source(1));
      if(!json)run(python,path.resolve(dir,'../scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    }
    const state=path.join(cwd,'.tmf');
    if(stage!=='seed'){
      const check=inspect(state,switched?'to-prepare':'to-active');
      assert.equal(check.status,'no_known_format_conflict',JSON.stringify(check));
      assert.equal(check.inFlight,'not_checked');
    }
    const registry=emptyRegistry(),hooks={};
    let factory,seq=0;
    // Leave opt-in in the configuration on purpose: prepare-only must cap it.
    plugin.register({pluginConfig:{python,repos:[{repoRoot:cwd,sourceRollout:'active'}]},
      config:{},runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},
      registerTool:f=>{factory=f;},on:(hookName,handler)=>{
        hooks[hookName]=handler;
        registry.typedHooks.push({hookName,handler,priority:100,pluginId:'tmf-reflex'});
      }});
    initHooks(registry);
    const tools=createTools({codingRoot:cwd,containmentRoot:cwd,strictWorkspaceRoot:true,
      includeBaseCodingTools:true,workspaceOnly:true,config:{},execDefaults:{},processDefaults:{}});
    async function call(toolName,params,who='A',fake=false) {
      const toolCallId=stage+'-'+ ++seq;
      const ctx={agentId:'fixture',workspaceDir:cwd,config:{},sessionKey:kind+who,sessionId:who,runId:toolCallId};
      if(fake){
        const e={...ctx,toolName,toolCallId,params};
        assert.equal(await hooks.before_tool_call(e,ctx),undefined);
        const text='Successfully wrote '+Buffer.byteLength(params.content)+' bytes to '+params.path;
        await hooks.after_tool_call({...e,result:{isError:false,content:[{type:'text',text}]}},ctx);
        return;
      }
      const spec=toolName==='tmf_keep'?factory(ctx):tools.find(x=>x.name===toolName);
      const tool=wrapBefore(spec,ctx,{emitDiagnostics:false}),startedAt=Date.now();
      const reply=await tool.execute(toolCallId,params);
      await dispatchAfter({...ctx,toolName,toolCallId,startedAt,startArgs:params,result:reply});
      return toolName==='tmf_keep'?reply.details.accepted:reply.content[0].text;
    }
    const mode=await call('read',{path:'.tmf-route-'+'a'.repeat(32)+'.txt'});
    assert.ok(mode.includes('source_rollout='+(switched?'prepare':'active')),mode);
    const read=async who=>assert.equal(await call('read',{path:dep},who),disk(dep));
    const write=async (file,content,who)=>{
      assert.match(await call('write',{path:file,content},who),/Successfully wrote/);
      assert.equal(disk(file),content);
    };
    const traces=result[kind]=[];
    const notice=async (n,who='A')=>{
      const before=disk(dest),reason=await call('write',{path:dest,content:draft(n)},who);
      assert.equal(disk(dest),before);assert.match(reason,/need_read/);
      assert.ok(reason.includes(dep),reason);traces.push(who+':notice'+n);
      return reason.match(/"notice":"([^"]+)"/)[1];
    };
    const resolve=async(n,fake=false)=>{
      const id=await notice(n);
      assert.equal(await call('tmf_keep',{notice:id},'B'),false);
      await read('A');
      assert.equal(await call('tmf_keep',{notice:id}),true);
      if(fake){
        const before=disk(dest);await call('write',{path:dest,content:draft(n)},'A',true);
        assert.equal(disk(dest),before);traces.push('mismatch');
      }else {await write(dest,draft(n));traces.push('confirmed'+n);}
    };
    if(stage==='seed'){
      await read('A');await write(dest,draft(1));
      await write(dep,source(2),'B');await resolve(2);
      await write(dest,draft(20));traces.push('no-repeat');
    }else if(stage==='third'){
      assert.equal(disk(dest),draft(20));await write(dep,source(3),'B');await resolve(3,true);
    }else if(stage==='retry'){
      assert.equal(disk(dest),draft(20));await resolve(3);
      await write(dest,draft(30));traces.push('no-repeat');
    }else if(stage==='fourth'){
      assert.equal(disk(dest),draft(30));await write(dep,source(4),'B');await notice(4);
    }else if(stage==='leave'){
      assert.equal(disk(dest),draft(40));await write(dep,source(5),'B');
      const id=await notice(5);await read('A');
      assert.equal(await call('tmf_keep',{notice:id}),true);
      assert.equal(disk(dest),draft(40));
      // Test-only witness outside the repo and state; the plugin must never
      // persist or honor this choice in the process taking over.
      fs.writeFileSync(path.join(base,kind+'.nonce'),id,{mode:0o600});
      traces.push('accepted-but-not-sent');
    }else if(stage==='resume'){
      assert.equal(disk(dest),draft(40));assert.equal(disk(dep),source(5));
      const id=fs.readFileSync(path.join(base,kind+'.nonce'),'utf8');
      assert.equal(await call('tmf_keep',{notice:id}),false);
      traces.push('old-choice-expired');
      await resolve(5);await write(dest,draft(50));traces.push('no-repeat');
    }else{
      assert.equal(disk(dest),draft(30));assert.equal(disk(dep),source(4));
      await resolve(4);await write(dest,draft(40));traces.push('no-repeat');
    }
    // Both roots are different. Compare content, not root-derived names.
    const version={seed:2,third:2,retry:3,fourth:3,verify:4,leave:4,resume:5}[stage];
    const files=kind=>{
      const folder=path.join(state,kind);
      if(!fs.existsSync(folder))return [];
      return fs.readdirSync(folder).flatMap(session=>fs.readdirSync(path.join(folder,session))
        .map(name=>fs.readFileSync(path.join(folder,session,name),'utf8'))).sort();
    };
    const records=files(json?'script-observed':'python-observed');
    const work=files('work-basis');
    const unresolved=stage==='third'||stage==='fourth'||stage==='leave';
    const body=source(version);
    if(json){
      const hash=createHash('sha1').update('blob '+Buffer.byteLength(body)+'\0').update(body).digest('hex');
      const stored=unresolved?JSON.parse(work[0]).find(([name])=>name===dep)[1]:records[0];
      assert.equal(stored,hash);
    }else{
      const span=direct?body:body.slice(body.indexOf('\n')+1);
      const edge=records.flatMap(record=>JSON.parse(record)).find(e=>e.path===dep);
      assert.equal(edge.basis,'source-v1');
      assert.equal(edge.digest,createHash('sha256').update(span).digest('hex'));
    }
    traces.push('basis-v'+version,createHash('sha256').update(JSON.stringify([records,work])).digest('hex'));
  }
  console.log(JSON.stringify(result));
}
