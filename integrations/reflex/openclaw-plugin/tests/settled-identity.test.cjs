const assert=require('node:assert/strict');
const test=require('node:test');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const tmf=require('jiti').createJiti(__filename,{fsCache:false})('../index.ts');
test('completed identities do not fill live slots or resurrect late receipts',t=>{
  const repo=fs.mkdtempSync(path.join(os.tmpdir(),'tmf-slots-'));
  t.after(()=>fs.rmSync(repo,{recursive:true,force:true}));
  const cfg={repos:[{repoRoot:repo}]},ctx={sessionKey:'slot',sessionId:'s',runId:'run'};
  const ev=i=>({toolCallId:String(i),toolName:'read',params:{path:'absent.py'}});
  const pre=i=>tmf.runPreToolUse(ev(i),repo,cfg,ctx);
  const done=i=>tmf.runAfterToolCall({...ev(i),error:'missing'},repo,cfg,ctx);
  assert.equal(pre(0),undefined);
  for(let i=1;i<tmf.RECEIPT_IDENTITY_CAPACITY+101;i+=2){
    assert.equal(pre(i),undefined);assert.equal(pre(i+1),undefined);
    done(i+1);done(i);done(i);
  }
  assert.equal(tmf.debugReceiptIdentityState().size,1);
  assert.match(pre(1).blockReason,/identity_reused/);
  done(0);
  assert.equal(tmf.debugReceiptIdentityState().size,0);
  tmf.resetState();
  assert.match(pre(0).blockReason,/identity_reused/);
});

test('session end retires only matching live calls and does not permit reuse',t=>{
  const repo=fs.mkdtempSync(path.join(os.tmpdir(),'tmf-end-'));
  t.after(()=>fs.rmSync(repo,{recursive:true,force:true}));
  const cfg={repos:[{repoRoot:repo}]},ctx={sessionKey:'end',sessionId:'current',runId:'r'};
  const event={toolCallId:'1',toolName:'read',params:{path:'missing.py'}};
  const start=tmf.debugReceiptIdentityState().size;
  assert.equal(tmf.runPreToolUse(event,repo,cfg,ctx),undefined);
  tmf.cleanupSession({sessionKey:'end',sessionId:'earlier'});
  assert.equal(tmf.debugReceiptIdentityState().size,start+1);
  tmf.cleanupSession({},ctx);
  assert.equal(tmf.debugReceiptIdentityState().size,start);
  assert.match(tmf.runPreToolUse(event,repo,cfg,ctx).blockReason,/identity_reused/);
});
