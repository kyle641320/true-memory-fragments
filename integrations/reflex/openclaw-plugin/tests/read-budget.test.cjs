const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createJiti}=require('jiti');
const jiti=createJiti(__filename,{fsCache:false});
const {fitReadLimit,verifiedPage}=jiti('../receipts.ts');
const engine=jiti('../index.ts');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');

test('shortest request wins; never guess a cursor or split an oversized line',()=>{
  const body='a'.repeat(201)+'\n'+'z'.repeat(111)+'\nthird\n';
  assert.equal(fitReadLimit(body,{},256),1);
  assert.equal(fitReadLimit(body,{limit:1},256),undefined);
  assert.equal(fitReadLimit(body,{offset:2,limit:10},256),undefined);
  assert.equal(fitReadLimit(body,{limit:'2'},256),1);
  for(const params of [{limit:-1},{offset:0},{limit:1.5},{offset:4},{cursor:5},{offset:'x'}])
    assert.equal(fitReadLimit(body,params,256),undefined);
  assert.equal(fitReadLimit('🌟'.repeat(4001)+'\nend',{},8000),undefined);
  assert.equal(fitReadLimit(body+'\0',{},256),undefined);
});
test('EOF can remove the continuation cost; supplementary characters count as two',()=>{
  const body='🌟'.repeat(3900)+'\r\n'+'行'.repeat(199);
  assert.equal(fitReadLimit(body,{},8000),undefined);
  assert.equal(fitReadLimit(body+'\n',{},8000),1);
  const full='a\n'+'🌟'.repeat(3999);
  assert.equal(fitReadLimit(full,{},8000),undefined);
  const short=full.slice(0,-2)+'\n…(truncated)…';
  assert.equal(verifiedPage({content:[{type:'text',text:short}],details:{kind:'text',content:full}}, {},full),undefined);
  assert.deepEqual(verifiedPage({content:[{type:'text',text:full}],details:{kind:'text',content:full}}, {},full),[1,2]);
});
test('compare computed line limits with independently rendered native pages',()=>{
  // Deterministic grid. Neither the event metadata nor the source is enough
  // by itself: the full visible response must fit, including the native footer.
  for(const sep of ['\n','\r\n'])for(const newline of [true,false]){
    const lines=Array.from({length:41},(_,n)=>'字🪙'.repeat(9+(n*37)%39));
    const source=lines.join(sep)+(newline?sep:'');
    for(const offset of [1,2,9,17,33,39,40,41])for(const limit of [undefined,1,3,11,42])
      for(const budget of [256,257,418,590,693,800,1003,2000,8000]) {
        const end=Math.min(offset-1+(limit??lines.length),lines.length);
        const choices=[];
        for(let k=offset;k<=end;k++){
          const more=lines.length-k;
          const text=lines.slice(offset-1,k).join('\n')+
            (more?'\n\n['+more+' more line'+(more===1?'':'s')+' in file. Use offset='+(k+1)+' to continue.]':newline?'\n':'');
          if(text.length<=budget)choices.push(k-offset+1);
        }
        const take=choices.at(-1);
        assert.equal(fitReadLimit(source,{offset,limit},budget),take===end-offset+1?undefined:take,
          JSON.stringify({sep,newline,offset,limit,budget}));
      }
  }
});
test('invalid policies are refused at registration; a supplied list is snapshotted',async()=>{
  function register(options){
    const handlers={};
    engine.packagedPlugin('opt-in').register({pluginConfig:{enabled:true,mode:'block',repos:[
      {repoRoot:__dirname,...options}]},config:{},on:(name,f)=>handlers[name]=f});
    return handlers;
  }
  for(const invalid of ['file.py',null,[12],['/abs.py'],['../file.py'],['a//x.py'],['*/*.py'],['x.py'],['ops/x.py','ops/x.py'],['ops/.tmf/work.py'],['.git/task.py'],['node_modules/a.py'],
      ['scripts\\x.py'],['a/./file.py'],['bad\nfile.py'],['wrong.txt'],['.py'],['.'.repeat(510)+'.py'],
      Array.from({length:129},(_,n)=>'ops/test'+n+'.py')])
    assert.throws(()=>register({pythonScriptEntries:invalid}),/pythonScriptEntries/);
  for(const bad of [null,false,0,255,8001,400.2,'500',Infinity])
    assert.throws(()=>register({readReceiptChars:bad}),/readReceiptChars/);
  const entries=['ops/task.py'];
  const h=register({pythonScriptEntries:entries,readReceiptChars:256});
  entries[0]='../bad.py';
  const probe=path.join(__dirname,'.tmf-route-'+'a'.repeat(32)+'.txt');
  const result=await h.before_tool_call({toolName:'read',params:{path:probe}},
    {sessionKey:'snapshot',sessionId:'v1',runId:'register',toolCallId:'probe'});
  assert.match(result.blockReason,/route_v1.*source_rollout=prepare/);
});

test('an incomplete visible page is not a read, and only its instance sees the advisory',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tmf-window-'));
  t.after(()=>{engine.resetState();fs.rmSync(root,{recursive:true,force:true});});
  const body='def rate():\n    return 12\n',file=path.join(root,'rates.py');
  fs.writeFileSync(file,body);
  const hooks={};
  engine.packagedPlugin('opt-in').register({pluginConfig:{repos:[
    {repoRoot:root,sourceRollout:'active',readReceiptChars:8000}]},
    config:{},runtime:{agent:{resolveAgentWorkspaceDir:()=>root}},
    on:(name,handler)=>hooks[name]=handler});
  const ctx={sessionKey:'one-chat',sessionId:'new',toolCallId:'read1',runId:'clip'},
    prev={...ctx,sessionId:'old'};
  const event={toolName:'read',params:{path:file}};
  const before=engine.debugReceiptRejections().read;
  assert.equal(await hooks.before_tool_call(event,ctx),undefined);
  await hooks.after_tool_call({...event,result:{content:[{type:'text',text:'def rate():…'}],
    details:{kind:'text',content:body}}},ctx);
  assert.equal(engine.debugReceiptRejections().read,before+1);
  assert.equal(fs.existsSync(path.join(root,'.tmf','script-observed')),false);
  assert.equal(await hooks.before_prompt_build({},prev),undefined);
  await hooks.session_end({},prev);
  assert.match((await hooks.before_prompt_build({},ctx)).appendContext,/partial_coverage.*\nRead page not verified/);
  assert.equal(await hooks.before_prompt_build({},ctx),undefined);
});
