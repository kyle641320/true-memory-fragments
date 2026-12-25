// Exercise the plugin factory and the published OpenClaw file/hook pipeline.
// No live Gateway, deployment or model required.
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createJiti} from 'jiti';

const host=process.env.TMF_OPENCLAW_ROOT;
assert.ok(host && path.isAbsolute(host));
assert.equal(JSON.parse(fs.readFileSync(path.join(host,'package.json'),'utf8')).version,'2026.12.17');
const sandbox=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-keep-host-')));
after(()=>fs.rmSync(sandbox,{recursive:true,force:true}));
Object.assign(process.env,{HOME:sandbox,OPENCLAW_STATE_DIR:path.join(sandbox,'state'),
  OPENCLAW_CONFIG_PATH:path.join(sandbox,'not-configured.json')});
delete process.env.TMF_MODEL_COMMAND;
const chunk=name=>import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
const {t:createTools}=await chunk('core-coding-tools-EKo-PFuA');
const {o:initHooks}=await chunk('hook-runner-global-DcL0_mi5');
const {t:dispatchAfter}=await chunk('hook-helpers-S0nQEMXK');
const {s:wrapBefore}=await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
const {t:emptyRegistry}=await chunk('registry-empty-zFwjoaX9');
const tmf=createJiti(import.meta.url,{fsCache:false})('../../index.ts');
const root=fileURLToPath(new URL('../../../../../',import.meta.url));
const python=process.env.PYTHON || 'python3';

function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(sandbox,'repo-'));
  const save=(file,body)=>fs.writeFileSync(path.join(cwd,file),body);
  const disk=file=>fs.readFileSync(path.join(cwd,file),'utf8');
  const run=(exe,...args)=>execFileSync(exe,args,{cwd,stdio:'pipe',env:{...process.env,TMF_WORKTREE:root,PYTHONPATH:root}});
  run('git','init','-q');
  delete process.env.TMF_JAVA_CLASSPATH;
  tmf.resetState();
  t.after(()=>{tmf.resetState();delete process.env.TMF_JAVA_CLASSPATH;});
  const registry=emptyRegistry(),confirmed=[];
  let factory;
  tmf.default.register({
    pluginConfig:{enabled:true,mode:'block',python,repos:[{repoRoot:cwd}]},
    config:{},runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},
    logger:{debug:line=>confirmed.push(line)},
    registerTool:(fn,opts)=>{assert.equal(opts.name,'tmf_keep');factory=fn;},
    on:(hookName,handler)=>registry.typedHooks.push({hookName,handler,priority:100,pluginId:'tmf-reflex'}),
  });
  initHooks(registry);
  const tools=createTools({codingRoot:cwd,containmentRoot:cwd,strictWorkspaceRoot:true,
    includeBaseCodingTools:true,shellTools:'enabled',applyPatchEnabled:true,applyPatchWorkspaceOnly:true,
    workspaceOnly:true,config:{},execDefaults:{},processDefaults:{}});
  let seq=0;
  async function call(toolName,params,who='a'){
    const toolCallId='call-'+ ++seq;
    const ctx={agentId:'fixture',workspaceDir:cwd,config:{},sessionKey:cwd+who,sessionId:who+'-id',runId:'run-'+seq};
    const spec=toolName==='tmf_keep'?factory(ctx):tools.find(x=>x.name===toolName);
    const tool=wrapBefore(spec,ctx,{emitDiagnostics:false});
    const startedAt=Date.now();
    const result=await tool.execute(toolCallId,params);
    await dispatchAfter({...ctx,toolName,toolCallId,startedAt,startArgs:params,result});
    return toolName==='tmf_keep'?result.details.accepted:result.content[0].text;
  }
  return {cwd,save,disk,run,call,confirmed};
}
function notice(text) {
  assert.match(text,/tmf_keep/);
  return text.match(/"notice":"([^"]+)"/)[1];
}
for(const tool of ['write','edit','apply_patch']) {
  test('keep: native '+tool+' preserves exact draft and rearms on next change',async t=>{
    const {call,save,disk,confirmed}=fixture(t);
    const source='export const price = 12;\n',initial='export const total = 0;\n';
    const draft="import {price} from './price.js';\nexport const total = price; // 原稿\n";
    save('price.ts',source);save('cart.ts',initial);
    await call('read',{path:'price.ts'});await call('read',{path:'cart.ts'});
    await call('write',{path:'price.ts',content:source+'// comment\n'},'b');
    const params=tool==='write'?{path:'cart.ts',content:draft}:tool==='edit'?
      {path:'cart.ts',edits:[{oldText:initial,newText:draft}]}:
      {input:'*** Begin Patch\n*** Update File: cart.ts\n@@\n-'+initial+draft.trimEnd().split('\n').map(s=>'+'+s+'\n').join('')+'*** End Patch'};
    const n=notice(await call(tool,params));
    assert.equal(disk('cart.ts'),initial);
    await call('read',{path:'price.ts'});
    assert.equal(await call('tmf_keep',{notice:n},'b'),false);
    assert.equal(await call('tmf_keep',{notice:n}),true);
    assert.equal(disk('cart.ts'),initial);
    await call(tool,params);
    assert.equal(disk('cart.ts'),draft);
    assert.equal(tmf.debugState().pending,0);
    assert.equal(confirmed.filter(s=>s.includes('cleared 1 pending')).length,1);
    await call('write',{path:'price.ts',content:source+'// another change\n'},'b');
    assert.match(await call('write',{path:'cart.ts',content:draft+'// next\n'}),/need_read/);
    assert.equal(await call('tmf_keep',{notice:n}),false);
  });
}
test('keep: independent choices on two targets survive a deferred patch',async t=>{
  const {call,save,disk,confirmed}=fixture(t);
  const initial='export const total = 0;\n';
  const src='export const price=12;\n';
  const draft="import {price} from './price.js';\nexport const total = price;\n";
  const names=['one.ts','two.ts'];
  for(const name of names)save(name,initial);
  save('price.ts',src);
  await call('read',{path:'price.ts'});
  save('price.ts',src+'// comment\n');
  const ids=[];
  for(const name of names)ids.push(notice(await call('write',{path:name,content:draft})));
  assert.notEqual(ids[0],ids[1]);
  await call('read',{path:'price.ts'});
  assert.equal(await call('tmf_keep',{notice:ids[0]}),true);
  const hunk=name=>'*** Update File: '+name+'\n@@\n-'+initial+draft.trimEnd().split('\n').map(s=>'+'+s+'\n').join('');
  const patch=()=>call('apply_patch',{input:'*** Begin Patch\n'+names.map(hunk).join('')+'*** End Patch'});
  assert.equal(notice(await patch()),ids[1]);
  for(const name of names)assert.equal(disk(name),initial);
  assert.equal(await call('tmf_keep',{notice:ids[1]}),true);
  await patch();
  for(const name of names)assert.equal(disk(name),draft);
  assert.equal(tmf.debugState().pending,0);
  assert.equal(confirmed.filter(s=>s.includes('cleared 2 pending')).length,1);
});

