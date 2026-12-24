// A linked workspace is a spelling of the workspace root, not permission to
// follow individual symlinks below it. Use the real host's receipt spellings.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createJiti} from 'jiti';

const host=process.env.TMF_OPENCLAW_ROOT;
assert.ok(host && path.isAbsolute(host));
assert.equal(JSON.parse(fs.readFileSync(path.join(host,'package.json'),'utf8')).version,'2026.12.17');
const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-workspace-')));
after(()=>fs.rmSync(base,{recursive:true,force:true}));
Object.assign(process.env,{HOME:base,OPENCLAW_STATE_DIR:path.join(base,'state'),
  OPENCLAW_CONFIG_PATH:path.join(base,'no-config.json')});
delete process.env.TMF_MODEL_COMMAND;
const chunk=name=>import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
const {t:createTools}=await chunk('core-coding-tools-EKo-PFuA');
const {o:initHooks}=await chunk('hook-runner-global-DcL0_mi5');
const {t:dispatchAfter}=await chunk('hook-helpers-S0nQEMXK');
const {s:wrapBefore}=await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
const {t:emptyRegistry}=await chunk('registry-empty-zFwjoaX9');
const tmf=createJiti(import.meta.url,{fsCache:false})('../../index.ts');

function fixture(t,physicalConfig=false) {
  tmf.resetState();
  t.after(()=>tmf.resetState());
  const root=fs.mkdtempSync(path.join(base,'case-'));
  const disk=path.join(root,'disk'),link=path.join(root,'link');
  fs.mkdirSync(disk);
  fs.symlinkSync(disk,link,'junction');
  const cwd=path.join(link,'repo'), real=path.join(disk,'repo');
  fs.mkdirSync(real);
  execFileSync('git',['init','-q',real]);
  const hooks=emptyRegistry(),handlers={},confirmed=[];
  let keep,seq=0;
  tmf.default.register({
    pluginConfig:{mode:'block',repos:[{repoRoot:physicalConfig?real:cwd}]},
    runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},config:{},
    registerTool:fn=>keep=fn,logger:{debug:line=>confirmed.push(line)},
    on:(hookName,handler)=>{
      handlers[hookName]=handler;
      hooks.typedHooks.push({hookName,handler,priority:100,pluginId:'tmf-reflex'});
    },
  });
  initHooks(hooks);
  const tools=createTools({codingRoot:cwd,containmentRoot:cwd,strictWorkspaceRoot:true,
    includeBaseCodingTools:true,shellTools:'enabled',applyPatchEnabled:true,applyPatchWorkspaceOnly:true,
    workspaceOnly:true,config:{},execDefaults:{},processDefaults:{}});
  const ctx={agentId:'fixture',workspaceDir:cwd,config:{},sessionKey:cwd+'-reader',sessionId:'abc',runId:'run'};
  async function call(toolName,params){
    const toolCallId='work-'+ ++seq,startedAt=Date.now();
    const spec=toolName==='tmf_keep'?keep(ctx):tools.find(x=>x.name===toolName);
    const tool=wrapBefore(spec,ctx,{emitDiagnostics:false});
    const result=await tool.execute(toolCallId,params);
    await dispatchAfter({...ctx,toolName,toolCallId,startedAt,startArgs:params,result});
    return toolName==='tmf_keep'?result.details.accepted:result.content[0].text;
  }
  const save=(file,body)=>fs.writeFileSync(path.join(real,file),body);
  const read=file=>fs.readFileSync(path.join(real,file),'utf8');
  return {cwd,real,link,root,ctx,call,save,read,confirmed,handlers};
}

