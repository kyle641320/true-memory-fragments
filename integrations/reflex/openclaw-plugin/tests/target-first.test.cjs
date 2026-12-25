const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const {createJiti} = require('jiti');
const tmf = createJiti(__filename,{fsCache:false})('../index.ts');

const old = 'export const fee=1;\nexport const unit=2;\n';
const peer = old.replace('unit=2','unit=200');
const mine = peer.replace('fee=1','fee=3');
const src = 'price.ts';
const text = s => ({content:[{type:'text',text:s}]});
const wrote = (s,name=src) => text('Successfully wrote '+Buffer.byteLength(s)+' bytes to '+name);
const edit = (name=src) => ({path:name,edits:[{oldText:'fee=1',newText:'fee=3'}]});
const patch = s => ({input:'*** Begin Patch\n'+s+'*** End Patch'});
const hunk = name => '*** Update File: '+name+'\n@@\n-export const fee=1;\n+export const fee=3;\n';
let seq=0;
function fixture(t,mode='block') {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'target-first-')));
  const config={enabled:true,mode,repos:[{repoRoot:root}]};
  t.after(()=>{tmf.resetState();fs.rmSync(root,{recursive:true,force:true});});
  const save=(body,name=src)=>fs.writeFileSync(path.join(root,name),body);
  function invoke(toolName,params,sessionKey='a') {
    const ctx={sessionKey,sessionId:sessionKey+'-id',runId:'run',toolCallId:'call-'+(++seq)};
    const event={toolName,params,...ctx};
    const r=tmf.runPreToolUse(event,root,config,ctx);
    return {reason:r?.blockReason??r?.requireApproval?.reason,gate:r,
      finish:(result,extra={})=>tmf.runAfterToolCall({...event,result,...extra},root,config,ctx)};
  }
  function read(who='a',name=src) {
    const act=invoke('read',{path:name},who);
    assert.equal(act.reason,undefined);
    act.finish(text(fs.readFileSync(path.join(root,name),'utf8')));
  }
  const write=(content=mine,who='a',name=src)=>invoke('write',{path:name,content},who);
  save(old);
  return {root,save,invoke,read,write};
}

for (const ext of ['ts','tsx','js','jsx','mjs','cjs','cts','mts']) {
  test('target-first: '+ext+' works without imports, even for a stale edit range',t=>{
    const f=fixture(t), file='price.'+ext;
    f.save(old,file);f.read('a',file);f.save(peer,file);
    const r=f.invoke('edit',{path:file,edits:[{oldText:'unit=2;',newText:'unit=3;'}]});
    assert.match(r.reason??'',/need_read.*price\./);
    assert.equal(f.write(mine,'b',file).reason,undefined);
    f.read('a',file);
    assert.equal(f.write(mine,'a',file).reason,undefined);
  });
}

test('target-first: require a verified read by this reader; no forced textual change',t=>{
  const f=fixture(t);
  f.read();f.save(peer);
  assert.match(f.write().reason??'',/need_read.*price.ts/);
  f.read('b');
  f.invoke('read',{path:src}).finish(text(old));
  f.invoke('read',{path:src,limit:1}).finish(text('export const fee=1;'));
  assert.match(f.invoke('edit',edit()).reason??'',/need_read/);
  f.read();
  assert.equal(f.write().reason,undefined);
  f.save(peer+'// changed again\n');
  assert.match(f.write().reason??'',/need_read/);
});

test('target-first: check target before a changed import; keep dependency gate',t=>{
  const f=fixture(t);
  const body="import './price';\nexport const count=1;\n";
  f.save(body,'cart.ts');f.read();f.read('a','cart.ts');
  f.save(peer);f.save(body+'// peer\n','cart.ts');
  const submit=()=>f.write(body+'// submit\n','a','cart.ts');
  assert.match(submit().reason??'',/need_read.*cart.ts/);
  f.read('a','cart.ts');
  assert.match(submit().reason??'',/need_read.*price.ts/);
  f.read();
  assert.match(submit().reason??'',/stale_retry/);
  const retry=f.write(body+'// reconsidered\n','a','cart.ts');
  assert.equal(retry.reason,undefined);
  f.save(body+'// reconsidered\n','cart.ts');retry.finish(wrote(body+'// reconsidered\n','cart.ts'));
  assert.equal(tmf.debugState().pending,0);
  assert.equal(f.write("import './cart';",'a','another.ts').reason,undefined);
});

