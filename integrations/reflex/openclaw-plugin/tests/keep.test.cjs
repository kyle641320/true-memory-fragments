const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'), os=require('node:os'), fs=require('node:fs');
const tmf=require('jiti').createJiti(__filename,{fsCache:false})('../index.ts');
const text=body=>({content:[{type:'text',text:body}]});
const src='export const price = 12;\n', changed=src+'// cents\n';
const draft="import {price} from './price.js';\nexport const total = price;\n";
const id=reason=>assert.match(reason,/tmf_keep/) || reason.match(/"notice":"([^"]+)"/)[1];
let seq=0;
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-keep-')));
  t.after(()=>{tmf.resetState();fs.rmSync(root,{recursive:true,force:true});});
  const hooks={};
  let factory;
  tmf.default.register({pluginConfig:{repos:[{repoRoot:root}]},config:{},
    runtime:{agent:{resolveAgentWorkspaceDir:()=>root}},
    on:(name,fn)=>hooks[name]=fn,
    registerTool:(fn,opts)=>{assert.equal(opts.name,'tmf_keep');factory=fn;}
  });
  const save=(body,name='price.ts')=>fs.writeFileSync(path.join(root,name),body);
  const disk=()=>fs.readFileSync(path.join(root,'cart.ts'),'utf8');
  async function call(toolName,params,sessionKey='a'){
    const ctx={sessionKey,runId:'run',toolCallId:'c'+ ++seq};
    const event={toolName,params,...ctx};
    const r=await hooks.before_tool_call(event,ctx);
    return {reason:r?.blockReason,finish:result=>hooks.after_tool_call({...event,result},ctx)};
  }
  async function read(who='a',name='price.ts',body=fs.readFileSync(path.join(root,name),'utf8')){
    const r=await call('read',{path:name},who);
    assert.equal(r.reason,undefined);
    await r.finish(text(body));
  }
  const write=(content=draft,name='cart.ts')=>call('write',{path:name,content});
  async function keep(notice,sessionKey='a'){
    const tool=factory({sessionKey});
    assert.deepEqual(Object.keys(tool.parameters.properties),['notice']);
    const r=await tool.execute('keep'+ ++seq,{notice});
    return r.details.accepted;
  }
  async function collide(){
    await read();save(changed);
    const r=await write();
    assert.match(r.reason,/need_read/);
    return id(r.reason);
  }
  save(src);save('// old\n','cart.ts');
  return {root,call,save,read,write,disk,keep,collide,hooks};
}
const receipt=()=>text('Successfully wrote '+Buffer.byteLength(draft)+' bytes to cart.ts');
test('keep: explicit signal after verified read; not a write or shared permission',async t=>{
  const f=fixture(t);
  await f.read('a','cart.ts');await f.read('b','cart.ts');
  const notice=await f.collide();
  assert.equal(await f.keep(notice),false);
  await f.read('b');await f.read('a','price.ts',src);
  assert.equal(await f.keep(notice),false);
  await f.read();
  const silent=await f.write();
  assert.match(silent.reason,/stale_retry/);
  assert.equal(id(silent.reason),notice);
  assert.equal(await f.keep(notice,'b'),false);
  assert.equal(await f.keep('not-the-notice'),false);
  assert.equal(await f.keep(notice),true);
  assert.equal(f.disk(),'// old\n');
  assert.equal(tmf.debugState().pending,1);
  const attempt=await f.write();
  assert.equal(attempt.reason,undefined);
  assert.equal(await f.keep(notice),false);
  f.save(draft,'cart.ts');await attempt.finish(receipt());
  assert.equal(tmf.debugState().pending,0);
  assert.equal(await f.keep(notice),false);
  assert.equal((await f.write(draft+'// next\n')).reason,undefined);
  assert.match((await f.call('write',{path:'cart.ts',content:draft},'b')).reason,/need_read/);
});
for(const stage of ['before keep','before retry','during write']){
  test('keep: new source '+stage+' invalidates decision',async t=>{
    const f=fixture(t),notice=await f.collide();
    await f.read();
    if(stage!=='before keep')assert.equal(await f.keep(notice),true);
    let attempt;
    if(stage==='during write'){
      attempt=await f.write();
      assert.equal(attempt.reason,undefined);
      f.save(draft,'cart.ts');
    }
    f.save(changed+'// new change\n');
    if(stage==='before keep')assert.equal(await f.keep(notice),false);
    if(attempt)await attempt.finish(receipt());
    assert.equal(tmf.debugState().pending,1);
    assert.match((await f.write()).reason,/need_read|source_changed/);
    await f.read();
    assert.equal(await f.keep(notice),false);
    const next=id((await f.write()).reason);
    assert.notEqual(next,notice);
    assert.equal(await f.keep(next),true);
    assert.equal((await f.write()).reason,undefined);
  });
}
test('keep: one attempt only; a missing postimage does not refresh evidence',async t=>{
  const f=fixture(t),n=await f.collide();await f.read();
  assert.equal(await f.keep(n),true);
  const a=await f.write();assert.equal(a.reason,undefined);
  await a.finish(receipt());
  assert.equal(tmf.debugState().pending,1);
  assert.equal(await f.keep(n),false);
  const retry=await f.write();assert.match(retry.reason,/stale_retry/);
  assert.notEqual(id(retry.reason),n);
});
test('keep: the decision is specific to the target and its previous contents',async t=>{
  const f=fixture(t),n=await f.collide();
  const other=id((await f.write(draft,'other.ts')).reason);
  await f.read();
  assert.equal(await f.keep(n),true);
  assert.equal(id((await f.write(draft,'other.ts')).reason),other);
  f.save('// peer change\n','cart.ts');
  assert.match((await f.write()).reason,/stale_retry|need_read/);
  assert.equal(await f.keep(n),false);
});
test('keep: a new change offers a fresh choice immediately, without a sacrificial retry',async t=>{
  const f=fixture(t),first=await f.collide();await f.read();
  assert.equal(await f.keep(first),true);
  f.save(changed+'// newer\n');
  const second=id((await f.write()).reason);
  assert.notEqual(first,second);
  await f.read();
  assert.equal(await f.keep(first),false);
  assert.equal(await f.keep(second),true);
  assert.equal((await f.write()).reason,undefined);
});

