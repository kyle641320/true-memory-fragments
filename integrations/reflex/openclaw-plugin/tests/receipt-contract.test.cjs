const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tmf = require('jiti').createJiti(__filename,{fsCache:false})(path.resolve(__dirname,'../index.ts'));

const single = (text,details) => ({content:[{type:'text',text}],details});
const native = body => single(body,{kind:'text',content:body});
const source = 'a\n中\nb\n';
const anchor = (a,b=a) => ({path:'price.ts',anchor:{reliable:true,line_start:a,line_end:b}});
function page() {
  return single('a\n中\n\n[1 more line in file. Use offset=3 to continue.]',{
    kind:'truncated',content:'a\n中',continuation:{kind:'line',offset:3,limit:2},
    truncation:{truncated:true,truncatedBy:'lines',totalLines:3,totalBytes:5,outputLines:2,
      outputBytes:5,lastLinePartial:false,firstLineExceedsLimit:false,maxLines:2,maxBytes:32768},
  });
}

test('only the exact full native text or an explicitly requested complete page counts',()=>{
  for (const [result,params,item,body] of [
    [native(source),{},anchor(1,3),source],
    [native(source),{},anchor(1,3),source.replaceAll('\n','\r\n')],
    [page(),{limit:'2'},anchor(2),source],
    [native('b\n'),{offset:3,limit:1},anchor(3),source],
  ]) assert.equal(tmf.actualReadCovers(result,params,item,body),true);
  for(const result of [
    native('a\n中\n'), {...native(source),ok:0}, {...native(source),error:''},
    {...native(source),isError:0}, {...native(source),status:'bad'}, {...native(source),truncated:true},
    single(source,{kind:'text',content:'other'}), single(source,{...native(source).details,unexpected:true}),
    single(source,{kind:'text',content:source,truncation:{truncated:true}}),
    single(source,[]), single(source,{kind:'image',content:source}),
  ]) assert.equal(tmf.actualReadCovers(result,{},anchor(1),source),false);
  for(const cursor of [1,-1,'1','not-a-cursor'])
    assert.equal(tmf.actualReadCovers(native(source),{cursor},anchor(1),source),false);
});

test('a footer or truncation flag cannot extend coverage or excuse a mismatched page',()=>{
  for(const corrupt of [
    r=>r.content[0].text=r.details.content,
    r=>r.details.content='a',
    r=>r.details.continuation.offset++,
    r=>r.details.continuation.cursor=1,
    r=>r.details.continuation.limit--,
    r=>r.details.truncation.truncatedBy='bytes',
    r=>r.details.truncation.lastLinePartial=true,
    r=>r.details.truncation.firstLineExceedsLimit=true,
    r=>r.details.truncation.outputBytes--,
    r=>r.details.truncation.outputLines++,
    r=>r.details.truncation.totalLines++,
    r=>r.details.truncation.maxBytes=2,
    r=>r.details.truncation.other='unknown',
  ]) {
    const r=page();corrupt(r);
    assert.equal(tmf.actualReadCovers(r,{limit:2},anchor(1),source),false);
  }
  assert.equal(tmf.actualReadCovers(page(),{limit:2},anchor(3),source),false);
  assert.equal(tmf.actualReadCovers(page(),{},anchor(2),source),false);
  assert.equal(tmf.actualReadCovers(native('a\n中'),{limit:2},anchor(1),source),false);
});

const old='export const price=10;\n';
const changed='export const price=1000;\n';
const initial='export const total = 0;\n';
const draft="import {price} from './price.js';\nexport const total = price;\n";
const fixed=draft.replace('price;\n','price / 100; // 分 🪙\n');
const update=name=>'*** Update File: '+name+'\n@@\n-'+initial+fixed.trimEnd().split('\n').map(s=>'+'+s+'\n').join('');
const patch=(...names)=>({input:'*** Begin Patch\n'+names.map(update).join('')+'*** End Patch'});
const patchResult=(...names)=>single('Success. Updated the following files:\n'+names.map(x=>'M '+x).join('\n'),
  {summary:{added:[],modified:names,deleted:[]}});