test('target-first: every patch target before projection, including a stale second hunk',t=>{
  const f=fixture(t);
  f.save(old,'first.ts');f.read();f.save(peer);
  const op=patch(hunk('first.ts')+'*** Update File: price.ts\n@@\n-export const unit=2;\n+export const unit=3;\n');
  assert.match(f.invoke('apply_patch',op).reason??'',/need_read.*price.ts/);
});

test('target-first: do not silently recreate a vanished target or delete/move a changed one',t=>{
  const f=fixture(t);
  f.read();f.save(peer);
  assert.match(f.invoke('apply_patch',patch('*** Delete File: price.ts\n')).reason??'',/need_read.*price.ts/);
  const move=hunk(src).replace('@@','*** Move to: new.ts\n@@');
  assert.match(f.invoke('apply_patch',patch(move)).reason??'',/need_read.*price.ts/);
  fs.unlinkSync(path.join(f.root,src));
  assert.match(f.write().reason??'',/missing.*price.ts/);
});

test('target-first: mode, reader and path isolation; no invented full read',t=>{
  const f=fixture(t,'approval');
  f.invoke('read',{path:src,limit:1}).finish(text('export const fee=1;'));
  f.save(peer);assert.equal(f.write().gate,undefined);
  f.read();f.save(old);
  assert.match(f.write().gate?.requireApproval?.reason??'',/need_read.*price.ts/);
  assert.equal(f.write(mine,'b').gate,undefined);
  assert.equal(f.write(mine,'a','other.ts').gate,undefined);
});

for(const kind of ['no receipt','tool failure','wrong bytes','mismatched result','wrong identity','sibling drift','cleanup']) {
  test('target-first: never advance the basis after '+kind,t=>{
    const f=fixture(t);f.read();
    let attempt;
    if(kind==='sibling drift') {
      f.save(old,'two.ts');f.read('a','two.ts');
      attempt=f.invoke('apply_patch',patch(hunk(src)+hunk('two.ts')));
    } else attempt=f.write();
    assert.equal(attempt.reason,undefined);
    f.save(kind==='sibling drift'?old.replace('fee=1','fee=3'):kind==='wrong bytes'?peer:mine);
    if(kind==='cleanup')tmf.cleanupSession({sessionKey:'a'});
    if(kind==='sibling drift')attempt.finish(text('Successfully updated price.ts, two.ts'));
    else if(kind!=='no receipt')attempt.finish(kind==='mismatched result'?wrote(old,'other.ts'):wrote(mine),
      kind==='wrong identity'?{toolCallId:'wrong'}:kind==='tool failure'?{error:'failed'}:{});
    assert.match(f.write("import './price';",'a','cart.ts').reason??'',/need_read.*price.ts/);
  });
}

test('target-first: verified write refreshes only the author and detects a later change',t=>{
  const f=fixture(t);f.read();f.read('b');
  const act=f.write();
  assert.equal(act.reason,undefined);
  f.save(mine);act.finish(wrote(mine));
  assert.equal(f.write("import './price';",'a','cart.ts').reason,undefined);
  assert.equal(f.invoke('edit',{path:src,edits:[{oldText:'fee=3',newText:'fee=4'}]}).reason,undefined);
  assert.match(f.write(old,'b').reason??'',/need_read.*price.ts/);
  assert.match(f.write("import './price';",'b','b.ts').reason??'',/need_read.*price.ts/);
  f.save(peer);assert.match(f.write().reason??'',/need_read.*price.ts/);
});

test('target-first: a late receipt cannot replace a newer read, even when its bytes recur',t=>{
  const f=fixture(t);f.read();
  const late=f.write();
  f.save(mine);
  f.save(peer);f.read();
  f.save(mine);late.finish(wrote(mine));
  assert.match(f.write(old).reason??'',/need_read/);
  f.save(peer);
  assert.equal(f.write(old).reason,undefined);
});

