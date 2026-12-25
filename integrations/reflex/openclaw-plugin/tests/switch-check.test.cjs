const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {inspect} = require('../switch-check.cjs');

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'switch-test-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'.tmf');
  function put(kind,value) {
    const dir=path.join(root,kind,'a'.repeat(64));
    fs.mkdirSync(dir,{recursive:true});
    const file=path.join(dir,'b'.repeat(64));
    fs.writeFileSync(file,value);
    return file;
  }
  return {root,put};
}
test('switch: legacy format is not silently upgraded or re-hashed', t=>{
  const {root,put}=fixture(t);
  const edge={path:'a.py',qualname:'A.f',use:'a'.repeat(64),digest:'d'.repeat(64)};
  const raw=JSON.stringify([edge]);
  const file=put('python-observed',raw);
  assert.equal(inspect(root,'from-rc10').counts.pythonLegacy,1);
  assert.equal(inspect(root,'from-rc10').status,'no_known_format_conflict');
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  put('python-observed',JSON.stringify([{...edge,basis:'source-v1'}]));
  assert.deepEqual(inspect(root,'to-rc10').issues,['rc10_cannot_check_source_v1']);
  assert.equal(inspect(root,'from-rc10').counts.pythonSource,1);
  put('python-observed',JSON.stringify([{...edge,basis:'future'}]));
  assert.equal(inspect(root,'from-rc10').status,'stop');
});
test('switch: unfinished work and opaque script records', t=>{
  const {root,put}=fixture(t);
  put('script-observed','a'.repeat(40));
  assert.equal(inspect(root,'to-rc10').status,'stop');
  assert.equal(inspect(root,'from-rc10').status,'no_known_format_conflict');
  put('work-basis',JSON.stringify([['settings.json','b'.repeat(40)]]));
  assert.equal(inspect(root,'from-rc10').status,'stop');
  assert.equal(inspect(root,'to-rc10').issues.length,2);
  assert.doesNotMatch(JSON.stringify(inspect(root,'to-rc10')),/settings/);
});
test('switch: unknown, incomplete or linked state is not a clean result',t=>{
  const {root,put}=fixture(t);
  const check=()=>assert.equal(inspect(root,'from-rc10').status,'stop');
  check(); assert.ok(!fs.existsSync(root));
  fs.mkdirSync(root); check();
  const file=put('python-observed','{'); check();
  fs.renameSync(file,path.join(root,'record'));
  fs.symlinkSync(path.join(root,'record'),file);check();
  assert.throws(()=>inspect(root,'legacy'));
});
test('switch: absence markers require a compatible checker',t=>{
  const {root,put}=fixture(t);
  put('script-absence','f'.repeat(64));
  assert.equal(inspect(root,'to-active').status,'no_known_format_conflict');
  assert.equal(inspect(root,'to-rc10').status,'stop');
  put('script-absence','broken');
  assert.equal(inspect(root,'to-prepare').status,'stop');
});

test('switch: stock rc11 cannot guarantee rc12 coverage',t=>{
  const {root,put}=fixture(t);
  put('script-observed','a'.repeat(40));
  assert.equal(inspect(root,'to-rc11').status,'stop');
  put('script-absence','f'.repeat(64));
  assert.ok(inspect(root,'to-rc11').issues.includes('rc11_cannot_check_missing_imports'));
  assert.equal(inspect(root,'to-prepare').status,'no_known_format_conflict');
});

test('switch: only dictionary-aware builds can recheck a saved dictionary edge', t=>{
  const {root,put}=fixture(t);
  const edge={path:'codes.py',qualname:'<dict>.LABELS',use:'a'.repeat(64),digest:'d'.repeat(64),basis:'source-v1'};
  const raw=JSON.stringify([edge]);
  const file=put('python-observed',raw);
  for(const direction of ['to-active','to-prepare'])
    assert.equal(inspect(root,direction).status,'no_known_format_conflict');
  for(const direction of ['to-rc12','to-rc11','to-rc10']){
    const result=inspect(root,direction);
    assert.equal(result.status,'stop');
    assert.ok(result.issues.includes(direction.slice(3)+'_cannot_check_imported_dicts'));
  }
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  put('python-observed',JSON.stringify([{...edge,qualname:'Bucket.__len__'}]));
  assert.equal(inspect(root,'to-rc12').status,'no_known_format_conflict');
});