for(const java of [false,true]){
  test('keep: native '+(java?'Java':'Python')+' unchanged use needs no rewrite',async t=>{
    const {cwd,call,save,disk,run,confirmed}=fixture(t);
    const dep=java?'api/Price.java':'price.py',target=java?'Client.java':'cart.py';
    if(java){
      fs.mkdirSync(path.join(cwd,'api'));
      process.env.TMF_JAVA_CLASSPATH='classes';
    }
    const source=java?'package api;\npublic class Price {\n public static int rate(){return 12;}\n}\n':'def rate():\n    return 12\n';
    const initial=java?'class Client { int total(){return api.Price.rate();} }\n':'from price import rate\n\ndef total():\n    return rate()\n';
    const draft=initial.replace('rate()','rate()+1');
    save(dep,source);
    if(java)run('javac','-g','-d','classes',dep);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    await call('read',{path:dep});
    await call('write',{path:target,content:initial});
    const changed=source.replace('12','1200');
    await call('write',{path:dep,content:changed},'b');
    if(java)run('javac','-g','-d','classes',dep);
    const params={path:target,content:draft};
    const first=notice(await call('write',params));
    assert.equal(disk(target),initial);
    assert.equal(await call('read',{path:dep}),changed);
    assert.equal(await call('tmf_keep',{notice:first}),true);
    assert.match(await call('write',params),/Successfully wrote/);
    assert.equal(disk(target),draft);
    assert.equal(tmf.debugState().pending,0);
    assert.equal(confirmed.filter(s=>s.includes('cleared 1 pending')).length,1);
    assert.match(await call('write',{path:target,content:draft.replace('+1','+2')}),/Successfully wrote/);
  });
}

test('keep: retaining a Java call in a revised draft does not require another read',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  fs.mkdirSync(path.join(cwd,'api'));
  process.env.TMF_JAVA_CLASSPATH='classes';
  const dep='api/Price.java',target='Client.java';
  const source='package api;\npublic class Price {\n public static int rate(){return 12;}\n}\n';
  const initial='class Client { int total(){return api.Price.rate();} }\n';
  save(dep,source);
  run('javac','-g','-d','classes',dep);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  const submit=content=>call('write',{path:target,content});
  await call('read',{path:dep});
  await submit(initial);
  const changed=source.replace('12','1200');
  await call('write',{path:dep,content:changed},'b');
  run('javac','-g','-d','classes',dep);
  const first=notice(await submit(initial.replace('rate()','rate()+1')));
  assert.equal(await call('read',{path:dep}),changed);
  const revised=initial.replace('rate()','rate()+2');
  const denial=await submit(revised);
  assert.match(denial,/unchanged_java_use/);
  assert.equal(disk(target),initial);
  assert.equal(await call('tmf_keep',{notice:first}),false);
  assert.equal(await call('tmf_keep',{notice:notice(denial)}),true);
  assert.match(await submit(revised),/Successfully wrote/);
  assert.equal(disk(target),revised);
  assert.equal(tmf.debugState().pending,0);
});

for(const java of [false,true]){
  test('restart: native '+(java?'Java':'Python')+' unchanged use needs no rewrite',async t=>{
    const {cwd,call,save,disk,run,confirmed}=fixture(t);
    const dep=java?'api/Price.java':'price.py',target=java?'Client.java':'cart.py';
    if(java){
      fs.mkdirSync(path.join(cwd,'api'));
      process.env.TMF_JAVA_CLASSPATH='classes';
    }
    const source=java?'package api;\npublic class Price {\n public static int rate(){return 12;}\n}\n':'def rate():\n    return 12\n';
    const initial=java?'class Client { int total(){return api.Price.rate();} }\n':'from price import rate\n\ndef total():\n    return rate()\n';
    const draft=initial.replace('rate()','rate()+1');
    save(dep,source);
    if(java)run('javac','-g','-d','classes',dep);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    await call('read',{path:dep});
    await call('write',{path:target,content:initial});
    const changed=source.replace('12','1200');
    await call('write',{path:dep,content:changed},'b');
    if(java)run('javac','-g','-d','classes',dep);
    const params={path:target,content:draft};
    const first=notice(await call('write',params));
    assert.equal(disk(target),initial);
    assert.equal(await call('read',{path:dep}),changed);
    tmf.resetState();
    assert.equal(await call('tmf_keep',{notice:first}),false);
    const next=notice(await call('write',params));
    assert.equal(disk(target),initial);
    assert.equal(await call('read',{path:dep}),changed);
    assert.equal(await call('tmf_keep',{notice:next}),true);
    assert.match(await call('write',params),/Successfully wrote/);
    assert.equal(disk(target),draft);
    assert.equal(tmf.debugState().pending,0);
    assert.equal(confirmed.filter(s=>s.includes('cleared 1 pending')).length,1);
    assert.match(await call('write',{path:target,content:draft.replace('+1','+2')}),/Successfully wrote/);
  });
}

test('resource basis stays unchanged until the target is confirmed',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='loader.py',target='cart.py';
  const loader='import os\n\ndef load(name):\n    with open(os.path.join(os.path.dirname(__file__), name)) as f:\n        return f.read()\n';
  const initial="from loader import load\nprice = load('price.txt')\n";
  const draft=initial.replace('price =','total =');
  save(dep,loader);save('price.txt','12');
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep});
  const submit=content=>call('write',{path:target,content});
  assert.match(await submit(initial),/Successfully wrote/);
  const dir=path.join(cwd,'.tmf','python-observed');
  const record=()=>fs.readFileSync(path.join(dir,fs.readdirSync(dir,{recursive:true}).find(x=>x.includes(path.sep))),'utf8');
  const old=record();
  assert.match(old,/price\.txt/);
  save('price.txt','1200');
  const first=notice(await submit(draft));
  assert.equal(await call('read',{path:dep}),loader);
  assert.equal(record(),old);
  assert.equal(await call('tmf_keep',{notice:first}),true);
  assert.equal(record(),old);
  tmf.resetState();
  const next=notice(await submit(draft));
  assert.equal(disk(target),initial);
  assert.equal(await call('read',{path:dep}),loader);
  assert.equal(await call('tmf_keep',{notice:next}),true);
  assert.match(await submit(draft),/Successfully wrote/);
  assert.equal(disk(target),draft);
  assert.notEqual(record(),old);
  tmf.resetState();
  assert.match(await submit(initial),/Successfully wrote/);
});

for (const tool of ['edit','apply_patch']) {
  test('restart: '+tool+' can finish a revised draft after a new read',async t=>{
    const {call,save,disk}=fixture(t);
    const dep='price.ts',target='cart.ts',initial='export const total = 0;\n';
    save(dep,'export const price = 12;\n');save(target,initial);
    await call('read',{path:dep});await call('read',{path:target});
    save(dep,'export const price = 1200;\n');
    const submit=content=>call(tool,tool==='edit'?{path:target,edits:[{oldText:initial,newText:content}]}:
      {input:'*** Begin Patch\n*** Update File: cart.ts\n@@\n-'+initial+content.trimEnd().split('\n').map(x=>'+'+x+'\n').join('')+'*** End Patch'});
    const draft="import {price} from './price.js';\nexport const total = price;\n";
    notice(await submit(draft));await call('read',{path:dep});tmf.resetState();
    notice(await submit(draft));assert.equal(disk(target),initial);
    await call('read',{path:dep});
    const revision=draft.replace('= price;', '= price / 100;');
    await submit(revision);assert.equal(disk(target),revision);tmf.resetState();
    assert.match(await call('write',{path:target,content:revision+'// next\n'}),/Successfully wrote/);
  });
}

