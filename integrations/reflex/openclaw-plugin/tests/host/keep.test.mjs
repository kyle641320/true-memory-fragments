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
