// Exercise the real read/edit/patch tools and adjusted-parameter dispatch.
// The standalone host dispatcher does not apply the Gateway's plugin clipping.
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createJiti} from 'jiti';

const host=process.env.TMF_OPENCLAW_ROOT;
assert.ok(path.isAbsolute(host));
assert.equal(JSON.parse(fs.readFileSync(path.join(host,'package.json'),'utf8')).version,'2026.12.17');
const sandbox=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-entry-')));
after(()=>fs.rmSync(sandbox,{recursive:true,force:true}));
Object.assign(process.env,{HOME:sandbox,OPENCLAW_STATE_DIR:path.join(sandbox,'state'),
  OPENCLAW_CONFIG_PATH:path.join(sandbox,'not-configured.json')});
delete process.env.TMF_MODEL_COMMAND;
const chunk=name=>import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
const {t:tools}=await chunk('core-coding-tools-EKo-PFuA');
const {o:init}=await chunk('hook-runner-global-DcL0_mi5');
const {t:afterTool}=await chunk('hook-helpers-S0nQEMXK');
const {s:wrap}=await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
const {t:empty}=await chunk('registry-empty-zFwjoaX9');
const engine=createJiti(import.meta.url,{fsCache:false})('../../index.ts');
const root=fileURLToPath(new URL('../../../../../',import.meta.url));
const python=process.env.PYTHON||'python3';
const entry='ops/pricing.py', dep='ops/rates.py';
const source='def amount():\n    return 12  # yuan\n', change=source.replace('yuan','fen');
const start='import rates as r\n\ndef total():\n    return 0\n';
const draft=start.replace('return 0','return r.amount()');
const next=draft.replace('r.amount()','r.amount()+1');
const large=source+'# 成本 🪙 units\r\n'.repeat(1300);
function fixture(t,options={},data=source,interpreter=python,install={}){
  const cwd=fs.mkdtempSync(path.join(sandbox,'sample-'));
  const save=(file,body)=>fs.writeFileSync(path.join(cwd,file),body);
  const disk=file=>fs.readFileSync(path.join(cwd,file),'utf8');
  fs.mkdirSync(path.join(cwd,'ops'));
  execFileSync('git',['init','-q',cwd]);
  save(entry,start);save(dep,data);
  execFileSync(python,[path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep],
    {cwd,env:{...process.env,TMF_WORKTREE:root,PYTHONPATH:root}});
  engine.resetState();
  t.after(()=>engine.resetState());
  let seq=0,keep,prompt;
  const all=tools({codingRoot:cwd,containmentRoot:cwd,strictWorkspaceRoot:true,
    includeBaseCodingTools:true,shellTools:'enabled',applyPatchEnabled:true,
    applyPatchWorkspaceOnly:true,execDefaults:{},workspaceOnly:true,config:{}});
  const record=[],confirmed=[];
  function mount(mode='active'){
    const reg=empty();
    (install.plugin??engine.packagedPlugin('opt-in')).register({
      ...install.location,
      pluginConfig:{enabled:true,mode:'block',python:interpreter,tmfRoot:install.tmfRoot,repos:[{repoRoot:cwd,sourceRollout:mode,...options}]},
      config:{},runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},
      logger:{debug:msg=>confirmed.push(msg)},
      registerTool:f=>keep=f,
      on:(hookName,handler)=>{
        if(hookName==='before_prompt_build')prompt=handler;
        reg.typedHooks.push({hookName,pluginId:'tmf-reflex',priority:100,
        handler:async(e,c)=>{
          if(hookName==='after_tool_call')record.push({...e.params});
          return handler(e,c);
        }});
      },
    });
    init(reg);
  }
  mount();
  async function call(toolName,params,id='a',key=id) {
    const ctx={agentId:'test',workspaceDir:cwd,config:{},sessionKey:cwd+key,sessionId:id,runId:'r'+ ++seq};
    const toolCallId='c'+seq,startedAt=Date.now();
    const factoryContext=install.keyOnly?{sessionKey:ctx.sessionKey}:
      install.factoryId?{sessionKey:ctx.sessionKey,sessionId:install.factoryId}:ctx;
    const tool=toolName==='tmf_keep'?keep(factoryContext):all.find(x=>x.name===toolName);
    const result=await wrap(tool,ctx,{emitDiagnostics:false}).execute(toolCallId,params);
    await install.beforeReceipt?.(toolName,params);
    await afterTool({...ctx,toolName,toolCallId,startedAt,startArgs:params,result});
    return toolName==='tmf_keep'?result.details.accepted:result;
  }
  const read=(params={},...who)=>call('read',{path:dep,...params},...who);
  const submit=async (body,method='write',...who)=>{
    const oldText=disk(entry);
    const patch='*** Begin Patch\n*** Update File: '+entry+'\n@@\n'+
      oldText.trimEnd().split('\n').map(x=>'-'+x+'\n').join('')+
      body.trimEnd().split('\n').map(x=>'+'+x+'\n').join('')+'*** End Patch';
    const args=method==='write'?{path:entry,content:body}:method==='edit'?
      {path:entry,edits:[{oldText,newText:body}]}:{input:patch};
    return (await call(method,args,...who)).content[0].text;
  };
  const advisory=id=>prompt({},{sessionKey:cwd+id,sessionId:id});
  const unwrappedKeep=async (notice,key,id)=>
    (await keep({sessionKey:cwd+key}).execute(id,{notice})).details.accepted;
  return {read,save,disk,submit,mount,call,confirmed,record,advisory,unwrappedKeep};
}