function fixture(t) {
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-receipt-')));
  t.after(()=>{tmf.resetState();fs.rmSync(cwd,{recursive:true,force:true});});
  const file=name=>path.join(cwd,name);
  const save=(name,text)=>fs.writeFileSync(file(name),text);
  const config={enabled:true,repos:[{repoRoot:cwd}],python:process.env.PYTHON};
  save('price.ts',old); save('cart.ts',initial); save('tax.ts',initial);
  let seq=0;
  function before(toolName,params,override={}) {
    const ctx={sessionKey:cwd,sessionId:'one',runId:'run',toolCallId:String(++seq),...override};
    const event={toolName,params};
    const gate=tmf.runPreToolUse(event,cwd,config,ctx);
    const finish=(result,after={},other={})=>tmf.runAfterToolCall({...event,result,...after},cwd,config,{...ctx,...other});
    return {gate,finish,ctx};
  }
  const read=(params={})=>before('read',{path:'price.ts',...params});
  const write=(content=fixed,name='cart.ts')=>before('write',{path:name,content});
  const receipt=(name='cart.ts')=>single('Successfully wrote '+Buffer.byteLength(fixed)+' bytes to '+file(name),
    {created:false,changed:true});
  const establish=(...names)=>{
    // A plain, byte-exact adapter read separates after-call defects from native Read defects.
    read().finish(single(old));
    save('price.ts',changed);
    for(const name of names) assert.match(write(draft,name).gate?.blockReason??'',/need_read/);
    read().finish(single(changed));
    assert.equal(tmf.debugState().pending,names.length);
  };
  return {file,save,read,write,receipt,establish,before};
}

test('bad metadata, different identity and changed read parameters cannot acknowledge a reread',t=>{
  const {read,save,write}=fixture(t);
  read().finish(single(old));
  save('price.ts',changed);
  assert.match(write(draft).gate?.blockReason??'',/need_read/);
  const attempt=read();
  attempt.finish(native(changed),{},{sessionId:'other'});
  read().finish(native(changed),{params:{path:'price.ts',cursor:1}});
  read().finish(single(changed,{kind:'text',content:old}));
  read().finish(single(changed),{error:''});
  assert.match(write().gate?.blockReason??'',/need_read/);
  read().finish(native(changed));
  assert.equal(write().gate,undefined);
});

test('native relative Write needs UTF-8 bytes, exact disk output and one unused paired receipt',t=>{
  const {establish,save,write,receipt}=fixture(t);
  establish('cart.ts');
  const attempt=write();
  assert.equal(attempt.gate,undefined);
  attempt.finish(receipt()); // not on disk
  save('cart.ts',fixed);
  attempt.finish(receipt()); // replay
  assert.equal(tmf.debugState().pending,1);
  save('cart.ts',initial);
  const real=write();
  save('cart.ts',fixed);
  real.finish(receipt(),{},{sessionKey:'other'});
  assert.equal(tmf.debugState().pending,1);
  real.finish(receipt());
  assert.deepEqual(tmf.debugState(),{pending:0,reads:0,mutations:0});
});