test('verified Python protocol: caller-specific, partial reread, keep and a new change',async t=>{
  const {cwd,call,save,disk,run,confirmed}=fixture(t);
  const dep='storage.py',target='summary.py';
  const src='class Bucket:\n    def __len__(self):\n        return 5\n\n    def other(self):\n        return 8\n';
  const base='from storage import Bucket\ndef size():\n    return len(Bucket())\n';
  const draft=base+'\ndef left():\n    return size() - 2\n';
  const params={path:target,content:draft};
  save(dep,src);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep,offset:2,limit:2});
  await call('write',{path:target,content:base});
  assert.equal(disk(target),base);
  await call('write',{path:dep,content:src.replace('5','7')},'b');
  const msg=await call('write',params);
  assert.match(msg,/storage\.py/);
  const id=notice(msg);
  assert.equal(disk(target),base);
  await call('read',{path:dep},'b');
  assert.equal(await call('tmf_keep',{notice:id}),false);
  await call('read',{path:dep,offset:5,limit:2});
  assert.equal(await call('tmf_keep',{notice:id}),false);
  await call('read',{path:dep,offset:2,limit:2});
  assert.equal(await call('tmf_keep',{notice:id}),true);
  assert.equal(disk(target),base);
  assert.match(await call('write',params),/Successfully wrote/);
  assert.equal(disk(target),draft);
  assert.equal(tmf.debugState().pending,0);
  assert.equal(confirmed.filter(s=>s.includes('cleared 1 pending')).length,1);
  const next=draft.replace('- 2','- 3');
  await call('write',{path:dep,content:src.replace('5','7').replace('8','9')},'b');
  assert.match(await call('write',{path:target,content:next}),/Successfully wrote/);
  // The peer's earlier change to other() can itself prompt a notice. Never
  // treat an attempted peer edit as a new upstream version without a receipt.
  const change={path:dep,content:src.replace('5','33')};
  assert.equal(disk(dep),src.replace('5','7').replace('8','9'));
  const peer=await call('write',change,'b');
  if (!peer.startsWith('Successfully wrote')) {
    const peerNotice=notice(peer);
    assert.equal(await call('read',{path:dep},'b'),src.replace('5','7').replace('8','9'));
    assert.equal(await call('tmf_keep',{notice:peerNotice},'b'),true);
    assert.match(await call('write',change,'b'),/Successfully wrote/);
  }
  assert.equal(disk(dep),change.content);
  assert.match(await call('write',{path:target,content:draft}),/storage\.py/);
  assert.equal(disk(target),next);
});

test('protocol discovery cannot make an unwarmed Python workspace unusable',async t=>{
  const {call,save,disk}=fixture(t);
  const src='class Packet:\n    def __str__(self):\n        return "text"\n';
  const first='from packet import Packet\ndef display():\n    return str(Packet())\n';
  save('packet.py',src);
  await call('read',{path:'packet.py'});
  assert.match(await call('write',{path:'ui.py',content:first}),/Successfully wrote/);
  const next=first+'\ndef prefix(): return display() + "!"\n';
  assert.match(await call('write',{path:'ui.py',content:next}),/Successfully wrote/);
  assert.equal(disk('ui.py'),next);
});

test('protocol: old evidence survives reset, but the unsent keep decision does not',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const src='class Latch:\n    def __contains__(self, key):\n        return False\n';
  const first='from gate import Latch\ndef check(key):\n    return key in Latch()\n';
  const params={path:'app.py',content:first+'\ndef available(): return check(1)\n'};
  save('gate.py',src);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,'gate.py','--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:'gate.py'});
  await call('write',{path:'app.py',content:first});
  save('gate.py',src.replace('False','True'));
  const firstId=notice(await call('write',params));
  await call('read',{path:'gate.py'});
  assert.equal(await call('tmf_keep',{notice:firstId}),true);
  assert.equal(disk('app.py'),first);
  tmf.resetState();
  assert.equal(await call('tmf_keep',{notice:firstId}),false);
  const nextId=notice(await call('write',params));
  assert.notEqual(nextId,firstId);
  assert.equal(disk('app.py'),first);
  await call('read',{path:'gate.py'});
  assert.equal(await call('tmf_keep',{notice:nextId}),true);
  assert.match(await call('write',params),/Successfully wrote/);
  assert.equal(disk('app.py'),params.content);
  tmf.resetState();
  assert.match(await call('write',{path:'app.py',content:params.content.replace('check(1)','check(2)')}),/Successfully wrote/);
});

for(const kind of ['protocol','direct']) {
  test('source basis '+kind+': a note is a change, a confirmed write resolves it, another note re-arms',async t=>{
    const {cwd,call,save,disk,run}=fixture(t);
    const dep='units.py', dest='cart.py';
    const source=kind==='protocol'?'class Cost:\n    def __len__(self):\n        return 12  # 单位：元\n':'def price():\n    return 12  # 单位：元\n';
    const first=kind==='protocol'?'from units import Cost\ndef subtotal():\n    return len(Cost())\n':'from units import price\ndef subtotal():\n    return price()\n';
    const draft=first+'\ndef total(): return subtotal()+1\n';
    const change={path:dest,content:draft};
    save(dep,source);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    await call('read',{path:dep});
    assert.match(await call('write',{path:dest,content:first}),/Successfully wrote/);
    await call('write',{path:dep,content:source.replace('元','分')},'b');
    assert.equal(disk(dep),source.replace('元','分'));
    const reason=await call('write',change),id=notice(reason);
    assert.match(reason,/units\.py/);assert.equal(disk(dest),first);
    await call('read',{path:dep},'b');
    assert.equal(await call('tmf_keep',{notice:id}),false);
    await call('read',{path:dep});
    assert.equal(await call('tmf_keep',{notice:id}),true);
    assert.equal(disk(dest),first);
    assert.match(await call('write',change),/Successfully wrote/);
    assert.equal(disk(dest),draft);assert.equal(tmf.debugState().pending,0);
    tmf.resetState();
    const next=draft.replace('+1','+2');
    assert.match(await call('write',{path:dest,content:next}),/Successfully wrote/);
    assert.match(await call('write',{path:dep,content:source.replace('元','厘')},'b'),/Successfully wrote/);
    assert.match(await call('write',change),/need_read/);assert.equal(disk(dest),next);
  });
}