// Two established callers, same reader and identical draft. A read is
// evidence about the dependency; a keep is a decision about one caller.
async function twoCallers(t,install={}) {
  const other='ops/other.py';
  const f=fixture(t,{pythonScriptEntries:[entry,other]},source+'def extra(): return 0\n',python,install);
  f.save(other,start);
  const writeOther=content=>f.call('write',{path:other,content}).then(r=>r.content[0].text);
  await f.read();
  assert.match(await f.submit(draft),/Success/);
  assert.match(await writeOther(draft),/Success/);
  const changed=change+'def extra(): return 0\n';
  f.save(dep,changed);
  const notice=text=>text.match(/"notice":"([^"]+)"/)[1];
  const id=notice(await writeOther(next));
  assert.equal(f.disk(other),draft);
  return {...f,id,notice,changed,other,writeOther};
}

for (const tool of ['write','edit','apply_patch']) {
  test('shared Python reread: '+tool+' reuses evidence, not a keep',async t=>{
    const {read,call,id,disk,other,submit,save,changed,writeOther}=await twoCallers(t);
    if(tool==='write') await read();
    else { await read({limit:1}); await read({offset:2,limit:1}); }
    if(tool!=='edit') assert.equal(await call('tmf_keep',{notice:id}),true);
    assert.match(await submit(next,tool),/Success/);
    assert.equal(disk(entry),next);
    assert.equal(disk(other),draft);
    if(tool==='edit'){
      assert.match(await writeOther(next),/stale_retry/);
      assert.equal(await call('tmf_keep',{notice:id}),true);
    }
    assert.match(await writeOther(next),/Success/);
    assert.equal(disk(other),next);
    assert.equal(await call('tmf_keep',{notice:id}),false);
    // A verified write advances only this caller's own stored edge.
    engine.resetState();
    assert.match(await submit(draft,tool),/Success/);
    save(dep,changed.replace('fen','cents'));
    assert.match(await submit(next,tool),/need_read/);
    assert.equal(disk(entry),draft);
  });
}
for (const fault of ['postimage','upstream']) {
  test('shared Python reread: no durable advance on failed '+fault+' check',async t=>{
    const install={};
    const {read,save,submit,disk,changed}=await twoCallers(t,install);
    await read();
    const before=engine.debugReceiptRejections()[fault];
    install.beforeReceipt=(tool,args)=>{
      if(tool==='write' && args.path===entry){
        assert.equal(disk(entry),next);
        if(fault==='upstream')save(dep,changed+'# later\n');
        else save(entry,draft);
      }
    };
    assert.match(await submit(next),/Success/);
    assert.equal(engine.debugReceiptRejections()[fault],before+1);
    delete install.beforeReceipt;
    engine.resetState();
    save(dep,changed);
    const old=disk(entry);
    assert.match(await submit(old===next?draft:next),/need_read.*rates\.py/);
    assert.equal(disk(entry),old);
  });
}
for (const scenario of ['already blocked','partial','other function','new instance','changed again']) {
  test('shared Python reread: reject '+scenario,async t=>{
    const {read,call,id,disk,submit,save,changed,notice}=await twoCallers(t);
    const prior=scenario==='already blocked'?notice(await submit(next)):undefined;
    if(scenario==='partial')await read({limit:1});
    else if(scenario==='other function')await read({offset:3,limit:1});
    else if(scenario==='new instance')await read({},'new','a');
    else await read();
    if(prior){
      assert.notEqual(id,prior);
      assert.equal(await call('tmf_keep',{notice:id}),true);
    }
    if(scenario==='changed again')save(dep,changed.replace('fen','cents'));
    const msg=await submit(next);
    assert.match(msg,prior?/stale_retry/:/need_read/);
    assert.equal(disk(entry),draft);
    if(prior){
      assert.equal(notice(msg),prior);
      assert.equal(await call('tmf_keep',{notice:prior}),true);
      assert.match(await submit(next),/Success/);
      assert.equal(disk(entry),next);
    }
  });
}

