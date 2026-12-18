const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {execFileSync}=require('node:child_process');
const tmf=require('jiti').createJiti(__filename,{fsCache:false})(path.resolve(__dirname,'../index.ts'));
const root=path.resolve(__dirname,'../../../..');
function setup(t,java=false){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tmf-slices-'));
  const repo=path.join(tmp,'repo'), state=path.join(tmp,'.tmf');
  const cp=process.env.TMF_JAVA_CLASSPATH;
  if(java) process.env.TMF_JAVA_CLASSPATH='classes'; else delete process.env.TMF_JAVA_CLASSPATH;
  t.after(()=>{if(cp===undefined)delete process.env.TMF_JAVA_CLASSPATH;else process.env.TMF_JAVA_CLASSPATH=cp;
    fs.rmSync(tmp,{recursive:true,force:true});tmf.resetState();});
  fs.mkdirSync(repo);fs.mkdirSync(state);
  const run=(p,...args)=>execFileSync(p,args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONPATH:root,TMF_WORKTREE:root,TMF_MODEL_COMMAND:''}});
  run('git','init','-q');
  const config={repos:[{repoRoot:repo,stateRoot:state}],tmfRoot:root,python:process.env.PYTHON||'python3',mode:'block'};
  const put=(file,src)=>fs.writeFileSync(path.join(repo,file),src);
  const warm=file=>run(config.python,path.join(root,'integrations/reflex/scripts/local_warm.py'),repo,file,'--state-root',state);
  let seq=0;
  function call(toolName,params,session=tmp){
    const ctx={sessionKey:session,runId:'run',toolCallId:String(++seq)}, event={toolName,params,toolCallId:ctx.toolCallId};
    const gate=tmf.runPreToolUse(event,repo,config,ctx);
    return {gate,finish:(text,extra={})=>tmf.runAfterToolCall({...event,result:{content:[{type:'text',text}]},...extra},repo,config,ctx)};
  }
  function read(file,offset,limit,session,extra){
    const x=call('read',{path:file,offset,limit},session);
    assert.equal(x.gate,undefined,'Read blocked: '+x.gate?.blockReason);
    const lines=fs.readFileSync(path.join(repo,file),'utf8').split('\n');
    const end=Math.min(lines.length,offset-1+limit);
    x.finish(lines.slice(offset-1,end).join('\n')+(end<lines.length?'\n\n['+(lines.length-end)+' more lines in file. Use offset='+(end+1)+' to continue.]':''),extra);
  }
  const write=(file,content)=>call('write',{path:file,content});
  return {tmp,repo,state,run,put,read,write,warm,call};
}

test('Java learns a complete method from initial pages, never its unread sibling',t=>{
  const {tmp,repo,state,run,put,read,write}=setup(t,true);
  const api='api/Price.java';fs.mkdirSync(path.join(repo,'api'));
  const old='package api;\npublic class Price {\n public static int rate(){\n  return 1;\n }\n public static int fee(){return 5;}\n}\n';
  put(api,old);run('javac','-g','-d','classes',api);
  read(api,3,1);read(api,4,2,tmp+'-other');read(api,4,2,undefined,{error:'failed'});
  const observed=path.join(state,'java-observed.json');
  assert.ok(!fs.existsSync(observed)||!JSON.parse(fs.readFileSync(observed))[api]);
  put(api,old.replace('return 1','return 0'));read(api,4,2);
  assert.ok(!fs.existsSync(observed)||!JSON.parse(fs.readFileSync(observed))[api]);
  put(api,old);read(api,4,2);
  assert.ok(!fs.existsSync(observed)||!JSON.parse(fs.readFileSync(observed))[api]);
  read(api,3,1);
  const file='Client.java',src='class Client { int calc(){ return api.Price.rate()+api.Price.fee(); } }\n';
  const x=write(file,src);assert.equal(x.gate,undefined);put(file,src);x.finish('Successfully wrote '+src.length+' bytes to '+file);
  const dir=path.join(state,'java-consumers');
  const edges=fs.existsSync(dir)?fs.readdirSync(dir).flatMap(n=>JSON.parse(fs.readFileSync(path.join(dir,n))).edges):[];
  assert.deepEqual(edges.filter(e=>e.path===api).map(e=>e.name),['rate']);
  put(api,old.replace('return 1','return 2').replace('return 5','return 6'));
  const result=write(file,src.replace('fee()','fee()+1')).gate;
  assert.match(result?.blockReason||'',/Price.rate/);assert.doesNotMatch(result.blockReason,/Price.fee/);
});

test('Python can reread a moved function without a manual warm, leaving its sibling stale',t=>{
  const {put,read,write,warm}=setup(t);
  const file='price.py',old='def rate():\n    return 1\n\ndef fee():\n    return 2\n';
  put(file,old);warm(file);put(file,'# moved\n\n'+old.replace('return 1','return 3').replace('return 2','return 4'));
  const src='from price import rate\na = rate()\n', retry=()=>write('app.py',src).gate;
  read(file,1,2); // A stale source is readable even before a pending mutation.
  assert.match(retry()?.blockReason||'',/lines 3-4/);read(file,1,2);assert.ok(retry()?.block);
  read(file,3,1);assert.ok(retry()?.block);read(file,4,1);
  assert.match(retry()?.blockReason||'',/stale_retry/);
  assert.equal(write('app.py',src.replace('rate()','rate()+1')).gate,undefined);
  assert.ok(write('other.py','from price import fee\nb = fee()\n').gate?.block);
});