for(const indirect of [false,true]) {
  test('data basis: '+(indirect?'helper':'direct')+' JSON exact read, changed bytes, explicit keep, restart',async t=>{
    const {cwd,call,save,disk}=fixture(t);
    const name='codes.json',before='{\n  "EUR": 1\n}\n',after=before.replace('1','2');
    const client='export const prev = 0;\n', file='view.ts';
    const content=indirect?"import labels from './codes.cjs';\nexport const n = labels.EUR;\n":
      "import codes from './codes.json';\nexport const n = codes.EUR;\n";
    const req={path:file,content};
    save(name,before);save(file,client);
    if(indirect)save('codes.cjs',"module.exports=require('./codes.json');\n");
    await call('read',{path:name,offset:1,limit:1});
    await call('read',{path:name,offset:2,limit:2});
    await call('write',{path:name,content:after},'b');
    assert.equal(disk(name),after);
    const msg=await call('write',req);
    assert.match(msg,/codes\.json/);assert.equal(disk(file),client);
    const first=notice(msg);
    await call('read',{path:name,offset:1,limit:1});
    await call('read',{path:name},'b');
    assert.equal(await call('tmf_keep',{notice:first}),false);
    await call('read',{path:name,offset:2,limit:2});
    assert.equal(await call('tmf_keep',{notice:first}),true);
    assert.equal(disk(file),client);
    tmf.resetState();
    assert.equal(await call('tmf_keep',{notice:first}),false);
    const second=notice(await call('write',req));
    await call('read',{path:name});
    assert.equal(await call('tmf_keep',{notice:second}),true);
    assert.match(await call('write',req),/Successfully wrote/);
    assert.equal(disk(file),content);
    const next=content+'// next\n';
    assert.match(await call('write',{path:file,content:next}),/Successfully wrote/);
    await call('write',{path:name,content:after.replace('2','  2')},'b');
    assert.equal(disk(name),after.replace('2','  2'));
    assert.match(await call('write',req),/need_read/);assert.equal(disk(file),next);
  });
}
test('data basis: no synthetic read, cross-version page join, dynamic or unrelated dependency',async t=>{
  const {call,save,disk}=fixture(t);
  const dep='config.json', file='ui.js', v1='{\n "tax": 1\n}\n', v2=v1.replace('1','2');
  const direct="const a = require('./config.json');module.exports=a.tax;\n";
  save(dep,v1);
  await call('read',{path:dep,offset:1,limit:1});
  save(dep,v2);
  await call('read',{path:dep,offset:2,limit:2});
  save(dep,v1);
  assert.match(await call('write',{path:file,content:direct}),/Successfully wrote/);
  await call('read',{path:dep});
  save(dep,v2);
  for(const content of ["const a = require('./config'+'.json');\n","export const tag = 8;\n"]){
    assert.match(await call('write',{path:file,content}),/Successfully wrote/);
    assert.equal(disk(file),content);
  }
  assert.match(await call('write',{path:file,content:direct}),/need_read/);
  assert.notEqual(disk(file),direct);
});

test('route probe: current host hook without creating a file or read basis',async t=>{
  const {cwd,call,save}=fixture(t);
  const nonce='a'.repeat(32), file='.tmf-route-'+nonce+'.txt';
  const before=fs.readdirSync(cwd);
  const msg=await call('read',{path:file});
  assert.ok(msg.includes('TMF [route_v1] '+nonce+' mode=block keep=true claims_dir=absent'),msg);
  assert.deepEqual(fs.readdirSync(cwd),before);
  assert.equal(tmf.debugState().pending,0);
  save(file,'real content');
  assert.match(await call('read',{path:file}),/real content/);
  const cfg={repos:[{repoRoot:cwd}]};
  assert.equal(tmf.runPreToolUse({toolName:'read',params:{path:path.join(sandbox,file)}},cwd,cfg),undefined);
});

for (const tool of ['write','edit','apply_patch']) {
  test('first Python use: '+tool+' must compare the reader before establishing any edge',async t=>{
    const {cwd,call,save,disk,run}=fixture(t);
    const dep='price.py',target='cart.py',before='total = 0\n';
    const unit='class Price:\n    def __len__(self):\n        return 3  # yuan\n';
    const body='from price import Price\ntotal = len(Price())\n';
    save(dep,unit);save(target,before);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    const params=tool==='write'?{path:target,content:body}:tool==='edit'?
      {path:target,edits:[{oldText:before,newText:body}]}:
      {input:'*** Begin Patch\n*** Update File: cart.py\n@@\n-'+before+'+from price import Price\n+total = len(Price())\n*** End Patch'};
    assert.equal(await call('read',{path:dep}),unit);
    assert.equal(await call('read',{path:target}),before);
    const v2=unit.replace('yuan','fen');
    await call('write',{path:dep,content:v2},'b');
    assert.equal(disk(dep),v2);
    const first=await call(tool,params);
    assert.match(first,/need_read/);assert.match(first,/price\.py/);assert.equal(disk(target),before);
    assert.equal(await call('read',{path:dep}),v2);
    assert.equal(await call('tmf_keep',{notice:notice(first)}),true);
    tmf.resetState();
    const retry=await call(tool,params);
    assert.match(retry,/need_read/);assert.equal(disk(target),before);
    assert.equal(await call('read',{path:dep}),v2);
    assert.equal(await call('tmf_keep',{notice:notice(retry)}),true);
    await call(tool,params);
    assert.equal(disk(target),body);assert.equal(tmf.debugState().pending,0);
    tmf.resetState();
    const next=body.replace('len(Price())','len(Price())+1');
    await call('write',{path:target,content:next});
    assert.equal(disk(target),next);
    await call('write',{path:dep,content:unit},'b');
    assert.equal(disk(dep),unit);
    assert.match(await call('write',{path:target,content:body}),/need_read/);
    assert.equal(disk(target),next);
  });
}

test('first Python use: no cross-session, partial or shadowed evidence',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='price.py',unit='def rate():\n    return 3  # yuan\n';
  const draft='from price import rate\ndef f(): return rate()\n';
  save(dep,unit);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep},'reader');
  await call('read',{path:dep,offset:1,limit:1},'partial');
  await call('write',{path:dep,content:unit.replace('yuan','fen')},'peer');
  for(const who of ['other','partial','reader']){
    const file=who+'.py',content=who==='reader'?draft.replace('f()','f(rate)'):draft;
    await call('write',{path:file,content},who);
    assert.equal(disk(file),content);
  }
});

test('first Python use: a confirmed self-write updates only the complete reader',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='amount.py',v1='def amount():\n    return 12  # yuan\n';
  const v2=v1.replace('yuan','fen');
  const draft='from amount import amount\ndef price(): return amount()\n';
  save(dep,v1);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  for (const who of ['a','b']) assert.equal(await call('read',{path:dep},who),v1);
  await call('edit',{path:dep,edits:[{oldText:'yuan',newText:'fen'}]},'a');
  assert.equal(disk(dep),v2);
  assert.match(await call('write',{path:'mine.py',content:draft},'a'),/Successfully wrote/);
  assert.match(await call('write',{path:'other.py',content:draft},'b'),/need_read/);
  assert.equal(fs.existsSync(path.join(cwd,'other.py')),false);
});

