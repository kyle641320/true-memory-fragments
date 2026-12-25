const test=require('node:test');
const assert=require('node:assert/strict');
const {verifiedPage}=require('jiti').createJiti(__filename,{fsCache:false})('../receipts.ts');

// OpenClaw 2026.12.17 native UTF-8 byte cap. Neither the continuation
// nor the human-readable footer is evidence for the unreturned lines.
const source='def rate():\n    return 12  # cost: A\n'+Array.from({length:1000},(_,i)=>
  '# '+String(i).padStart(4,'0')+' 0123456789012345678901234567890123456\n').join('');
const params={offset:1,limit:1250};
function page() {
  const body=source.split('\n').slice(0,727).join('\n');
  const footer='\n\n[Read output capped at 32KB for this call. Use offset=728, limit=275 to continue.]';
  return {content:[{type:'text',text:body+footer}],details:{kind:'truncated',content:body,
    continuation:{kind:'line',offset:728,limit:275},
    truncation:{truncated:true,truncatedBy:'bytes',outputLines:727,outputBytes:32661,
      lastLinePartial:false,firstLineExceedsLimit:false,maxLines:2000,maxBytes:32674,
      totalLines:1002,totalBytes:45037}}};
}
test('native byte cap verifies only the exact delivered lines',()=>{
  assert.deepEqual(verifiedPage(page(),params,source),[1,727]);
  assert.deepEqual(verifiedPage(page(),{offset:'1',limit:'1250'},source.replaceAll('\n','\r\n')),[1,727]);
});
test('native byte cap rejects incomplete evidence, cursors, drift and mismatched windows',()=>{
  for (const change of [
    r=>r.isError=true,r=>r.content[0].text+='!',r=>r.details.content+='!',
    r=>r.details.continuation.kind='cursor',r=>r.details.continuation.offset++,
    r=>r.details.continuation.limit--,r=>r.details.continuation.cursor=1,
    r=>r.details.kind='text',r=>r.details.unrecognized=true,
    r=>delete r.details.truncation.totalBytes,r=>delete r.details.truncation.totalLines,
    r=>r.details.truncation.outputLines=0,r=>r.details.truncation.outputLines++,
    r=>r.details.truncation.outputBytes--,r=>r.details.truncation.totalBytes++,
    r=>r.details.truncation.totalLines--,r=>r.details.truncation.truncatedBy='lines',
    r=>r.details.truncation.firstLineExceedsLimit=true,r=>r.details.truncation.lastLinePartial=true,
    r=>r.details.truncation.maxLines--,r=>r.details.truncation.maxBytes=1024,
    r=>r.details.truncation.maxBytes=51201,r=>r.details.truncation.truncated=false,
    r=>r.details.truncation.extra=1,
  ]) {
    const r=page();change(r);
    assert.equal(verifiedPage(r,params,source),undefined,String(change));
  }
  for(const p of [{offset:2,limit:1250},{limit:727},{limit:900},{cursor:3},{}])
    assert.equal(verifiedPage(page(),p,source),undefined);
  assert.equal(verifiedPage(page(),params,source.replace('12','13')),undefined);
});
test('native unbounded read with many short lines needs exact remaining text, not a prefix',()=>{
  const text='x\n'.repeat(3000);
  const native=body=>({content:[{type:'text',text:body}],details:{kind:'text',content:body}});
  assert.deepEqual(verifiedPage(native(text),{},text),[1,3000]);
  assert.deepEqual(verifiedPage(native(text.slice(4)),{offset:3},text),[3,3000]);
  assert.equal(verifiedPage(native(text),{limit:2000},text),undefined);
  assert.equal(verifiedPage(native(text.slice(0,4000)),{},text),undefined);
  assert.equal(verifiedPage({content:native(text).content},{},text),undefined);
});
test('native automatic line caps require exact selected bytes, visible lines and a consistent continuation',()=>{
  const data='x\n'.repeat(17500);
  function capped(explicit) {
    const count=explicit?2000:8000,offset=count+1;
    const body=data.slice(0,count*2-1);
    const more=explicit?', limit=15500':'';
    return {content:[{type:'text',text:body+'\n\n[Read output capped at 32KB for this call. Use offset='+offset+more+' to continue.]'}],
      details:{kind:'truncated',content:body,
        continuation:{kind:'line',offset,...(explicit?{limit:15500}:{})},
        truncation:{truncated:true,truncatedBy:'lines',totalBytes:35000,totalLines:17500,
          outputLines:count,outputBytes:body.length,firstLineExceedsLimit:false,
          lastLinePartial:false,maxLines:2000,maxBytes:explicit?32674:32687}}};
  }
  for(const explicit of [true,false]) {
    const options=explicit?{limit:22000}:{};
    assert.deepEqual(verifiedPage(capped(explicit),options,data),[1,explicit?2000:8000]);
    assert.equal(verifiedPage(capped(explicit),{limit:1750},data),undefined);
    for(const change of [
      r=>r.content[0].text='[omitted]', r=>r.details.content+='x',
      r=>r.details.truncation.truncatedBy='bytes', r=>r.details.truncation.outputLines--,
      r=>r.details.truncation.maxLines=8000,r=>r.details.truncation.outputBytes--,
      r=>r.details.truncation.totalBytes--,r=>delete r.details.truncation.totalLines,
      r=>r.details.truncation.lastLinePartial=true,r=>r.details.continuation.offset++,
      r=>r.details.continuation.kind='cursor',r=>r.details.continuation.limit=10]) {
      const r=capped(explicit);change(r);
      assert.equal(verifiedPage(r,options,data),undefined,String(change));
    }
  }
});
