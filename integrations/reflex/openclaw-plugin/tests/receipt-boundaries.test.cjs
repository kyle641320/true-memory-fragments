const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tmf = require('jiti').createJiti(__filename,{fsCache:false})(path.resolve(__dirname,'../index.ts'));
const body = text => ({content:[{type:'text',text}],details:{kind:'text',content:text}});
const x = "import './x';\n";
const y = "import './y';\n";
const initial = 'export {};\n';

function setup(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-gates-')));
  t.after(()=>{tmf.resetState();fs.rmSync(root,{recursive:true,force:true});});
  const save=(name,value)=>fs.writeFileSync(path.join(root,name),value);
  const config={repos:[{repoRoot:root}],python:process.env.PYTHON};
  let seq=0;
  function call(toolName,params,toolCallId=String(++seq)) {
    const e={toolName,params},ctx={sessionKey:root,sessionId:'fixture',runId:'r',toolCallId};
    const reason=tmf.runPreToolUse(e,root,config,ctx)?.blockReason;
    return {reason,after:result=>tmf.runAfterToolCall({...e,result},root,config,ctx)};
  }
  const read=name=>call('read',{path:name}).after(body(fs.readFileSync(path.join(root,name),'utf8')));
  save('target.ts',initial);
  for (const dep of ['x.ts','y.ts']) {
    save(dep,'export default 1;\n');read(dep);save(dep,'export default 2;\n');
  }
  const write=content=>call('write',{path:'target.ts',content});
  const edit=content=>call('edit',{path:'target.ts',edits:[{oldText:initial,newText:content}]});
  return {save,read,call,write,edit};
}

test('newly discovered collisions keep all original drafts blocked, across tools',t=>{
  const f=setup(t);
  assert.match(f.write(x).reason,/need_read.*x\.ts/);
  assert.match(f.write(y).reason,/need_read.*y\.ts/);
  f.read('y.ts');
  assert.match(f.write(x+y).reason,/need_read.*x\.ts/);
  f.read('x.ts');
  for (const text of [x,y]) {
    assert.match(f.write(text).reason,/stale_retry/);
    assert.match(f.edit(text).reason,/stale_retry/);
  }
  assert.equal(f.write(x+y+'export const ok = true;\n').reason,undefined);
});

test('changing only a dependency comment does not turn off the original draft guard',t=>{
  const f=setup(t);
  f.read('x.ts');
  f.save('x.ts','export default 2; // revised docs\n');
  assert.match(f.write(x).reason,/need_read/);
  f.read('x.ts');
  assert.match(f.edit(x).reason,/stale_retry/);
  assert.equal(tmf.debugState().pending,1);
});

test('a sibling change is not a receipt for an unchanged patch target',t=>{
  const f=setup(t);
  assert.match(f.write(x).reason,/need_read/);
  f.read('x.ts');
  f.save('other.ts',initial);
  const input=['*** Begin Patch','*** Update File: target.ts','@@','-export {};','+export {};',
    '*** Update File: other.ts','@@','-export {};','+export default 1;','*** End Patch'].join('\n');
  const p=f.call('apply_patch',{input});
  assert.equal(p.reason,undefined);
  f.save('other.ts','export default 1;\n');
  p.after({content:[{type:'text',text:'Success. Updated the following files:\nM other.ts'}],
    details:{summary:{added:[],modified:['other.ts'],deleted:[]}}});
  assert.deepEqual(tmf.debugState(),{pending:1,reads:0,mutations:0});
});

test('a multi-target patch owns one original identity, even on partial or reused delivery',t=>{
  const f=setup(t);
  assert.match(f.write(x).reason,/need_read/);
  f.read('x.ts');
  const input=['*** Begin Patch','*** Update File: target.ts','@@','-export {};','+export default 1;',
    '*** Add File: new.ts','+export default 0;','*** End Patch'].join('\n');
  const count=tmf.debugReceiptIdentityState().size;
  const p=f.call('apply_patch',{input},'shared-id');
  assert.equal(p.reason,undefined);
  assert.equal(tmf.debugReceiptIdentityState().size,count+1);
  assert.match(f.call('read',{path:'x.ts'},'shared-id').reason,/identity_reused/);
  f.save('new.ts','export default 0;\n'); f.save('target.ts','export default 1;\n');
  p.after({content:[{type:'text',text:'Success. Updated the following files:\nA new.ts\nM target.ts'}],
    details:{summary:{added:['new.ts'],modified:['target.ts'],deleted:[]}}});
  assert.deepEqual(tmf.debugState(),{pending:1,reads:0,mutations:0});
});
