// Contract test, not a Gateway, model or installed-plugin activation test.
// Use the published host's own coding tools, before wrapper and after dispatcher.
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {createJiti} from 'jiti';

const host = process.env.TMF_OPENCLAW_ROOT;
assert.ok(host && path.isAbsolute(host), 'set TMF_OPENCLAW_ROOT to the absolute openclaw package directory');
assert.equal(JSON.parse(fs.readFileSync(path.join(host,'package.json'),'utf8')).version,'2026.12.17');
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-host-')));
after(() => fs.rmSync(sandbox,{recursive:true,force:true}));
Object.assign(process.env, {
  HOME: sandbox, OPENCLAW_STATE_DIR: path.join(sandbox,'state'),
  OPENCLAW_CONFIG_PATH: path.join(sandbox,'not-configured.json'),
});
delete process.env.TMF_JAVA_CLASSPATH;
delete process.env.TMF_MODEL_COMMAND;

// These are private chunks of exactly this npm release. A host upgrade requires
// rechecking its output contracts, not silently falling back to mock results.
const chunk = name => import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
const {t:createTools} = await chunk('core-coding-tools-EKo-PFuA');
const {o:initHooks} = await chunk('hook-runner-global-DcL0_mi5');
const {t:dispatchAfter} = await chunk('hook-helpers-S0nQEMXK');
const {s:wrapBefore} = await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
const {t:emptyRegistry} = await chunk('registry-empty-zFwjoaX9');
const tmf = createJiti(import.meta.url,{fsCache:false})('../../index.ts');

const oldSource = 'export const price = 12; // dollars\nexport const tax = 2;\n';
const newSource = oldSource.replace('12; // dollars','1200; // cents');
const initial = 'export const total = 0;\n';
const stale = "import {price} from './price.js';\nexport const total = price;\n";
const fixed = stale.replace('price;\n','price / 100; // 分 → 元 🪙\n');

function fixture(t, {absolute=false, workspaceOnly=true}={}) {
  const cwd = fs.mkdtempSync(path.join(sandbox,'repo-'));
  const file = name => path.join(cwd,name);
  const arg = name => absolute ? file(name) : name;
  const save = (name,body) => fs.writeFileSync(file(name),body);
  const disk = name => fs.readFileSync(file(name),'utf8');
  execFileSync('git',['init','-q',cwd]);
  save('price.ts',oldSource);
  save('cart.ts',initial);
  const registry = emptyRegistry();
  const events = [];
  tmf.resetState();
  t.after(() => tmf.resetState());
  tmf.default.register({
    pluginConfig:{enabled:true,mode:'block',repos:[{repoRoot:cwd}],python:process.env.PYTHON},
    config:{}, runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},
    on:(hookName,handler)=>registry.typedHooks.push({
      hookName, pluginId:'tmf-reflex', priority:100,
      handler:async (e,c) => {
        const response = await handler(e,c);
        events.push({hookName,call:c.toolCallId,session:c.sessionKey,run:c.runId,result:e.result,response});
        return response;
      },
    }),
  });
  initHooks(registry);
  const tools = createTools({
    codingRoot:cwd, containmentRoot:cwd, strictWorkspaceRoot:true, includeBaseCodingTools:true,
    shellTools:'enabled', applyPatchEnabled:true, applyPatchWorkspaceOnly:true,
    execDefaults:{}, processDefaults:{}, workspaceOnly, config:{},
  });
  let sequence=0;
  async function call(session,toolName,params) {
    const toolCallId='call-'+(++sequence);
    const ctx={agentId:'fixture',workspaceDir:cwd,config:{},sessionKey:cwd+session,
      sessionId:session+'-id',runId:'run-'+sequence};
    const tool=wrapBefore(tools.find(x=>x.name===toolName),ctx,{emitDiagnostics:false});
    const startedAt=Date.now();
    const result=await tool.execute(toolCallId,params);
    await dispatchAfter({...ctx,toolName,toolCallId,startedAt,startArgs:params,result});
    const pair=events.splice(0);
    assert.deepEqual(pair.map(x=>[x.hookName,x.call,x.session,x.run]),
      ['before_tool_call','after_tool_call'].map(name=>[name,toolCallId,ctx.sessionKey,ctx.runId]));
    assert.deepEqual(pair[1].result,result);
    return {reason:pair[0].response?.blockReason,result};
  }
  const read=(params={},who='a')=>call(who,'read',{path:arg('price.ts'),...params});
  const peer=(body=newSource,name='price.ts')=>call('b','write',{path:arg(name),content:body});
  const patch=input=>call('a','apply_patch',{input:'*** Begin Patch\n'+input+'*** End Patch'});
  function update(name,body) {
    return '*** Update File: '+arg(name)+'\n@@\n-'+initial+body.trimEnd().split('\n').map(s=>'+'+s+'\n').join('');
  }
  function submit(tool,content,name='cart.ts') {
    if(tool==='apply_patch') return patch(update(name,content));
    return call('a',tool,tool==='edit' ? {path:arg(name),edits:[{oldText:initial,newText:content}]}
      : {path:arg(name),content});
  }
  return {read,peer,submit,patch,update,disk,save,file,call};
}