test('keep: host discovery contract, no tool in approval mode or without a session',()=>{
  const manifest=require('../openclaw.plugin.json');
  assert.ok(manifest.contracts.tools.includes('tmf_keep'));
  assert.equal(manifest.toolMetadata.tmf_keep.loading,'always');
  const tools=[];
  const register=config=>tmf.default.register({pluginConfig:{repos:[{repoRoot:os.tmpdir()}],...config},
    on:()=>{},registerTool:f=>tools.push(f)});
  register({mode:'approval'});register({enabled:false});
  assert.equal(tools.length,0);
  register({mode:'block'});
  assert.equal(tools.length,1);
  assert.equal(tools[0]({}),null);
  assert.equal(tools[0]({sessionKey:'a'}).name,'tmf_keep');
});

test('keep: ending a session retires its choices',async t=>{
  const f=fixture(t),n=await f.collide();await f.read();
  await f.hooks.session_end({sessionKey:'a'},{sessionKey:'a'});
  assert.equal(await f.keep(n),false);
});

for(const phase of ['read','keep','failed','missing receipt','wrong bytes','changed again','committed']){
  test('basis survives memory reset after '+phase,async t=>{
    const f=fixture(t),n=await f.collide();
    await f.read();
    if(phase!=='read')assert.equal(await f.keep(n),true);
    if(!['read','keep'].includes(phase)){
      const a=await f.write();
      assert.equal(a.reason,undefined);
      if(phase!=='failed')f.save(phase==='wrong bytes'?'different':draft,'cart.ts');
      if(phase==='changed again')f.save(changed+'// v3\n');
      if(phase!=='missing receipt')await a.finish(phase==='failed'?{isError:true}:receipt());
    }
    tmf.resetState();
    assert.equal(await f.keep(n),false);
    const r=await f.write();
    if(phase==='committed')return assert.equal(r.reason,undefined);
    assert.match(r.reason,/need_read/);
    const next=id(r.reason);
    assert.notEqual(n,next);
    assert.equal(await f.keep(next),false);
    await f.read();
    assert.equal(await f.keep(next),true);
    const retry=await f.write();
    assert.equal(retry.reason,undefined);
    f.save(draft,'cart.ts');await retry.finish(receipt());
    tmf.resetState();
    assert.equal((await f.write()).reason,undefined);
  });
}