for (const tool of ['write','edit','apply_patch']) {
  test('Python deletion: '+tool+' checks a surviving call before removing just one argument',async t=>{
    const {cwd,call,save,disk,run}=fixture(t);
    const dep='price.py',dest='cart.py';
    const rate='def rate(x, normalize=False):\n    return x  # yuan\n';
    const changed=rate.replace('yuan','fen');
    const line='        normalize=False,\n';
    const before='from price import rate\ndef total():\n    return rate(\n        x=12,\n'+line+'    )\n';
    const after=before.replace(line,'');
    save(dep,rate);
    save(dest,before);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    assert.equal(await call('read',{path:dep}),rate);
    assert.equal(await call('read',{path:dest}),before);
    await call('write',{path:dep,content:changed},'b');
    assert.equal(disk(dep),changed);
    const params=tool==='write'?{path:dest,content:after}:tool==='edit'?
      {path:dest,edits:[{oldText:line,newText:''}]}:
      {input:'*** Begin Patch\n*** Update File: cart.py\n@@\n         x=12,\n-'+line+'     )\n*** End Patch'};
    const blocked=await call(tool,params);
    assert.equal(disk(dest),before);
    assert.match(blocked,/need_read/);
    assert.match(blocked,/price\.py/);
    assert.equal(await call('read',{path:dep}),changed);
    assert.equal(await call('tmf_keep',{notice:notice(blocked)}),true);
    assert.equal(disk(dest),before);
    await call(tool,params);
    assert.equal(disk(dest),after);
    assert.equal(tmf.debugState().pending,0);
    const next=after.replace('x=12','x=13');
    await call('write',{path:dest,content:next});
    assert.equal(disk(dest),next);
  });
}

function pythonModules(f, size) {
  const src=i=>'def rate'+i+'():\n    return 12  # yuan\n';
  let imports='',body='def total():\n';
  // Python's _names visits these consecutive assignments in reverse.
  for(let i=size;i>=1;i--){
    f.save('price'+i+'.py',src(i));
    imports+='from price'+i+' import rate'+i+'\n';
    body+='    unit'+i+' = rate'+i+'()\n';
  }
  const target='cart.py',dep='price'+size+'.py';
  const draft=n=>imports+body+'    return unit'+size+' + '+n+'\n';
  f.run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),f.cwd,dep,'--state-root',path.join(f.cwd,'.tmf'));
  return {target,dep,src,draft};
}

async function nextPrompt(f,who='a',sessionId=who+'-id'){
  const {n:getRunner}=await chunk('hook-runner-global-DcL0_mi5');
  const result=await getRunner().runBeforePromptBuild({prompt:'continue',messages:[]},
    {sessionKey:f.cwd+who,sessionId,runId:'later',agentId:'fixture'});
  return result?.appendContext??'';
}

for(const previous of [false,true]){
  test('Python budget: verified dependency at rank 70, '+(previous?'after restart':'first submission'),async t=>{
    const f=fixture(t);
    const {target,dep,src,draft}=pythonModules(f,70);
    assert.equal(await f.call('read',{path:dep}),src(70));
    if(previous){
      for(let i=0;i<65;i++){
        const p='unrelated'+i+'.py';
        f.save(p,'k=1\n');
        await f.call('read',{path:p});
      }
      await f.call('write',{path:target,content:draft(1)});
      assert.equal(f.disk(target),draft(1));
      tmf.resetState(); // no complete-read fallback
    }
    const newer=src(70).replace('yuan','fen');
    await f.call('write',{path:dep,content:newer},'b');
    assert.equal(f.disk(dep),newer);
    const args={path:target,content:draft(2)};
    const stop=await f.call('write',args);
    assert.match(stop,/need_read/);
    assert.match(stop,/price70\.py/);
    if(previous)assert.equal(f.disk(target),draft(1));
    else assert.equal(fs.existsSync(path.join(f.cwd,target)),false);
    assert.equal(await f.call('read',{path:dep}),newer);
    assert.equal(await f.call('tmf_keep',{notice:notice(stop)}),true);
    await f.call('write',args);
    assert.equal(f.disk(target),draft(2));
    assert.equal(tmf.debugState().pending,0);
    await f.call('write',{path:target,content:draft(3)});
    assert.equal(f.disk(target),draft(3));
  });
}

test('Python budget: incomplete is not stale, and the owner alone gets a bounded advisory',async t=>{
  const f=fixture(t);
  const {target,draft}=pythonModules(f,17);
  for(let i=1;i<=17;i++)await f.call('read',{path:'price'+i+'.py'});
  await f.call('write',{path:target,content:draft(1)});
  assert.equal(f.disk(target),draft(1));
  assert.equal(tmf.debugState().pending,0);
  assert.equal(await nextPrompt(f,'b'),'');
  assert.equal(await nextPrompt(f,'a','replacement-id'),'');
  const note=await nextPrompt(f);
  assert.match(note,/partial_coverage/);
  assert.match(note,/check cart\.py: .*module checks=1.*price17\.py/);
  assert.match(note,/record cart\.py: .*module checks=1.*price17\.py/);
  assert.doesNotMatch(note,/need_read|tmf_keep|yuan|return 12/);
  assert.ok(note.length<1800);
  assert.equal(await nextPrompt(f),'');
});

test('Python budget: an adequate scan has no advisory',async t=>{
  const f=fixture(t);
  const {target,draft}=pythonModules(f,16);
  for(let i=1;i<=16;i++)await f.call('read',{path:'price'+i+'.py'});
  await f.call('write',{path:target,content:draft(1)});
  assert.equal(f.disk(target),draft(1));
  assert.equal(await nextPrompt(f),'');
});

const targetSource = '# intro\ndef rate():\n    # 元\n    return 12\n\ndef shipping():\n    return 5\n';
function targetFixture(t) {
  const f=fixture(t);
  const file='price.py';
  f.save(file,targetSource);
  const warm=()=>f.run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),
    f.cwd,file,'--state-root',path.join(f.cwd,'.tmf'));
  warm();
  return {...f,file,warm};
}

for (const tool of ['write','edit','apply_patch']) {
  test('Python target: '+tool+' protects a comment and accepts a complete reread', async t=>{
    const {file,call,disk}=targetFixture(t);
    const v2=targetSource.replace('元','分');
    assert.equal(await call('read',{path:file}),targetSource);
    await call('write',{path:file,content:v2},'b');
    assert.equal(disk(file),v2);
    const update=source=>call(tool,tool==='write'?{path:file,content:source.replace('return 5','return 8')}:
      tool==='edit'?{path:file,edits:[{oldText:'return 5',newText:'return 8'}]}:
      {input:'*** Begin Patch\n*** Update File: price.py\n@@\n-    return 5\n+    return 8\n*** End Patch'});
    const reason=await update(targetSource);
    assert.match(reason,/need_read.*price\.py/);
    assert.match(reason,/function.*unchanged.*comment.*formatting/i);
    assert.equal(disk(file),v2);
    await call('read',{path:file,offset:1,limit:1});
    assert.match(await update(targetSource),/need_read/);
    assert.equal(disk(file),v2);
    assert.equal(await call('read',{path:file}),v2);
    await update(v2);
    assert.equal(disk(file),v2.replace('return 5','return 8'));
  });
}

test('Python target: refreshed index and restart cannot replace the reader',async t=>{
  const {file,call,disk,warm}=targetFixture(t);
  const v2=targetSource.replace('12','1200');
  await call('read',{path:file});
  await call('write',{path:file,content:v2},'b');
  assert.equal(disk(file),v2);
  warm();
  tmf.resetState();
  const result=await call('write',{path:file,content:targetSource.replace('return 5','return 8')});
  assert.match(result,/need_read.*price\.py/);
  assert.doesNotMatch(result,/unchanged|comment/i);
  assert.equal(disk(file),v2);
});