const source='export const price = 12;\n',initial='export const total = 0;\n';
const draft="import {price} from './price.js';\nexport const total = price; // 原稿\n";
for (const name of ['relative','alias','physical']) for (const tool of ['write','edit','apply_patch']) {
  test('linked workspace: '+tool+' with '+name+' paths',async t=>{
    const {cwd,real,save,read,call,confirmed}=fixture(t,name==='alias');
    const file=f=>name==='relative'?f:path.join(name==='alias'?cwd:real,f);
    save('price.ts',source);save('cart.ts',initial);
    await call('read',{path:file('price.ts')});
    await call('read',{path:file('cart.ts')});
    save('price.ts',source+'// changed\n');
    const target=file('cart.ts');
    const params=tool==='write'?{path:target,content:draft}:tool==='edit'?
      {path:target,edits:[{oldText:initial,newText:draft}]}:
      {input:'*** Begin Patch\n*** Update File: '+target+'\n@@\n-'+initial+draft.trimEnd().split('\n').map(s=>'+'+s+'\n').join('')+'*** End Patch'};
    const reason=await call(tool,params);
    assert.equal(read('cart.ts'),initial);
    assert.match(reason,/need_read.*price.ts/);
    const notice=reason.match(/"notice":"([^"]+)"/)[1];
    await call('read',{path:'price.ts'});
    assert.equal(await call('tmf_keep',{notice}),true);
    assert.equal(read('cart.ts'),initial);
    await call(tool,params);
    assert.equal(read('cart.ts'),draft);
    assert.equal(tmf.debugState().pending,0);
    assert.equal(confirmed.filter(s=>s.includes('cleared 1 pending')).length,1);
    // Cross spellings: the writer sees its own verified version, but a
    // subsequent external change to that very file must stop the next write.
    await call('write',{path:path.join(real,'cart.ts'),content:draft+'// mine\n'});
    assert.equal(read('cart.ts'),draft+'// mine\n');
    save('cart.ts',draft+'// peer\n');
    assert.match(await call('write',{path:'cart.ts',content:draft}),/need_read.*cart.ts/);
    assert.equal(read('cart.ts'),draft+'// peer\n');
  });
}
test('linked workspace: moving the root cannot confirm a write in the previous checkout',async t=>{
  const {save,call,handlers,ctx,link,root}=fixture(t,true);
  save('price.ts',source);
  await call('read',{path:'price.ts'});
  const body=source+'// me\n';
  const event={...ctx,toolName:'write',params:{path:'price.ts',content:body},toolCallId:'late'};
  assert.equal(await handlers.before_tool_call(event,ctx),undefined);
  save('price.ts',body);
  const next=path.join(root,'next');
  fs.mkdirSync(path.join(next,'repo'),{recursive:true});
  fs.renameSync(link,link+'-old');
  fs.symlinkSync(next,link,'junction');
  const result={content:[{type:'text',text:'Successfully wrote '+Buffer.byteLength(body)+' bytes to price.ts'}],details:{changed:true,created:false}};
  await handlers.after_tool_call({...event,result},ctx);
  const retry={...event,toolCallId:'second'};
  assert.match((await handlers.before_tool_call(retry,ctx))?.blockReason??'',/workspace_changed/);
  fs.renameSync(link,link+'-new');
  fs.renameSync(link+'-old',link);
  await handlers.after_tool_call({...event,result},ctx);
  assert.match((await handlers.before_tool_call({...event,toolCallId:'third'},ctx))?.blockReason??'',/need_read/);
});
test('linked workspace: do not accept a receipt for a sibling path with the same basename',async t=>{
  const {save,call,handlers,ctx,root}=fixture(t);
  save('price.ts',source);await call('read',{path:'price.ts'});
  const body=source+'// me\n';
  const event={...ctx,toolName:'write',params:{path:'price.ts',content:body},toolCallId:'wrong'};
  assert.equal(await handlers.before_tool_call(event,ctx),undefined);
  save('price.ts',body);
  const result={content:[{type:'text',text:'Successfully wrote '+Buffer.byteLength(body)+' bytes to '+path.join(root,'price.ts')}],details:{changed:true,created:false}};
  await handlers.after_tool_call({...event,result},ctx);
  assert.match((await handlers.before_tool_call({...event,toolCallId:'later'},ctx))?.blockReason??'',/need_read/);
});
test('linked workspace: verify both names in a mixed-path patch before advancing either target',async t=>{
  const {save,read,call,real,cwd}=fixture(t);
  for (const file of ['one.ts','two.ts']) {
    save(file,initial);
    await call('read',{path:file});
  }
  const hunk=file=>'*** Update File: '+file+'\n@@\n-'+initial+'+export const total = 1;\n';
  const input='*** Begin Patch\n'+hunk(path.join(cwd,'one.ts'))+hunk(path.join(real,'two.ts'))+'*** End Patch';
  const changed='export const total = 1;\n';
  save('two.ts',initial+'// changed\n');
  assert.match(await call('apply_patch',{input}),/need_read.*two.ts/);
  assert.equal(read('one.ts'),initial);
  assert.equal(read('two.ts'),initial+'// changed\n');
  await call('read',{path:'two.ts'});
  const receipt=await call('apply_patch',{input});
  assert.match(receipt,/M one.ts\nM two.ts/);
  assert.equal(read('one.ts'),changed);
  assert.equal(read('two.ts'),changed+'// changed\n');
  for (const file of ['one.ts','two.ts']) {
    await call('write',{path:file,content:source});
    assert.equal(read(file),source);
  }
});
test('linked workspace: a child link is not a spelling of its destination',async t=>{
  const {save,real,cwd,call,read}=fixture(t);
  save('price.ts',source);
  await call('read',{path:'price.ts'});
  fs.renameSync(path.join(real,'price.ts'),path.join(real,'other.ts'));
  fs.symlinkSync(path.join(real,'other.ts'),path.join(real,'price.ts'),'file');
  assert.match(await call('write',{path:path.join(cwd,'price.ts'),content:initial}),/engine_error/);
  assert.equal(read('other.ts'),source);
});
