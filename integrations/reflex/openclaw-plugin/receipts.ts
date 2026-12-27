/** Recognized file-tool results only. The hook binds identity and file version. */
import * as path from "node:path";
import type {MutationPlan} from "./postimage.mjs";

const MAX_LINES = 2000;
const MAX_BYTES = 51200;
const ADAPTIVE_BYTES = 32 * 1024;
const ADAPTIVE_PAGES = 4; // OpenClaw 2026.12.17, executeReadWithAdaptivePaging

function record(value:any):boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function only(value:any, keys:string[]):boolean {
  return record(value) && Object.keys(value).every(key=>keys.includes(key));
}

export function receiptText(result:any):string|undefined {
  if (!only(result,["content","details","error","isError","status","ok"]) ||
      result.error != null || result.status !== undefined ||
      (result.isError !== undefined && result.isError !== false) ||
      (result.ok !== undefined && result.ok !== true) ||
      !Array.isArray(result.content) || result.content.length !== 1) return;
  const part=result.content[0];
  if (only(part,["type","text"]) && part.type==="text" && typeof part.text==="string") return part.text;
}

export function paginationInt(value:unknown, fallback:number|null):number|null {
  if (value==null) return fallback;
  if (typeof value==="string" && /^\d+$/.test(value.trim())) value=Number(value);
  return typeof value==="number" && Number.isSafeInteger(value) ? value : null;
}

export function readWindow(params:Record<string,unknown>):string|undefined {
  const start=paginationInt(params.offset,1), limit=paginationInt(params.limit,MAX_LINES);
  if (start===null || limit===null || start<1 || limit<1 || paginationInt(params.cursor,0)!==0) return;
  return JSON.stringify([start,params.limit==null ? null : limit]);
}

function lineFooter(end:number,total:number):string {
  const remaining=total-end;
  return "\n\n["+remaining+" more line"+(remaining===1?"":"s")+" in file. Use offset="+(end+1)+" to continue.]";
}

// Limit a native Read *before* dispatch. Hypothetical output is not proof:
// verifiedPage still validates the actual response and its continuation.
// Measure UTF-16 units (the hook boundary), including the host footer. The
// 8,000-unit ceiling also fits the native 32 KiB byte budget for UTF-8.
export function fitReadLimit(source:string,params:Record<string,unknown>,budget:number):number|undefined {
  if (!readWindow(params) || source.includes("\0")) return;
  // With no explicit limit, the entire text fits both adaptive caps here:
  // at most 8,000 lines and fewer than 32 KiB. A selected page may add a footer.
  if (params.limit==null && source.length<=budget) return;
  const start=paginationInt(params.offset,1)!;
  const requested=paginationInt(params.limit,null);
  const text=source.replaceAll("\r\n","\n");
  // Count without allocating an array for every line of a large source file.
  let total=0, begin=0;
  for(let i=text.indexOf("\n");i!==-1;i=text.indexOf("\n",i+1)){
    if(++total===start-1) begin=i+1;
  }
  if (!text.endsWith("\n")) total++;
  if (start>total) return;
  const count=Math.min(total-start+1,requested??total);
  let fit=0, pos=begin;
  for (let n=1;n<=count && n<=MAX_LINES;n++) {
    const end=start+n-1;
    const stop=end===total?text.length:text.indexOf("\n",pos);
    if (stop-begin>budget) break;
    // A short final line may fit once the continuation footer disappears.
    if (end===total || stop-begin+lineFooter(end,total).length<=budget) fit=n;
    pos=stop+1;
  }
  // Never expand a smaller request, issue limit=0, or slice inside a line.
  // A line too long for the hook stays readable, but not a verified page.
  return fit>0 && fit<count ? fit : undefined;
}