test('Python target: changed code, own receipt and reread supersede stale shared target only',async t=>{
  const {file,call,disk}=targetFixture(t);
  const v2=targetSource.replace('12','1200');
  for(const who of ['a','b']) await call('read',{path:file},who);
  await call('write',{path:file,content:v2},'b');
  const v3=v2.replace('return 5','return 8');
  await call('write',{path:file,content:v3},'b');
  assert.equal(disk(file),v3);
  const r=await call('write',{path:file,content:targetSource});
  assert.match(r,/need_read.*price\.py/);
  assert.match(r,/Changed function: "rate" .*current lines 2-4/);
  assert.doesNotMatch(r,/unchanged|comment/i);
  assert.equal(disk(file),v3);
  await call('read',{path:file});
  const v4=v3.replace('return 8','return 9');
  await call('write',{path:file,content:v4});
  assert.equal(disk(file),v4);
});

test('Python target: newer partial page cannot erase old whole-file dependency',async t=>{
  const {file,call,cwd,save}=targetFixture(t);
  await call('read',{path:file});
  save(file,targetSource.replace('元','分'));
  await call('read',{path:file,offset:1,limit:1});
  const result=await call('write',{path:'cart.py',content:'from price import rate\ntotal=rate()\n'});
  assert.match(result,/need_read.*price\.py/);
  assert.equal(fs.existsSync(path.join(cwd,'cart.py')),false);
});

test('Python target: rereading the target never cancels a dependency check',async t=>{
  const {file,call,disk,save}=targetFixture(t);
  save('cart.py','from price import rate\ntotal=rate()\n');
  await call('read',{path:file});
  await call('read',{path:'cart.py'});
  save(file,targetSource.replace('元','分'));
  const before=disk('cart.py');
  assert.match(await call('write',{path:'cart.py',content:before.replace('rate()','rate()+1')}),/need_read.*price\.py/);
  assert.equal(disk('cart.py'),before);
});

test('Python target: unsupported, missing or ambiguous evidence never says functions are unchanged',async t=>{
  const {file,call,save,disk,cwd}=targetFixture(t);
  await call('read',{path:file});
  const propose=()=>call('write',{path:file,content:targetSource+'# proposed\n'});
  for(const changed of [
    targetSource+'def new_rate(): return 2\n',
    targetSource+'def rate(): return 99\n',
    targetSource.replace('return 12','return ('),
    targetSource.replace('12','1200'),
  ]) {
    save(file,changed);
    const r=await propose();
    assert.match(r,/need_read.*price\.py/);
    assert.doesNotMatch(r,/unchanged|comment/i);
    assert.equal(disk(file),changed);
  }
  fs.renameSync(path.join(cwd,'.tmf','index'),path.join(cwd,'aside'));
  const v2=targetSource.replace('元','分');
  save(file,v2);
  const missingIndex=await propose();
  assert.match(missingIndex,/need_read.*price\.py/);
  assert.doesNotMatch(missingIndex,/unchanged|comment/i);
  assert.equal(disk(file),v2);
  assert(!fs.existsSync(path.join(cwd,'.tmf','index')));
});

test('Python target: same-file calls, completed pages and subsequent changes',async t=>{
  const {file,call,save,disk}=targetFixture(t);
  await call('read',{path:file});
  const changed=targetSource.replace('12','1200');
  save(file,changed);
  await call('read',{path:file,offset:1,limit:2});
  const draft=changed.replace('return 5','return rate()+5');
  const write=()=>call('write',{path:file,content:draft});
  assert.match(await write(),/need_read/);
  await call('read',{path:file,offset:3,limit:20});
  assert.match(await write(),/Successfully wrote/);
  assert.equal(disk(file),draft);
  save(file,draft+'# peer\n');
  assert.match(await write(),/need_read/);
  assert.equal(disk(file),draft+'# peer\n');
});

test('Python target: changed module constant is not described as a comment-only edit',async t=>{
  const {file,call,disk,save}=targetFixture(t);
  await call('read',{path:file});
  const next='CURRENCY="CNY"\n'+targetSource;
  save(file,next);
  const r=await call('write',{path:file,content:targetSource});
  assert.match(r,/function.*unchanged.*outside/i);
  assert.doesNotMatch(r,/only comments|comment.only/i);
  assert.equal(disk(file),next);
});

test('Python target: verified CRLF read is independent of Git text conversion',async t=>{
  const {file,call,run,save,disk,warm}=targetFixture(t);
  run('git','config','core.autocrlf','true');
  const crlf=targetSource.replaceAll('\n','\r\n');
  save(file,crlf);
  warm();
  save(file,crlf.replace('12','1200'));
  await call('read',{path:file});
  const next=disk(file).replace('return 5','return 8');
  assert.match(await call('write',{path:file,content:next}),/Successfully wrote/);
  assert.equal(disk(file),next);
});

for (const tool of ['write','edit','apply_patch']) for (const dep of ['rate.ts','rate.json']) {
  test('continuity: missing '+dep+' before '+tool,async t=>{
    const {cwd,call,save,disk}=fixture(t);
    const file='cart.ts', old='export const value=0;\n';
    const draft="import rate from './"+dep.replace('.ts','.js')+"';\nexport const value=rate;\n";
    const req=tool==='write'?{path:file,content:draft}:tool==='edit'?
      {path:file,edits:[{oldText:old,newText:draft}]}:
      {input:'*** Begin Patch\n*** Update File: cart.ts\n@@\n-'+old+draft.trimEnd().split('\n').map(s=>'+'+s+'\n').join('')+'*** End Patch'};
    const original=dep.endsWith('ts')?'export default 1;\n':'1\n';
    save(file,old);save(dep,original);
    await call('read',{path:dep});
    fs.renameSync(path.join(cwd,dep),path.join(cwd,'elsewhere'));
    const msg=await call(tool,req);
    assert.equal(disk(file),old);
    assert.match(msg,/missing.*rate\./);
    const n=notice(msg);
    assert.equal(await call('tmf_keep',{notice:n},'b'),false);
    assert.equal(await call('tmf_keep',{notice:n}),true);
    assert.equal(disk(file),old);
    await call(tool,req);
    assert.equal(disk(file),draft);
    tmf.resetState();
    await call('write',{path:file,content:draft+'// next\n'});
    assert.equal(disk(file),draft+'// next\n');
    save(dep,original.replace('1','2'));
    const again=await call('write',{path:file,content:draft});
    assert.match(again,/need_read.*rate\./);
    assert.equal(disk(file),draft+'// next\n');
  });
}
test('continuity: removed import after missing notice is not an obligation',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  save('x.ts','export default 0;\n');
  save('a.ts','// old\n');await call('read',{path:'x.ts'});
  fs.unlinkSync(path.join(cwd,'x.ts'));
  assert.match(await call('write',{path:'a.ts',content:"import './x';\n"}),/missing.*x\.ts/);
  await call('write',{path:'a.ts',content:'// gone\n'});
  assert.equal(disk('a.ts'),'// gone\n');
});
test('continuity: first Python dependency after restart and unrelated page',async t=>{
  const {cwd,file,call,save}=targetFixture(t);
  await call('read',{path:file});
  tmf.resetState();
  save(file,targetSource.replace('元','分'));
  await call('read',{path:file,limit:1});
  const draft={path:'cart.py',content:'from price import rate\ntotal=rate()\n'};
  const msg=await call('write',draft);
  assert.equal(fs.existsSync(path.join(cwd,draft.path)),false);
  assert.match(msg,/need_read.*price\.py/);
  await call('read',{path:file});
  assert.equal(await call('tmf_keep',{notice:notice(msg)}),true);
  assert.match(await call('write',draft),/Successfully wrote/);
});

