const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createJiti} = require('jiti');
const tmf = createJiti(__filename,{fsCache:false})(path.resolve(__dirname,'../index.ts'));
let count = 0;

function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tmf-imports-'));
  const repo=path.join(tmp,'repo');
  execFileSync('git',['init','-q',repo]);
  const config={enabled:true,mode:'block',repos:[{repoRoot:repo}],python:process.env.PY || 'python3'};
  t.after(()=>{tmf.resetState();fs.rmSync(tmp,{recursive:true,force:true});});
  function save(name,body) {
    const dst=path.join(repo,name);
    fs.mkdirSync(path.dirname(dst),{recursive:true});
    fs.writeFileSync(dst,body);
  }
  function action(sessionKey,toolName,params) {
    const ctx={sessionKey,runId:'r-'+(++count),toolCallId:'c-'+count};
    const ev={toolName,params,...ctx};
    const pre=tmf.runPreToolUse(ev,repo,config,ctx);
    return {reason:pre?.blockReason,finish:(text,extras={})=>tmf.runAfterToolCall(
      {...ev,result:{content:[{type:'text',text}],...extras}},repo,config,ctx)};
  }
  function read(name,session='alice',params={},text,extras) {
    const a=action(session,'read',{path:name,...params});
    assert.equal(a.reason,undefined);
    a.finish(text??fs.readFileSync(path.join(repo,name),'utf8'),extras);
  }
  const write=(name,content,session='alice')=>action(session,'write',{path:name,content}).reason;
  return {repo,save,read,write,action};
}

test('static local re-exports, cycles, no synthetic reads or cross-agent refresh',t=>{
  const {save,read,write}=fixture(t);
  save('stuff/index.ts',"export {cost} from './price.js';\nexport * from '../other';");
  save('other.ts',"export * from './stuff';");
  save('stuff/price.ts','export const cost=5;');
  const content="import {cost} from './stuff';\nexport const answer=cost*2;";
  read('stuff/price.ts');
  assert.equal(write('consumer.ts',content),undefined);
  save('stuff/price.ts','export const cost=6;');
  read('stuff/price.ts','bob');
  assert.equal(write('consumer.ts',content,'bob'),undefined);
  assert.equal(write('irrelevant.ts',"// import './stuff';\nconst s=\"require('./stuff')\";"),undefined);
  assert.equal(write('dynamic.ts',"import('./' + target);"),undefined);
  const reason=write('consumer.ts',content);
  assert.match(reason,/need_read.*stuff\/price\.ts/);
  assert.doesNotMatch(reason,/engine_error|index\.ts|other\.ts/);
  read('stuff/price.ts');
  assert.match(write('consumer.ts',content),/stale_retry/);
  assert.equal(write('consumer.ts',content.replace('*2','*3')),undefined);
});

test('reads must be byte-verified, complete and of a single version',t=>{
  const {save,read,write,action}=fixture(t);
  const content="const parts=require('./parts.cjs');\nmodule.exports=parts.value;";
  const edit=()=>write('consumer.js',content);
  save('parts.cjs','// v1\nexports.value=1;');
  read('parts.cjs','alice',{},'not actual source');
  read('parts.cjs','alice',{},undefined,{isError:true});
  read('parts.cjs','alice',{limit:1},'// v1');
  save('parts.cjs','// v2\nexports.value=2;');
  read('parts.cjs','alice',{offset:2,limit:1},'exports.value=2;');
  save('parts.cjs','// v3\nexports.value=3;');
  assert.equal(edit(),undefined);
  read('parts.cjs','alice',{limit:1},'// v3');
  read('parts.cjs','alice',{offset:2,limit:1},'exports.value=3;');
  save('parts.cjs','// v4\nexports.value=4;');
  assert.match(edit(),/need_read.*parts\.cjs/);
  read('parts.cjs','alice',{limit:1},'// v4');
  assert.match(edit(),/need_read/);
  const delayed=action('alice','read',{path:'parts.cjs'});
  save('parts.cjs','// v5\nexports.value=5;');
  delayed.finish('// v4\nexports.value=4;');
  assert.match(edit(),/need_read|source_changed/);
  read('parts.cjs');
  assert.match(edit(),/stale_retry/);
  assert.equal(write('consumer.js',content.replace('parts.value','parts.value+1')),undefined);
});

