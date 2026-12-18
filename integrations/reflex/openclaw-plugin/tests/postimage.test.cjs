const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const sha = value => createHash('sha256').update(value).digest('hex');
const patch = lines => ['*** Begin Patch',...lines,'*** End Patch'].join('\n');
async function fixture(t, text) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tmf-postimage-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'code.txt'); fs.writeFileSync(file,text);
  const {projectedDraft}=await import('../postimage.mjs');
  return {root,file,project:(tool,params,target=file)=>projectedDraft(tool,params,root,root,target)};
}
test('the same target bytes have one identity across edit ranges, native patches, and writes',async t=>{
  const {file,project}=await fixture(t,'header\na = 1\nb = 2\n');
  const changed='header\na = 3\nb = 2\n';
  const operations=[['edit',{oldText:'a = 1',newText:'a = 3'}],['edit',{edits:[{oldText:'header\na = 1\nb = 2',newText:changed.trimEnd()}]}],['apply_patch',{input:patch(['*** Update File: code.txt','@@','-a = 1','+a = 3'])}],['write',{content:changed}]];
  for (const [tool,args] of operations) assert.equal(project(tool,args),sha(changed));
  assert.notEqual(project('write',{content:changed+' '}),sha(changed));
  fs.appendFileSync(file,'extra\n'); assert.equal(project(...operations[0]),sha(changed+'extra\n'));
});
test('both native update operations preserve BOM and CRLF',async t=>{
  const {project}=await fixture(t,'\uFEFFfirst\r\nsecond\r\n');const expected=sha('\uFEFFthird\r\nsecond\r\n');
  assert.equal(project('edit',{oldText:'first',newText:'third'}),expected);
  assert.equal(project('apply_patch',{input:patch(['*** Update File: code.txt','@@','-first','+third'])}),expected);
});
test('disjoint native edits share one pre-edit snapshot',async t=>{
  const {project}=await fixture(t,'a b');assert.equal(project('edit',{edits:[{oldText:'a',newText:'b'},{oldText:'b',newText:'c'}]}),sha('b c'));
  assert.equal(project('edit',{oldText:'no match',newText:'new'}),undefined);
});
test('a multi-file patch tracks each target, moves, deletion and empty files independently',async t=>{
  const {root,project}=await fixture(t,'first\n'); const args={input:patch(['*** Update File: code.txt','*** Move to: moved.txt','@@','-first','+second','*** Add File: empty.txt'])};
  assert.equal(project('apply_patch',args),'absent');assert.equal(project('apply_patch',args,path.join(root,'moved.txt')),sha('second\n'));
  assert.equal(project('apply_patch',args,path.join(root,'empty.txt')),sha(''));assert.equal(project('apply_patch',args,path.join(root,'other.txt')),undefined);
});