for(const tool of ['write','edit','apply_patch']) {
  test('configured script entry: first '+tool+' stops before disk, verified keep and prepare recheck',async t=>{
    const {read,save,disk,submit,call,mount,confirmed}=fixture(t,{pythonScriptEntries:[entry]});
    assert.equal((await read()).content[0].text,source);
    save(dep,change);
    const result=await submit(draft,tool);
    assert.equal(disk(entry),start);
    assert.match(result,/need_read.*ops\/rates\.py/);
    const notice=result.match(/"notice":"([^"]+)"/)[1];
    await read({},'b');
    assert.equal(await call('tmf_keep',{notice}),false);
    assert.equal((await read()).content[0].text,change);
    assert.equal(await call('tmf_keep',{notice}),true);
    assert.equal(disk(entry),start);
    assert.match(await submit(draft,tool),/Success/);
    assert.equal(disk(entry),draft);
    assert.equal(confirmed.filter(x=>x.includes('cleared 1 pending')).length,1);
    engine.resetState();mount('prepare');
    save(dep,change.replace('fen','cents'));
    assert.match(await submit(next,tool),/need_read.*rates\.py::amount/);
    assert.equal(disk(entry),draft);
  });
}

for(const sourceHint of ['source','rootDir','explicit','neither','different build']){
  test('plugin capture without its siblings: '+sourceHint,async t=>{
    const original=fileURLToPath(new URL('../../',import.meta.url));
    const capture=fs.mkdtempSync(path.join(sandbox,'capture-'));
    for(const file of ['index.ts','rollout.ts','postimage.mjs','receipts.ts','script-dependencies.ts'])
      fs.copyFileSync(path.join(original,file),path.join(capture,file));
    fs.cpSync(path.join(original,'native'),path.join(capture,'native'),{recursive:true});
    fs.symlinkSync(path.join(original,'node_modules'),path.join(capture,'node_modules'),'dir');
    if(sourceHint==='different build')fs.appendFileSync(path.join(capture,'index.ts'),'\n// distinct capture\n');
    const plugin=createJiti(import.meta.url,{fsCache:false})(path.join(capture,'rollout.ts')).default;
    const location=sourceHint==='source'?{source:path.join(original,'rollout.ts')}:
      sourceHint==='rootDir'?{rootDir:original}:{};
    const tmfRoot=['explicit','different build'].includes(sourceHint)?root:undefined;
    const {read,save,submit,disk}=fixture(t,{pythonScriptEntries:[entry]},source,python,{plugin,location,tmfRoot});
    await read();
    save(dep,change);
    const result=await submit(draft,'edit');
    assert.equal(disk(entry),start);
    assert.match(result,['neither','different build'].includes(sourceHint)?/engine_error/:/need_read.*rates\.py/);
  });
}

for (const fault of ['missing','empty','invalid']) {
  test('a warmed Python target must not silently pass an unavailable gate: '+fault,async t=>{
    const interpreter=path.join(sandbox,'fake-'+fault);
    if(fault!=='missing')fs.writeFileSync(interpreter,'#!/bin/sh\n'+
      (fault==='empty'?'exit 0':'echo unavailable >&2; exit 2')+'\n',{mode:0o700});
    const {submit,disk}=fixture(t,{},source,interpreter);
    const result=await submit(draft,'edit');
    assert.match(result,/engine_error/);
    assert.equal(disk(entry),start);
  });
}