test('edit and patch follow the postimage, including new or removed imports',t=>{
  const {save,read,action}=fixture(t);
  save('style.mjs','export default 2;');
  read('style.mjs');
  save('style.mjs','export default 3;');
  save('before.ts',"import style from './style.mjs';\nexport default style;\n");
  save('use.ts',"import style from './style.mjs';\nexport default style;\n");
  save('insert.ts','export default 0;\n');
  const edit=(name,oldText,newText)=>action('alice','edit',{path:name,edits:[{oldText,newText}]}).reason;
  assert.equal(edit('before.ts',"import style from './style.mjs';",'const style=3;'),undefined);
  assert.match(edit('use.ts','default style','default style+1'),/need_read.*style\.mjs/);
  const input="*** Begin Patch\n*** Update File: insert.ts\n@@\n-export default 0;\n+import style from './style.mjs';\n+export default style;\n*** End Patch";
  assert.match(action('alice','apply_patch',{input}).reason,/need_read.*style\.mjs/);
});

test('the graph stays inside the checkout and does not invent read evidence',t=>{
  const {repo,save,read,write}=fixture(t);
  save('secret.ts','export const value=4;');
  save('proxy.ts',"export * from './leaf';");
  save('leaf.ts','export const value=5;');
  fs.symlinkSync(path.join(repo,'secret.ts'),path.join(repo,'alias.ts'));
  read('secret.ts');
  assert.equal(write('a.ts',"export * from './proxy';"),undefined);
  save('secret.ts','export const value=6;');
  save('leaf.ts','export const value=7;');
  assert.equal(write('b.ts',"export * from './proxy';"),undefined);
  assert.equal(write('c.ts',"export * from './alias';"),undefined);
  assert.equal(write('d.ts',"export * from '../secret';"),undefined);
});

test('class ownership is local to the changed call, even with a second call elsewhere',t=>{
  const {repo,save,write,action,read}=fixture(t);
  const root=path.resolve(__dirname,'../../../..');
  const old='class North:\n    def quote(self):\n        return 1\n\nclass South:\n    def quote(self):\n        return 2\n';
  save('store/__init__.py','from .charges import North as Public, South\n');
  save('store/charges.py',old);
  execFileSync(process.env.PY || 'python3',[path.join(root,'integrations/reflex/scripts/local_warm.py'),
    repo,'store/charges.py','--state-root',path.join(repo,'.tmf')],
    {cwd:repo,env:{...process.env,PYTHONPATH:root,TMF_WORKTREE:root,TMF_MODEL_COMMAND:''}});
  save('store/charges.py',old.replace('return 1','return 9'));
  assert.equal(write('stable.py','from store import South\nSouth().quote()\n'),undefined);
  assert.equal(write('unknown.py','def f(item):\n    return item.quote()\n'),undefined);
  const code='import store as warehouse\ndef f():\n    obj=warehouse.Public()\n    return obj.quote()\n';
  assert.match(write('change.py',code),/need_read.*North\.quote/);
  save('single.py',code.replace('obj.quote()', 'obj.other()'));
  assert.match(action('alice','edit',{path:'single.py',edits:[{oldText:'obj.other()',newText:'obj.quote()'}]}).reason,/need_read.*North\.quote/);
  save('multi.py',code+'def h():\n    item=warehouse.South()\n    return item.other()\n');
  assert.equal(action('alice','edit',{path:'multi.py',edits:[{oldText:'item.other()',newText:'item.quote()'}]}).reason,undefined);
  read('store/charges.py');
  assert.match(write('change.py',code),/stale_retry/);
  assert.equal(write('change.py',code.replace('obj.quote()', 'obj.quote()+1')),undefined);
});

test('matching module extensions and fresh drafts work without a Python source claim',t=>{
  const {save,write,read}=fixture(t);
  save('unit.cjs','module.exports={value:1}');
  read('unit.cjs');
  for(const ext of ['ts','js','cjs','mjs','cts','mts','tsx','jsx']) {
    assert.equal(write('consumer.'+ext,"const x=require('./unit.cjs');"),undefined,ext);
  }
});

test('new stale imports on retry cannot bypass previously required reads',t=>{
  const {save,read,write}=fixture(t);
  for(const dep of ['first','second']) {
    save(dep+'.ts','export default 1');
    read(dep+'.ts');
    save(dep+'.ts','export default 2');
  }
  assert.match(write('view.ts',"import './first';"),/need_read.*first\.ts/);
  assert.match(write('view.ts',"import './second';"),/need_read.*second\.ts/);
  read('second.ts');
  assert.match(write('view.ts',"import './second';\nexport const v=2;"),/need_read.*first\.ts/);
  read('first.ts');
  assert.equal(write('view.ts',"import './second';\nexport const v=2;"),undefined);
});
