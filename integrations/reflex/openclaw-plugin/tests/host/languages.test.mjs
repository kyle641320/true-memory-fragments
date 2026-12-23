// Real hook dispatch and tool results, including the automatic Java re-warm
// performed on a successful peer write. No model or Gateway required.
import {after, test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createJiti} from 'jiti';

const host=process.env.TMF_OPENCLAW_ROOT;
assert.ok(host && path.isAbsolute(host));
assert.equal(JSON.parse(fs.readFileSync(path.join(host,'package.json'),'utf8')).version,'2026.12.17');
const sandbox=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-lang-')));
after(()=>fs.rmSync(sandbox,{recursive:true,force:true}));
Object.assign(process.env,{HOME:sandbox,OPENCLAW_STATE_DIR:path.join(sandbox,'state'),
  OPENCLAW_CONFIG_PATH:path.join(sandbox,'not-configured.json')});
delete process.env.TMF_MODEL_COMMAND;
const chunk=name=>import(pathToFileURL(path.join(host,'dist',name+'.mjs')).href);
const {t:createTools}=await chunk('core-coding-tools-EKo-PFuA');
const {o:initHooks}=await chunk('hook-runner-global-DcL0_mi5');
const {t:dispatchAfter}=await chunk('hook-helpers-S0nQEMXK');
const {s:wrapBefore}=await chunk('agent-tools.before-tool-call.wrapper-MFCT6lsk');
const {t:emptyRegistry}=await chunk('registry-empty-zFwjoaX9');
const tmf=createJiti(import.meta.url,{fsCache:false})('../../index.ts');
const root=fileURLToPath(new URL('../../../../../',import.meta.url));
const python=process.env.PYTHON || 'python3';

for (const java of [false,true]) {
  test((java?'Java':'Python')+': peer write and read cannot stand in for a consumer reread',async t=>{
    const cwd=fs.mkdtempSync(path.join(sandbox,'repo-'));
    const save=(name,body)=>fs.writeFileSync(path.join(cwd,name),body);
    const disk=name=>fs.readFileSync(path.join(cwd,name),'utf8');
    const run=(exe,...args)=>execFileSync(exe,args,{cwd,stdio:'pipe',env:{...process.env,TMF_WORKTREE:root,PYTHONPATH:root}});
    run('git','init','-q');
    delete process.env.TMF_JAVA_CLASSPATH;
    if (java) {
      fs.mkdirSync(path.join(cwd,'api'));
      process.env.TMF_JAVA_CLASSPATH='classes';
    }
    const dep=java?'api/Price.java':'price.py', target=java?'Client.java':'cart.py';
    const source=java?'package api;\npublic class Price {\n public static int rate(){return 12;}\n}\n':'def rate():\n    return 12\n';
    const changed=java?source.replace('12;}','1200;}\n public static int cents(){return 1200;}'):source.replace('12','1200');
    const initial=java?'class Client { int total(){return api.Price.rate();} }\n':'from price import rate\n\ndef total():\n    return rate()\n';
    const stale=initial.replace('rate()', 'rate()+1');
    const fixed=stale.replace('rate()+1', java?'cents()/100+1 /* 分 */':'rate() // 100 + 1  # 分');
    save(dep,source);
    if (java) run('javac','-g','-d','classes',dep);
    run(python,path.join(root,'integrations/reflex/scripts/local_warm.py'),cwd,dep,'--state-root',path.join(cwd,'.tmf'));

    tmf.resetState();
    t.after(()=>{tmf.resetState(); delete process.env.TMF_JAVA_CLASSPATH;});
    const registry=emptyRegistry(), confirmations=[];
    tmf.default.register({
      pluginConfig:{enabled:true,mode:'block',python,repos:[{repoRoot:cwd}]},
      config:{},runtime:{agent:{resolveAgentWorkspaceDir:()=>cwd}},
      logger:{debug:line=>confirmations.push(line)},
      on:(hookName,handler)=>registry.typedHooks.push({hookName,handler,priority:100,pluginId:'tmf-reflex'}),
    });
    initHooks(registry);
    const tools=createTools({codingRoot:cwd,containmentRoot:cwd,strictWorkspaceRoot:true,
      includeBaseCodingTools:true,shellTools:'disabled',workspaceOnly:true,config:{}});
    let sequence=0;
    async function call(who,toolName,params) {
      const toolCallId='call-'+(++sequence);
      const ctx={agentId:'fixture',workspaceDir:cwd,config:{},sessionKey:cwd+who,sessionId:who+'-id',runId:'run-'+sequence};
      const tool=wrapBefore(tools.find(x=>x.name===toolName),ctx,{emitDiagnostics:false});
      const startedAt=Date.now();
      const result=await tool.execute(toolCallId,params);
      await dispatchAfter({...ctx,toolName,toolCallId,startedAt,startArgs:params,result});
      return result.content[0].text;
    }
    const read=(who,opts={})=>call(who,'read',{path:dep,...opts});
    const write=content=>call('a','write',{path:target,content});
    assert.equal(await read('a'),source);
    assert.match(await write(initial),/Successfully wrote/);
    assert.equal(disk(target),initial);
    assert.match(await call('b','write',{path:dep,content:changed}),/Successfully wrote/);
    if (java) run('javac','-g','-d','classes',dep);
    assert.equal(await read('b'),changed);
    assert.match(await write(stale),/need_read/);
    assert.equal(disk(target),initial);
    if (java) {
      // Only the sibling is covered. The peer's full read cannot fill this gap.
      assert.match(await read('a',{offset:4,limit:1}),/int cents/);
      assert.match(await write(stale),/need_read/);
      assert.equal(disk(target),initial);
      assert.match(await read('a',{offset:3,limit:1}),/int rate/);
    } else {
      assert.equal(await read('a'),changed);
    }
    assert.match(await write(stale),/stale_retry/);
    assert.equal(disk(target),initial);
    if (java) {
      assert.match(await write(stale.replace('+1','+2')),/unchanged_java_use/);
      assert.match(await write(fixed),/need_read/);
      assert.equal(disk(target),initial);
      assert.equal(await read('a'),changed);
    }
    assert.match(await write(fixed),/Successfully wrote/);
    assert.equal(disk(target),fixed);
    assert.deepEqual(tmf.debugState(),{pending:0,reads:0,mutations:0});
    assert.equal(confirmations.filter(line=>line.includes('cleared 1 pending')).length,1);
    if (java) {
      save('Check.java','class Check {public static void main(String[] args){if(new Client().total()!=13)throw new AssertionError();}}\n');
      run('javac','-g','-cp','classes','-d','classes',target,'Check.java');
      run('java','-cp','classes','Check');
    } else {
      run(python,'-B','-c','import cart; assert cart.total()==13');
    }
  });
}