test('no script opt-in: reading a like-named file alone does not bind that import',async t=>{
  const {read,save,disk,submit}=fixture(t);
  await read();save(dep,change);
  assert.match(await submit(draft),/Successfully/);
  assert.equal(disk(entry),draft);
});
test('page budget: real continuation offsets, complete reread, no repeat and no invented page',async t=>{
  const {read,save,disk,submit,record,call}=fixture(t,{pythonScriptEntries:[entry],readReceiptChars:8000},large);
  async function walk(expected,keep) {
    let offset=1;
    const bodies=[];
    for(let i=0;i<12;i++){
      const r=await read({offset});
      const d=r.details;
      assert.ok(r.content[0].text.length<=8000,'receipt exceeds the configured character budget');
      assert.equal(record.at(-1).offset,offset);
      bodies.push(d.content);
      if(!d.continuation)break;
      if(keep)assert.equal(await call('tmf_keep',{notice:keep}),false);
      assert.equal(record.filter(x=>x.path===dep).at(-1).limit,d.continuation.offset-offset);
      offset=d.continuation.offset;
    }
    assert.ok(bodies.length>1);
    assert.equal(bodies.join('\n'),expected.replaceAll('\r\n','\n'));
  }
  await walk(large);
  const changed=large.replace('yuan','fen');
  save(dep,changed);
  const result=await submit(draft,'edit');
  assert.match(result,/need_read/);
  assert.equal(disk(entry),start);
  const notice=result.match(/"notice":"([^"]+)"/)[1];
  await walk(changed,notice);
  assert.equal(await call('tmf_keep',{notice}),true);
  assert.match(await submit(draft,'edit'),/Success/);
  assert.equal(disk(entry),draft);
  assert.match(await submit(next,'edit'),/Success/);
  assert.equal(disk(entry),next);
});
test('same session key with a new instance cannot splice the initial Python read',async t=>{
  const {read,save,disk,submit}=fixture(t,{pythonScriptEntries:[entry]});
  await read({limit:1},'old','same');
  await read({offset:2},'new','same');
  save(dep,change);
  assert.match(await submit(draft,'edit','new','same'),/Success/);
  assert.equal(disk(entry),draft);
});

test('key-only tool factory may use a matching per-invocation session supplied by the host',async t=>{
  const {read,save,disk,submit,call,unwrappedKeep}=fixture(t,{pythonScriptEntries:[entry]},source,python,{keyOnly:true});
  await read({},'old','chat');save(dep,change);
  const reply=await submit(draft,'edit','old','chat');
  assert.match(reply,/need_read/);
  const notice=reply.match(/"notice":"([^"]+)"/)[1];
  await read({},'old','chat');
  assert.equal(await unwrappedKeep(notice,'chat','without-a-hook'),false);
  assert.equal(await call('tmf_keep',{notice},'new','chat'),false);
  assert.equal(await unwrappedKeep(notice,'chat','c4'),false);
  assert.equal(await call('tmf_keep',{notice},'old','chat'),true);
  assert.equal(disk(entry),start);
  assert.match(await submit(draft,'edit','old','chat'),/Success/);
  assert.equal(disk(entry),draft);
});

test('a cached tool instance cannot override a different live invocation owner',async t=>{
  const {read,save,submit,call,disk}=fixture(t,{pythonScriptEntries:[entry]},source,python,{factoryId:'old'});
  await read({},'old','chat');save(dep,change);
  const reply=await submit(draft,'edit','old','chat');
  assert.match(reply,/need_read/);
  const notice=reply.match(/"notice":"([^"]+)"/)[1];
  await read({},'old','chat');
  assert.equal(await call('tmf_keep',{notice},'new','chat'),false);
  assert.equal(await call('tmf_keep',{notice},'old','chat'),true);
  assert.equal(disk(entry),start);
});