for (const tool of ['write','edit','apply_patch']) {
  for (const options of [{},{absolute:true},{workspaceOnly:false}]) {
    test(tool+' '+JSON.stringify(options)+': real read, peer, pre-disk refusal, reread, revised receipt',async t=>{
      const {read,peer,submit,disk}=fixture(t,options);
      const first=await read();
      assert.equal(first.result.details.kind,'text');
      assert.equal(first.result.details.content,oldSource);
      assert.equal((await peer()).reason,undefined);
      assert.equal(disk('price.ts'),newSource);
      const denied=await submit(tool,stale);
      assert.match(denied.reason??'',/need_read.*price\.ts/);
      assert.equal(disk('cart.ts'),initial);
      await read({},'b');
      assert.match((await submit(tool,stale)).reason??'',/need_read/);
      assert.equal((await read()).result.content[0].text,newSource);
      assert.match((await submit(tool,stale)).reason??'',/stale_retry/);
      assert.equal(disk('cart.ts'),initial);
      const revised=await submit(tool,fixed);
      assert.equal(revised.reason,undefined);
      assert.equal(disk('cart.ts'),fixed);
      assert.deepEqual(tmf.debugState(),{pending:0,reads:0,mutations:0});
    });
  }
}

test('explicit pages, native footer, CRLF, a second upstream change and recovery',async t=>{
  const {read,peer,submit,save,disk}=fixture(t);
  save('price.ts',oldSource.replaceAll('\n','\r\n'));
  assert.equal((await read({limit:1})).result.details.kind,'truncated');
  await read({offset:2,limit:1});
  await peer();
  assert.match((await submit('write',stale)).reason??'',/need_read/);
  await read({limit:1});
  assert.match((await submit('write',fixed)).reason??'',/need_read/);
  await peer(newSource.replace('1200','1300'));
  await read({offset:2,limit:1});
  assert.match((await submit('write',fixed)).reason??'',/need_read/);
  assert.equal(disk('cart.ts'),initial);
  await read({limit:1});
  assert.equal((await submit('write',fixed)).reason,undefined);
  assert.equal(disk('cart.ts'),fixed);
  assert.equal(tmf.debugState().pending,0);
});

test('one patch confirms both pending files, a creation and a deletion',async t=>{
  const {read,peer,submit,patch,update,save,disk,file}=fixture(t);
  save('also.ts',initial); save('remove.ts','old\n');
  await read(); await peer();
  for(const name of ['cart.ts','also.ts']) {
    assert.match((await submit('write',stale,name)).reason??'',/need_read/);
    assert.equal(disk(name),initial);
  }
  await read();
  const response=await patch(update('cart.ts',fixed)+update('also.ts',fixed)+
    '*** Delete File: remove.ts\n*** Add File: new.ts\n+export {};\n');
  assert.equal(response.reason,undefined);
  assert.deepEqual(response.result.details.summary,{added:['new.ts'],modified:['cart.ts','also.ts'],deleted:['remove.ts']});
  assert.equal(disk('cart.ts'),fixed);
  assert.equal(disk('also.ts'),fixed);
  assert.equal(disk('new.ts'),'export {};\n');
  assert.equal(fs.existsSync(file('remove.ts')),false);
  assert.deepEqual(tmf.debugState(),{pending:0,reads:0,mutations:0});
});