for(const [name,change] of [
  ['UTF-16 units instead of bytes',r=>r.content[0].text=r.content[0].text.replace(String(Buffer.byteLength(fixed)),String(fixed.length))],
  ['different file',r=>r.content[0].text=r.content[0].text.replace('cart.ts','tax.ts')],
  ['no change',r=>r.details.changed=false],
  ['false creation',r=>r.details.created=true],
  ['unknown details',r=>r.details.ignored=true],
  ['error',r=>r.isError=true],
  ['wrong session ID',(_r,_f,x)=>x.ctx.sessionId='other'],
  ['upstream changed after dispatch',(_r,f)=>f.save('price.ts',old)],
  ['different output',(_r,f)=>f.save('cart.ts',initial)],
  ['success-looking symlink',(_r,f)=>{
    f.save('tax.ts',fixed);fs.unlinkSync(f.file('cart.ts'));fs.symlinkSync(f.file('tax.ts'),f.file('cart.ts'));
  }],
]) test('native Write retains pending: '+name,t=>{
  const f=fixture(t);f.establish('cart.ts');
  const attempt=f.write();
  assert.equal(attempt.gate,undefined);
  f.save('cart.ts',fixed);
  const r=f.receipt(), x={ctx:{}};
  change(r,f,x);attempt.finish(r,{},x.ctx);
  assert.equal(tmf.debugState().pending,1);
});

test('native Edit rejects a matching message when the promised edit was not applied',t=>{
  const {before,establish,file,save}=fixture(t);
  establish('cart.ts');
  const edit=()=>before('edit',{path:file('cart.ts'),edits:[{oldText:initial,newText:fixed}]});
  const result=single('Successfully replaced 1 block(s) in '+file('cart.ts')+'.',{changed:true,diff:''});
  edit().finish(result);
  assert.equal(tmf.debugState().pending,1);
  const fresh=edit();
  save('cart.ts',fixed);
  fresh.finish(result);
  assert.equal(tmf.debugState().pending,0);
});

for(const [name,corrupt] of [
  ['incomplete summary',r=>r.details.summary.modified.pop()],
  ['different path in text',r=>r.content[0].text=r.content[0].text.replace('tax.ts','other.ts')],
  ['foreign target',r=>r.details.summary.added.push('extra.ts')],
  ['wrong operation',r=>r.details.summary.deleted.push(r.details.summary.modified.pop())],
  ['error despite success text',r=>r.error='failed'],
  ['only one file changed',(_r,f)=>f.save('tax.ts',initial)],
  ['second file changed again',(_r,f)=>f.save('tax.ts',fixed+'// external\n')],
  ['wrong original patch',(_r,_f,x)=>x.params=patch('tax.ts','cart.ts')],
]) test('no partial release for multi-file Patch: '+name,t=>{
  const f=fixture(t),names=['cart.ts','tax.ts'];
  f.establish(...names);
  const attempt=f.before('apply_patch',patch(...names));
  assert.equal(attempt.gate,undefined);
  for(const name of names) f.save(name,fixed);
  const r=patchResult(...names), extra={};
  corrupt(r,f,extra);
  attempt.finish(r,extra);
  assert.equal(tmf.debugState().pending,2);
  for(const name of names) f.save(name,fixed);
  attempt.finish(patchResult(...names));
  assert.equal(tmf.debugState().pending,2,'a consumed receipt is not reusable');
  for(const name of names) f.save(name,initial);
  const good=f.before('apply_patch',patch(...names));
  assert.equal(good.gate,undefined);
  for(const name of names) f.save(name,fixed);
  good.finish(patchResult(...names));
  assert.deepEqual(tmf.debugState(),{pending:0,reads:0,mutations:0});
});

test('a later blocked target cancels earlier candidates; no split-patch orphan receipt',t=>{
  const {save,establish,before,write}=fixture(t);
  establish('cart.ts');
  save('price.ts','export const price=2000;\n');
  assert.match(write(draft,'tax.ts').gate?.blockReason??'',/need_read/);
  // An independent dependency is needed so cart remains eligible while tax is blocked.
  save('price.ts',changed);
  const attempt=before('apply_patch',patch('cart.ts','tax.ts'));
  assert.match(attempt.gate?.blockReason??'',/need_read|source_changed/);
  assert.equal(tmf.debugState().mutations,0);
  save('cart.ts',fixed);save('tax.ts',fixed);
  attempt.finish(patchResult('cart.ts','tax.ts'));
  assert.equal(tmf.debugState().pending,2);
});