test('target-first: no write-derived observation from an incomplete read',t=>{
  const f=fixture(t);
  f.invoke('read',{path:src,limit:1}).finish(text('export const fee=1;'));
  const op=f.invoke('edit',edit());
  assert.equal(op.reason,undefined);
  f.save(old.replace('fee=1','fee=3'));
  op.finish(text('Successfully replaced 1 block(s) in price.ts.'));
  f.save(peer);
  assert.equal(f.write().reason,undefined);
  assert.equal(f.write("import './price';",'a','use.ts').reason,undefined);
});

test('target-first: failed or partial reread and a process-local reset do not remove the guard',t=>{
  const f=fixture(t);f.read();f.save(peer);
  assert.match(f.write().reason??'',/need_read/);
  f.invoke('read',{path:src}).finish({...text(peer),isError:true});
  tmf.resetState();
  assert.match(f.write().reason??'',/need_read/);
  const delayed=f.invoke('read',{path:src});
  f.save(mine);delayed.finish(text(peer));
  assert.match(f.write().reason??'',/need_read/);
  f.read();
  assert.equal(f.write(old).reason,undefined);
});

test('target-first: compare the file used for projection to the captured edit base',async t=>{
  const {mutationPlan}=await import('../postimage.mjs');
  const {createHash}=require('node:crypto');
  const f=fixture(t),file=path.join(f.root,src);
  const before=createHash('sha1').update('blob '+Buffer.byteLength(old)+'\0'+old).digest('hex');
  const bases=new Map([[file,before]]);
  const actions=[['edit',edit()],['apply_patch',patch(hunk(src))]];
  for(const [tool,params] of actions) {
    assert.equal(mutationPlan(tool,params,f.root,f.root,file,bases).scripts.get(file).before,before);
  }
  f.save(peer);
  for(const [tool,params] of actions) {
    assert.throws(()=>mutationPlan(tool,params,f.root,f.root,file,bases),/Changed edit base/);
  }
});

test('target-first: a verified write in another checkout does not refresh this one',t=>{
  const f=fixture(t),g=fixture(t);
  f.read();g.read();
  const update=g.write();g.save(mine);update.finish(wrote(mine));
  f.save(mine);
  assert.match(f.write(old).reason??'',/need_read/);
  assert.equal(g.write(old).reason,undefined);
});

test('Python target: persistent digest only, failed receipt, prepare and session replacement',t=>{
  const f=fixture(t);
  const file='logic.py', name=path.join(f.root,file);
  const cfg={repos:[{repoRoot:f.root,sourceRollout:'active'}]};
  const a='def tax(): return 12  # private marker\n',b=a.replace('12','13');
  function act(toolName,params,id='original'){
    const ctx={sessionKey:'same-chat',sessionId:id,runId:'audit',toolCallId:'p'+ ++seq};
    const event={toolName,params,...ctx};
    return {gate:tmf.runPreToolUse(event,f.root,cfg,ctx),
      finish:(result,error)=>tmf.runAfterToolCall({...event,result,error},f.root,cfg,ctx)};
  }
  f.save(a,file);
  const read=()=>act('read',{path:file}).finish(text(fs.readFileSync(name,'utf8')));
  const write=id=>act('write',{path:file,content:b},id);
  cfg.repos[0].sourceRollout='prepare';
  read();
  const dir=path.join(f.root,'.tmf','script-observed');
  assert.equal(fs.existsSync(dir),false);
  cfg.repos[0].sourceRollout='active';
  read();
  const folder=path.join(dir,fs.readdirSync(dir)[0]);
  const record=path.join(folder,fs.readdirSync(folder)[0]);
  const digest=()=>fs.readFileSync(record,'utf8');
  const before=digest();
  assert.match(before,/^[a-f0-9]{40}$/);
  const falseSuccess=write();
  assert.equal(falseSuccess.gate,undefined);
  falseSuccess.finish(wrote(b,file));
  assert.equal(digest(),before);
  const failure=write();
  f.save(b,file);
  failure.finish(wrote(b,file),'failed');
  assert.equal(digest(),before);
  tmf.resetState();
  cfg.repos[0].sourceRollout='prepare';
  assert.match(write().gate.blockReason,/need_read/);
  const other=write('replacement');
  assert.equal(other.gate,undefined);
  other.finish(null,'cancelled');
  assert.match(write().gate.blockReason,/need_read/);
  read();
  assert.notEqual(digest(),before);
  fs.unlinkSync(name);
  assert.match(write().gate.blockReason,/missing/);
});