for(const scenario of ['unchanged','unrelated','incomplete read','different reader']) {
  test('no false stop: '+scenario,async t=>{
    const {read,peer,submit,disk}=fixture(t);
    await read(scenario==='incomplete read'?{limit:1}:{},scenario==='different reader'?'b':'a');
    if(scenario!=='unchanged') await peer(newSource,scenario==='unrelated'?'other.ts':'price.ts');
    assert.equal((await submit('write',stale)).reason,undefined);
    assert.equal(disk('cart.ts'),stale);
    assert.equal(tmf.debugState().pending,0);
  });
}

for (const tool of ['write','edit','apply_patch']) {
  test('target-first: '+tool+' checks the file itself; reread then retry and refresh only the author',async t=>{
    const {read,peer,call,patch,disk}=fixture(t);
    for(const s of ['a','b','c']) await read({},s);
    await peer();
    const next=newSource.replace('tax = 2','tax = 3');
    const submit=()=>tool==='write'?call('a',tool,{path:'price.ts',content:next}):
      tool==='edit'?call('a',tool,{path:'price.ts',edits:[{oldText:'tax = 2',newText:'tax = 3'}]}):
      patch('*** Update File: price.ts\n@@\n-export const tax = 2;\n+export const tax = 3;\n');
    assert.match((await submit()).reason??'',/need_read.*price.ts/);
    assert.equal(disk('price.ts'),newSource);
    await read({limit:1});
    assert.match((await submit()).reason??'',/need_read/);
    await read({offset:2,limit:1});
    assert.equal((await submit()).reason,undefined);
    assert.equal(disk('price.ts'),next);
    const use=who=>call(who,'write',{path:who+'.ts',content:fixed});
    assert.equal((await use('a')).reason,undefined);
    assert.match((await use('c')).reason??'',/need_read.*price.ts/);
    assert.match((await use('b')).reason??'',/need_read.*price.ts/);
  });
}

test('target-first: stale second file prevents the entire patch; confirmed batch refreshes both',async t=>{
  const {read,peer,call,patch,update,disk}=fixture(t);
  await read({path:'cart.ts'});await read();await peer();
  const op=update('cart.ts','export const total = 1;\n')+
    '*** Update File: price.ts\n@@\n-export const tax = 2;\n+export const tax = 3;\n';
  assert.match((await patch(op)).reason??'',/need_read.*price.ts/);
  assert.equal(disk('cart.ts'),initial);
  assert.equal(disk('price.ts'),newSource);
  await read();
  assert.equal((await patch(op)).reason,undefined);
  assert.equal(disk('price.ts'),newSource.replace('tax = 2','tax = 3'));
  assert.equal(disk('cart.ts'),'export const total = 1;\n');
  assert.equal((await call('a','write',{path:'use.ts',content:"import './price'; import './cart';"})).reason,undefined);
});

for (const move of [false,true]) {
  test('target-first: '+(move?'move':'delete')+' protects the source and clears only the confirmed author basis',async t=>{
    const {read,peer,patch,call,file,disk}=fixture(t);
    await read();await read({},'other');await peer();
    const op=move?'*** Update File: price.ts\n*** Move to: moved.ts\n@@\n-export const tax = 2;\n+export const tax = 3;\n':
      '*** Delete File: price.ts\n';
    assert.match((await patch(op)).reason??'',/need_read.*price.ts/);
    assert.equal(disk('price.ts'),newSource);
    await read();
    assert.equal((await patch(op)).reason,undefined);
    assert.equal(fs.existsSync(file('price.ts')),false);
    if(move)assert.equal(disk('moved.ts'),newSource.replace('tax = 2','tax = 3'));
    const recreate=who=>call(who,'write',{path:'price.ts',content:initial});
    assert.match((await recreate('other')).reason??'',/missing.*price.ts/);
    assert.equal((await recreate('a')).reason,undefined);
    assert.equal(disk('price.ts'),initial);
  });
}

test('target-first: CRLF and UTF-8 work with absolute paths and repeated local edits',async t=>{
  const {read,call,save,disk,file}=fixture(t,{absolute:true});
  save('price.ts','// 单价 🪙\r\nexport const price = 1;\r\n');
  assert.equal((await read()).reason,undefined);
  for(const n of [1,2]) {
    const res=await call('a','edit',{path:file('price.ts'),edits:[{oldText:'price = '+n,newText:'price = '+(n+1)}]});
    assert.equal(res.reason,undefined);
    assert.match(disk('price.ts'),new RegExp('price = '+(n+1)));
  }
  assert.equal((await call('a','write',{path:file('cart.ts'),content:fixed})).reason,undefined);
});