test('a replacement session can neither complete an old reread nor accept its notice',async t=>{
  const {read,save,disk,submit,call}=fixture(t,{pythonScriptEntries:[entry]});
  await read({},'old','same');
  save(dep,change);
  const reply=await submit(draft,'edit','old','same');
  assert.match(reply,/need_read/);
  const notice=reply.match(/"notice":"([^"]+)"/)[1];
  await read({limit:1},'old','same');
  await read({offset:2},'new','same');
  assert.equal(await call('tmf_keep',{notice},'old','same'),false);
  await read({offset:2},'old','same');
  assert.equal(await call('tmf_keep',{notice},'new','same'),false);
  assert.equal(await call('tmf_keep',{notice},'old','same'),true);
  assert.equal(disk(entry),start);
  assert.match(await submit(draft,'edit','old','same'),/Success/);
  assert.equal(disk(entry),draft);
});
test('competing root and sibling modules: warn once, never assert a change or refuse the draft',async t=>{
  const {read,save,disk,submit,advisory}=fixture(t,{pythonScriptEntries:[entry]});
  save('rates.py',source);
  await read();save(dep,change);
  assert.match(await submit(draft,'edit'),/Success/);
  assert.equal(disk(entry),draft);
  assert.equal(await advisory('b'),undefined);
  const note=(await advisory('a'))?.appendContext;
  assert.match(note,/partial_coverage.*unchecked, not known changes/);
  assert.match(note,/ambiguous script imports=1; examples: ops\/rates.py/);
  assert.equal(await advisory('a'),undefined);
});
test('the first-use witness cannot be stitched from two different file versions',async t=>{
  const {read,save,disk,submit}=fixture(t,{pythonScriptEntries:[entry]});
  await read({limit:1});
  save(dep,change);await read({offset:2});
  save(dep,change.replace('fen','cents'));
  assert.match(await submit(draft,'edit'),/Success/);
  assert.equal(disk(entry),draft);
});
test('active setting accepts a caller-selected shorter window, default setting leaves native reads alone',async t=>{
  const a=fixture(t,{readReceiptChars:8000},large);
  await a.read({limit:2});
  assert.equal(a.record.at(-1).limit,2);
  const b=fixture(t,{},large);
  const page=await b.read();
  assert.equal(b.record.at(-1).limit,undefined);
  assert.ok(page.content[0].text.length>8000);
});

test('shared Python reread: expiry cannot erase a blocked choice',async t=>{
  const {read,writeOther,disk,other,id,notice}=await twoCallers(t);
  await read();
  const now=Date.now;
  try {
    Date.now=()=>now()+24*3600*1000;
    assert.equal(engine.debugState().pending,0);
  } finally {Date.now=now;}
  const retry=await writeOther(next);
  assert.equal(disk(other),draft);
  assert.notEqual(notice(retry),id);
});

test('shared Python reread: patch cannot also replace its evidence',async t=>{
  const {read,call,disk,changed}=await twoCallers(t);
  await read();
  const hunk=(name,old,text)=>'*** Update File: '+name+'\n@@\n'+
    old.trimEnd().split('\n').map(x=>'-'+x+'\n').join('')+
    text.trimEnd().split('\n').map(x=>'+'+x+'\n').join('');
  const input='*** Begin Patch\n'+hunk(entry,draft,next)+
    hunk(dep,changed,changed.replace('fen','cents'))+'*** End Patch';
  const result=await call('apply_patch',{input});
  assert.equal(disk(entry),draft);
  assert.equal(disk(dep),changed);
  assert.match(result.content[0].text,/split_dependency/);
});

test('shared Python reread: a later notice cannot supply an earlier receipt',async t=>{
  const install={};
  const {read,call,disk,submit,save,changed}=await twoCallers(t,install);
  await read();
  const later=changed.replace('fen','cents');
  let delayed=false;
  install.beforeReceipt=async(tool,args)=>{
    if(tool!=='write'||args.path!==entry) return;
    delete install.beforeReceipt;
    assert.equal(disk(entry),next);
    save(dep,later);
    assert.match(await submit(draft),/need_read/);
    await read();
    save(dep,changed);
    delayed=true;
  };
  assert.match(await submit(next),/Success/);
  assert.equal(delayed,true);
  engine.resetState();
  save(dep,later);
  assert.match(await submit(draft),/need_read/);
  assert.equal(disk(entry),next);
});

test('shared Python reread: restart never turns a blocked draft into a fresh caller',async t=>{
  const {read,writeOther,disk,other,id,notice}=await twoCallers(t);
  await read();
  engine.resetState();
  await read();
  const retry=await writeOther(next);
  assert.equal(disk(other),draft);
  assert.notEqual(notice(retry),id);
});
test('shared Python reread: a self-write followed by an unrelated page is not a Read',async t=>{
  const {read,call,submit,disk,changed}=await twoCallers(t);
  await read();
  const latest=changed.replace('fen','cents');
  await call('write',{path:dep,content:latest});
  assert.equal(disk(dep),latest);
  await read({offset:3,limit:1});
  assert.match(await submit(next),/need_read/);
  assert.equal(disk(entry),draft);
});