test('continuity: a fallback is named; changing resolution cancels keep',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  save('price.ts','export default 12;\n');
  save('view.ts','// old\n');
  const req={path:'view.ts',content:"import price from './price.js';\n"};
  await call('read',{path:'price.ts'});
  fs.unlinkSync(path.join(cwd,'price.ts'));
  save('price.js','export default 50;\n');
  const msg=await call('write',req);
  assert.match(msg,/missing.*price\.ts.*now resolves to.*price\.js/);
  const n=notice(msg);
  fs.unlinkSync(path.join(cwd,'price.js'));
  assert.equal(await call('tmf_keep',{notice:n}),false);
  const n2=notice(await call('write',req));
  assert.equal(await call('tmf_keep',{notice:n2}),true);
  save('price.ts','export default 15;\n');
  assert.match(await call('write',req),/need_read.*price\.ts/);
  assert.equal(disk('view.ts'),'// old\n');
});

test('continuity: mixed missing and changed, restart, sibling scope and return',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  const a='a.json', b='b.ts', file='cart.ts';
  save(a,'1\n'); save(b,'export default 1;\n'); save(file,'// old\n');
  for (const path of [a,b]) await call('read',{path});
  fs.unlinkSync(path.join(cwd,a));save(b,'export default 2;\n');
  const req={path:file,content:"import './a.json'; import './b';\n"};
  const msg=await call('write',req);
  assert.match(msg,/missing.*a\.json.*Read current: b\.ts/);
  const n=notice(msg);
  assert.equal(await call('tmf_keep',{notice:n}),false);
  await call('read',{path:b});
  assert.equal(await call('tmf_keep',{notice:n}),true);
  tmf.resetState();
  assert.equal(await call('tmf_keep',{notice:n}),false);
  const retry=notice(await call('write',req));
  assert.equal(disk(file),'// old\n');
  await call('read',{path:b});
  assert.equal(await call('tmf_keep',{notice:retry}),true);
  await call('write',req);assert.equal(disk(file),req.content);
  assert.match(await call('write',{...req,path:'other.ts'}),/missing.*a\.json/);
  save(a,'1\n');await call('read',{path:a});fs.unlinkSync(path.join(cwd,a));
  assert.match(await call('write',{...req,content:req.content+'// again\n'}),/missing.*a\.json/);
});

test('continuity: absence never inferred from partial or other reader',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  save('x.ts','// one\nexport default 12;\n');
  await call('read',{path:'x.ts'},'b');
  await call('read',{path:'x.ts',limit:1});
  fs.unlinkSync(path.join(cwd,'x.ts'));
  const req={path:'view.ts',content:"import './x';\n"};
  await call('write',req);assert.equal(disk(req.path),req.content);
});
test('continuity: a prior changed dependency disappears, then its import is removed',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  save('x.ts','export default 0;\n');
  save('a.ts','// old\n');await call('read',{path:'x.ts'});
  const req={path:'a.ts',content:"import './x';\n"};
  save('x.ts','export default 1;\n');
  assert.match(await call('write',req),/need_read.*x\.ts/);
  fs.unlinkSync(path.join(cwd,'x.ts'));
  assert.match(await call('write',req),/missing.*x\.ts/);
  tmf.resetState();
  assert.match(await call('write',{path:'a.ts',content:'// gone\n'}),/Successfully wrote/);
  assert.equal(disk('a.ts'),'// gone\n');
});
test('continuity: a linked import cannot count as a confirmed absence',async t=>{
  const {cwd,call,save,disk}=fixture(t);
  save('price.ts','export default 1;\n');
  save('view.ts','// old\n');
  await call('read',{path:'price.ts'});
  fs.renameSync(path.join(cwd,'price.ts'),path.join(cwd,'other.ts'));
  fs.symlinkSync('other.ts',path.join(cwd,'price.ts'));
  const msg=await call('write',{path:'view.ts',content:"import './price';\n"});
  assert.match(msg,/could not be verified/);
  assert.doesNotMatch(msg,/missing|tmf_keep/);
  assert.equal(disk('view.ts'),'// old\n');
});

const largeSource='def rate():\n    return 12  # 元\n'+'# 价格 😀 '.repeat(4).concat('\n').repeat(950);
for (const explicit of [true,false]) {
  test('automatic page: Python complete read and recovery, explicit limit='+explicit,async t=>{
    const {cwd,call,save,run,disk}=fixture(t);
    const dep='price.py',file='cart.py',draft={path:file,content:'from price import rate\ntotal=rate()\n'};
    save(dep,largeSource);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
    const readAll=async()=>{
      const first=await call('read',{path:dep,...(explicit?{limit:1250}:{})});
      const offset=Number(first.match(/Read output capped .*Use offset=(\d+)/)?.[1]);
      assert.ok(offset>1);
      const second=await call('read',{path:dep,offset});
      assert.equal(first.split('\n\n[Read output capped')[0]+'\n'+second,disk(dep));
    };
    await readAll();
    save(dep,largeSource.replace('元','分'));
    const msg=await call('write',draft);
    assert.match(msg,/need_read.*price\.py/);
    assert.equal(fs.existsSync(path.join(cwd,file)),false);
    await readAll();
    assert.equal(await call('tmf_keep',{notice:notice(msg)}),true);
    assert.match(await call('write',draft),/Successfully wrote/);
    assert.equal(disk(file),draft.content);
    save(dep,largeSource);
    assert.match(await call('write',{path:file,content:draft.content.replace('rate()','rate()+1')}),/need_read.*price\.py/);
    assert.equal(disk(file),draft.content);
  });
}
test('automatic page: no gap, other reader or different version can complete a read',async t=>{
  const {call,disk,save}=fixture(t);
  const file='large.ts',src=largeSource.replace(/^def.*\n.*\n/,'export const price=1;\n').replaceAll('#','//');
  save(file,src);
  const first=await call('read',{path:file,limit:1250});
  const offset=Number(first.match(/Use offset=(\d+)/)?.[1]);
  assert.ok(offset>1);
  await call('read',{path:file,offset},'b');
  await call('read',{path:file,offset:offset+1});
  save(file,src.replace('price=1','price=2'));
  await call('read',{path:file,offset});
  save(file,src.replace('price=1','price=3'));
  const draft='export const price=4;\n';
  assert.match(await call('write',{path:file,content:draft}),/Successfully wrote/);
  assert.equal(disk(file),draft);
});
test('automatic page: no limit, CRLF over 2000 lines, a hole remains until the missing page arrives',async t=>{
  const {call,save,disk}=fixture(t);
  const file='long.ts',old='export const total=1;\r\n'+'// 中文🍋'.repeat(5).concat('\r\n').repeat(2300);
  const draft={path:file,content:'export const total=3;\n'};
  save(file,old);
  let offset=1,pages=0;
  const parts=[];
  while(pages++<12) {
    const page=await call('read',{path:file,offset});
    const cont=page.match(/\n\n\[Read output capped .*Use offset=(\d+) to continue\.\]$/);
    parts.push(cont?page.slice(0,cont.index):page);
    if(!cont)break;
    assert.ok(Number(cont[1])>offset);
    offset=Number(cont[1]);
  }
  assert.ok(pages>=3);
  assert.equal(parts.join('\n'),old.replaceAll('\r\n','\n'));
  save(file,old.replace('total=1','total=2'));
  assert.match(await call('write',draft),/need_read/);
  assert.equal(disk(file),old.replace('total=1','total=2'));
  await call('read',{path:file,offset:1});
  await call('read',{path:file,offset});
  assert.match(await call('write',draft),/need_read/);
  assert.notEqual(disk(file),draft.content);
});