// A user-requested line page has a "truncated" marker too. Credit only an
// explicit, fully delivered limit here. Automatic caps have a separate contract.
function exactLinePage(details:any, text:string, body:string, start:number, end:number, total:number):boolean {
  if (!only(details,["kind","content","continuation","truncation"]) ||
      details.kind!=="truncated" || details.content!==body) return false;
  const next=details.continuation, meta=details.truncation;
  const count=end-start+1, bytes=Buffer.byteLength(body);
  const notice=lineFooter(end,total);
  return text===body+notice && only(next,["kind","offset","limit"]) &&
    next.kind==="line" && next.offset===end+1 && next.limit===count &&
    only(meta,["truncated","truncatedBy","totalLines","totalBytes","outputLines","outputBytes",
      "lastLinePartial","firstLineExceedsLimit","maxLines","maxBytes"]) &&
    meta.truncated===true && meta.truncatedBy==="lines" &&
    meta.lastLinePartial===false && meta.firstLineExceedsLimit===false &&
    meta.maxLines===count && meta.totalLines===total && meta.outputLines===count &&
    // OpenClaw 2026.12.17's completeSelectedPage reports the bytes of this selection.
    meta.outputBytes===bytes && meta.totalBytes===bytes && Number.isSafeInteger(meta.maxBytes) &&
    Buffer.byteLength(text)<=meta.maxBytes && meta.maxBytes<=MAX_BYTES;
}

// The native reader can stop at its line or byte budget. Unbounded
// requests can coalesce several line-limited pages into one receipt.
// Credit the delivered prefix, never the requested window or the footer.
// As with line pages, require a known total and reject cursor fragments.
function cappedPage(details:any, text:string, lines:string[], start:number, end:number,
                  total:number, explicit:boolean):[number,number]|undefined {
  if (!only(details,["kind","content","continuation","truncation"]) ||
      details.kind!=="truncated" || typeof details.content!=="string") return;
  const next=details.continuation, meta=details.truncation;
  if (!only(next,["kind","offset","limit"]) || next.kind!=="line" ||
      !only(meta,["truncated","truncatedBy","totalLines","totalBytes","outputLines","outputBytes",
        "lastLinePartial","firstLineExceedsLimit","maxLines","maxBytes"]) ||
      meta.truncated!==true || !["bytes","lines"].includes(meta.truncatedBy) || meta.totalLines!==total ||
      meta.lastLinePartial!==false || meta.firstLineExceedsLimit!==false ||
      meta.maxLines!==MAX_LINES || !Number.isSafeInteger(meta.maxBytes) ||
      meta.maxBytes<=0 || meta.maxBytes>ADAPTIVE_BYTES) return;
  const count=meta.outputLines;
  if (!Number.isSafeInteger(count) || count<1 || count>end-start ||
      next.offset!==start+count || next.limit!==(explicit?end-start+1-count:undefined)) return;
  if (meta.truncatedBy==="lines") {
    // The reported maxLines is for one base page, not the aggregate.
    if (count%MAX_LINES!==0 || count>MAX_LINES*(explicit?1:ADAPTIVE_PAGES)) return;
  } else if (count>=MAX_LINES) return;
  const body=lines.slice(start-1,start-1+count).join("\n");
  const bytes=Buffer.byteLength(body);
  // totalBytes describes the selected range, including its final newline
  // only when the selection reaches EOF. maxBytes excludes notice space.
  const selected=lines.slice(start-1,end===total?lines.length:end).join("\n");
  if (details.content!==body || meta.outputBytes!==bytes || bytes>meta.maxBytes ||
      (meta.truncatedBy==="bytes" && bytes+1+Buffer.byteLength(lines[start-1+count])<=meta.maxBytes) ||
      meta.totalBytes!==Buffer.byteLength(selected)) return;
  const suffix=" for this call. Use offset="+next.offset+
    (explicit?", limit="+next.limit:"")+" to continue.]";
  // OpenClaw 2026.12.17's adaptive text reader uses a 32 KiB transport cap.
  if (text!==body+"\n\n[Read output capped at 32KB"+suffix ||
      Buffer.byteLength(text)>ADAPTIVE_BYTES) return;
  return [start,start+count-1];
}