test('finishing one target cannot acknowledge another or taint new work',async t=>{
  const f=fixture(t),n=await f.collide();
  assert.match((await f.write(draft,'other.ts')).reason,/need_read/);
  await f.read();
  assert.equal(await f.keep(n),true);
  const a=await f.write();
  assert.equal(a.reason,undefined);
  f.save(draft,'cart.ts');await a.finish(receipt());
  tmf.resetState();
  assert.equal((await f.write()).reason,undefined);
  assert.equal((await f.write(draft,'new.ts')).reason,undefined);
  assert.equal((await f.call('write',{path:'other.ts',content:draft},'b')).reason,undefined);
  assert.match((await f.write(draft,'other.ts')).reason,/need_read/);
});

test('reverting the dependency to its original version removes the difference',async t=>{
  const f=fixture(t);await f.collide();await f.read();tmf.resetState();
  f.save(src);
  assert.equal((await f.write()).reason,undefined);
});

test('a late receipt cannot erase a later collision after restart',async t=>{
  const f=fixture(t),n=await f.collide();
  await f.read();assert.equal(await f.keep(n),true);
  const late=await f.write();
  assert.equal(late.reason,undefined);
  tmf.resetState();
  f.save(changed+'// v3\n');
  assert.match((await f.write()).reason,/need_read/);
  await f.read();
  f.save(draft,'cart.ts');
  await late.finish(receipt());
  tmf.resetState();
  assert.match((await f.write()).reason,/need_read/);
});

test('incomplete two-target patch keeps both bases after restart',async t=>{
  const f=fixture(t),n=await f.collide();
  f.save('// old\n','other.ts');
  const second=id((await f.write(draft,'other.ts')).reason);
  await f.read();assert.equal(await f.keep(n),true);assert.equal(await f.keep(second),true);
  const hunk=name=>'*** Update File: '+name+'\n@@\n-// old\n'+draft.trimEnd().split('\n').map(x=>'+'+x+'\n').join('');
  const input='*** Begin Patch\n'+hunk('cart.ts')+hunk('other.ts')+'*** End Patch';
  const a=await f.call('apply_patch',{input});
  assert.equal(a.reason,undefined);
  f.save(draft,'cart.ts');
  await a.finish(text('Successfully updated cart.ts, other.ts'));
  tmf.resetState();
  for(const name of ['cart.ts','other.ts'])assert.match((await f.write(draft,name)).reason,/need_read/);
});

for(const phase of ['committed','failed','upstream changed','missing receipt','later collision']){
  test('restored source: '+phase+' only retires a verified target',async t=>{
    const f=fixture(t);await f.collide();await f.read();tmf.resetState();
    f.save(src);
    const attempt=await f.write();assert.equal(attempt.reason,undefined);
    if(phase==='later collision'){
      f.save(changed+'// another\n');
      assert.match((await f.write()).reason,/need_read/);
      f.save(src);
    }
    if(phase==='upstream changed')f.save(changed);
    if(phase!=='failed')f.save(draft,'cart.ts');
    if(phase!=='missing receipt')await attempt.finish(phase==='failed'?{isError:true}:receipt());
    tmf.resetState();
    f.save(changed);await f.read();
    const next=await f.write(draft+'// new task\n');
    if(phase==='committed')assert.equal(next.reason,undefined);
    else assert.match(next.reason,/need_read/);
  });
}

for(const phase of ['error','no receipt','false success','reappeared','committed']){
  test('absent import: only a matching write acknowledges absence, '+phase,async t=>{
    const f=fixture(t),file=path.join(f.root,'price.ts');
    await f.read();fs.unlinkSync(file);
    const n=id((await f.write()).reason);
    assert.equal(await f.keep(n),true);
    const attempt=await f.write();
    assert.equal(attempt.reason,undefined);
    if (phase==='committed'||phase==='reappeared') f.save(draft,'cart.ts');
    if (phase==='reappeared') f.save(changed);
    if (phase!=='no receipt') await attempt.finish(phase==='error'?{isError:true}:receipt());
    tmf.resetState();
    if (phase==='reappeared') fs.unlinkSync(file);
    const next=await f.write(draft+'// later\n');
    if (phase==='committed') assert.equal(next.reason,undefined);
    else assert.match(next.reason,/missing.*price\.ts/);
  });
}