test('imported dictionary: observed block, changed comment, restart, verified keep and another edit',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='settings.py',file='client.py';
  const src='# header\nLABELS = {\n    "pt": "pt_PT",  # old\n}\n\ndef irrelevant(): return 1\n';
  const body='from settings import LABELS\n\ndef preferred(key):\n    return LABELS.get(key)\n';
  const draft={path:file,content:body+'\ndef supported(keys):\n    return [preferred(k) for k in keys]\n'};
  save(dep,src);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep,offset:2,limit:3});
  assert.match(await call('write',{path:file,content:body}),/Successfully wrote/);
  save(dep,src.replace('# old','# new'));
  tmf.resetState();
  const msg=await call('write',draft);
  assert.match(msg,/need_read.*settings\.py.*LABELS/);
  assert.equal(disk(file),body);
  await call('read',{path:dep,limit:1});
  assert.equal(await call('tmf_keep',{notice:notice(msg)}),false);
  await call('read',{path:dep});
  assert.equal(await call('tmf_keep',{notice:notice(msg)},'b'),false);
  assert.equal(await call('tmf_keep',{notice:notice(msg)}),true);
  assert.equal(disk(file),body);
  assert.match(await call('write',draft),/Successfully wrote/);
  assert.equal(disk(file),draft.content);
  tmf.resetState();
  const next={path:file,content:draft.content.replace('in keys]', 'in keys if k]')};
  assert.match(await call('write',next),/Successfully wrote/);
  save(dep,src.replace('pt_PT','pt_BR'));
  assert.match(await call('write',draft),/need_read.*settings\.py.*LABELS/);
  assert.equal(disk(file),next.content);
});
for(const existing of [false,true]) {
  test('imported dictionary: data-only file can be reread and kept, '+(existing?'prior edge':'first write'),async t=>{
    const {cwd,call,save,disk,run}=fixture(t);
    const dep='settings.py',src='LABELS = {\n    "pt": "pt_PT",  # old\n}\n';
    const body='from settings import LABELS\n\ndef preferred(key):\n    return LABELS[key]\n';
    const draft={path:'client.py',content:body+'\ndef supported(key):\n    return preferred(key)\n'};
    save(dep,src);
    save('other.py','def unrelated(): return 1\n');
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,'other.py','--state-root',path.join(cwd,'.tmf'));
    await call('read',{path:dep});
    if(existing)assert.match(await call('write',{path:draft.path,content:body}),/Successfully wrote/);
    save(dep,src.replace('pt_PT','pt_BR'));
    const msg=await call('write',draft);
    assert.match(msg,/need_read.*settings\.py/);
    if(existing)assert.equal(disk(draft.path),body);
    else assert.equal(fs.existsSync(path.join(cwd,draft.path)),false);
    await call('read',{path:dep});
    assert.equal(await call('tmf_keep',{notice:notice(msg)}),true);
    assert.match(await call('write',draft),/Successfully wrote/);
    assert.equal(disk(draft.path),draft.content);
  });
}
test('imported dictionary: mixed anchors must cover both the function and the dictionary',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='settings.py',file='client.py';
  const src='# header\nLABELS = {\n    "pt": "pt_PT",  # old\n}\n\ndef rate():\n    return 1 # old\n\n# tail\n';
  const body='from settings import LABELS, rate\n\ndef preferred(key):\n    return LABELS[key], rate()\n';
  const draft={path:file,content:body.replace('rate()','rate()+1')};
  save(dep,src);
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep});
  assert.match(await call('write',{path:file,content:body}),/Successfully wrote/);
  save(dep,src.replaceAll('# old','# new'));
  const msg=await call('write',draft);
  assert.match(msg,/LABELS lines 2-4/);
  assert.match(msg,/rate lines 6-7/);
  assert.equal(disk(file),body);
  const n=notice(msg);
  await call('read',{path:dep,offset:2,limit:3});
  assert.equal(await call('tmf_keep',{notice:n}),false);
  await call('read',{path:dep,offset:6,limit:2});
  assert.equal(await call('tmf_keep',{notice:n}),true);
  assert.match(await call('write',draft),/Successfully wrote/);
  assert.equal(disk(file),draft.content);
});

test('imported dictionary: interrupt first keep, reread a data-only file after restart',async t=>{
  const {cwd,call,save,disk,run}=fixture(t);
  const dep='settings.py',src='LABELS = {"pt": "pt_PT"}\n# header\n';
  const draft={path:'client.py',content:'from settings import LABELS\nanswer = LABELS["pt"]\n'};
  save(dep,src);
  save('other.py','def unrelated(): return 1\n');
  run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,'other.py','--state-root',path.join(cwd,'.tmf'));
  await call('read',{path:dep});
  save(dep,src.replace('pt_PT','pt_BR'));
  const n=notice(await call('write',draft));
  await call('read',{path:dep});
  assert.equal(await call('tmf_keep',{notice:n}),true);
  tmf.resetState();
  assert.equal(await call('tmf_keep',{notice:n}),false);
  const msg=await call('write',draft);
  assert.match(msg,/need_read.*settings\.py/);
  assert.equal(fs.existsSync(path.join(cwd,draft.path)),false);
  const next=notice(msg);
  await call('read',{path:dep,limit:1});
  assert.equal(await call('tmf_keep',{notice:next}),false);
  await call('read',{path:dep});
  assert.equal(await call('tmf_keep',{notice:next}),true);
  assert.match(await call('write',draft),/Successfully wrote/);
  assert.equal(disk(draft.path),draft.content);
});
for (const limit of [undefined,22000]) {
  test('automatic line cap: combine only delivered short-line pages, limit='+limit,async t=>{
    const {call,save,disk}=fixture(t);
    const file='tiny.ts',src='export const cost=12;\n'+'//\n'.repeat(8200);
    const draft={path:file,content:'export const cost=20;\n'};
    save(file,src);
    let offset=1,remaining=limit;
    const pieces=[];
    for (let i=0;i<10;i++) {
      const page=await call('read',{path:file,offset,...(remaining?{limit:remaining}:{})});
      const cont=page.match(/\n\n\[Read output capped .*Use offset=(\d+)(?:, limit=(\d+))? to continue\.\]$/);
      pieces.push(cont?page.slice(0,cont.index):page);
      if (!cont) break;
      assert.ok(Number(cont[1])>offset);
      offset=Number(cont[1]);
      remaining=Number(cont[2])||undefined;
    }
    assert.ok(pieces.length>1);
    assert.equal(pieces.join('\n'),src);
    save(file,src.replace('cost=12','cost=13'));
    assert.match(await call('write',draft),/need_read.*tiny\.ts/);
    assert.equal(disk(file),src.replace('cost=12','cost=13'));
  });
}