export function verifiedPage(result:any, params:Record<string,unknown>, source:string,
                             requireLegacyFooter=false):[number,number]|undefined {
  const text=receiptText(result);
  if (text===undefined || !readWindow(params)) return;
  const start=paginationInt(params.offset,1)!, limit=paginationInt(params.limit,MAX_LINES)!;
  const details=result.details;
  if (details==null || only(details,[])) {
    // Preserve existing plain-text adapters, including their trailing empty
    // element and older plural footer. Do not strip metadata from native pages.
    const lines=source.split("\n"), end=Math.min(lines.length,start-1+limit);
    if (start>end || end-start+1>MAX_LINES) return;
    const body=lines.slice(start-1,end).join("\n");
    if (Buffer.byteLength(body)>MAX_BYTES) return;
    const suffix="\n\n["+(lines.length-end)+" more lines in file. Use offset="+(end+1)+" to continue.]";
    if (text===body && (!requireLegacyFooter || end===lines.length)) return [start,end];
    if (end<lines.length && text===body+suffix) return [start,end];
    return;
  }

  // The native reader presents CRLF as LF and retains the final newline on
  // the last page. The hook still checks the digest of the original bytes.
  const normalized=source.replaceAll("\r\n","\n"), lines=normalized.split("\n");
  const total=lines.length-Number(normalized.endsWith("\n"));
  const end=Math.min(total,start-1+limit);
  if (start>end || Buffer.byteLength(text)>MAX_BYTES) return;
  // Without an explicit limit, native totals cover the rest of the file.
  const cap=details.truncation?.truncatedBy;
  if (cap==="bytes" || (cap==="lines" && (params.limit==null || end-start+1>MAX_LINES)))
    return cappedPage(details,text,lines,start,params.limit==null?total:end,total,params.limit!=null);
  // Some native unbounded reads return more than MAX_LINES of very short
  // lines in a single text result. Verify the entire remainder or nothing.
  if (params.limit==null && end<total && total-start+1<=MAX_LINES*ADAPTIVE_PAGES &&
      only(details,["kind","content"]) &&
      details.kind==="text" && details.content===text && text===lines.slice(start-1).join("\n"))
    return [start,total];
  if (end-start+1>MAX_LINES) return;
  const body=lines.slice(start-1,end===total ? lines.length : end).join("\n");
  if (end===total) {
    if (only(details,["kind","content"]) && details.kind==="text" &&
        details.content===body && text===body) return [start,end];
  } else if (params.limit!=null && exactLinePage(details,text,body,start,end,total)) return [start,end];
}

function positiveChange(details:any, created?:boolean):boolean {
  const allowed=["changed","diff","firstChangedLine"];
  if (created!==undefined) allowed.push("created");
  return only(details,allowed) && details.changed===true && details.created===created &&
    (details.diff===undefined || typeof details.diff==="string") &&
    (details.firstChangedLine===undefined ||
      (Number.isSafeInteger(details.firstChangedLine) && details.firstChangedLine>0));
}

function patchReceipt(text:string, details:any, plan:MutationPlan, root:string):boolean {
  const expected=plan.summary;
  if (!expected) return false;
  if (details===undefined) {
    const names=[...plan.expected.keys()].map(f=>path.relative(root,f).split(path.sep).join("/"));
    return text==="Successfully updated "+names.join(", ");
  }
  if (!only(details,["summary"]) || !only(details.summary,["added","modified","deleted"])) return false;
  const lines=["Success. Updated the following files:"];
  for (const [kind,op] of [["added","A"],["modified","M"],["deleted","D"]] as const) {
    const names=details.summary[kind];
    if (!Array.isArray(names) || names.length!==expected[kind].length) return false;
    for (const [i,name] of expected[kind].entries()) {
      if (names[i]!==name || /[\r\n]/.test(name)) return false;
      lines.push(op+" "+name);
    }
  }
  return lines.length>1 && text===lines.join("\n");
}

// Keep receipt recognition separate from validating the planned bytes. Native
// Write counts UTF-8 bytes; workspace-only wrappers can report an absolute path.
export function mutationReceipt(tool:string, params:any, result:any, root:string,
                                plan:MutationPlan):"matched"|"legacy-edit"|undefined {
  const text=receiptText(result);
  if (text===undefined) return;
  const details=result.details;
  if (tool==="apply_patch") return patchReceipt(text,details,plan,root) ? "matched" : undefined;
  const name=params.path ?? params.file_path, file=plan.expected.keys().next().value;
  if (!file || typeof name!=="string" || !name || /[\r\n]/.test(name)) return;
  const paths=details===undefined ? [name] : [name,file];
  // The host reports its workspace spelling, even for a physical absolute input.
  if (details!==undefined && plan.workspaceTarget) paths.push(plan.workspaceTarget);
  if (details!==undefined && !positiveChange(details,plan.created)) return;
  if (tool==="write" && typeof params.content==="string") {
    const bytes=Buffer.byteLength(params.content,"utf8");
    if (paths.some(p=>text==="Successfully wrote "+bytes+" bytes to "+p)) return "matched";
  }
  if (tool==="edit" && plan.editCount &&
      paths.some(p=>text==="Successfully replaced "+plan.editCount+" block(s) in "+p+".")) {
    return details===undefined ? "legacy-edit" : "matched";
  }
}
