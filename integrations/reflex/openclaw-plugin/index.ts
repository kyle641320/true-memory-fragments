/** TMF reflex integration for OpenClaw. No gateway configuration is modified here. */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

import {isScript,rememberScript,pythonEdges,type PythonEdge,staleScripts} from "./script-dependencies.ts";
import {patchTargets, projectedContent, projectedDraft} from "./postimage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const integrationRoot = path.resolve(here, "..");
const touchTools = new Set(["read", "edit", "write", "apply_patch"]);
const mutationTools = new Set(["edit", "write", "apply_patch"]);
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_REASON = 1800;

export interface RepoConfig { repoRoot: string; stateRoot?: string; }
export interface PluginConfig { enabled?: boolean; mode?: "block"|"approval"; python?: string; tmfRoot?: string; repos?: RepoConfig[]; pendingTtlMs?: number; }
interface HookContext { sessionKey?: string; sessionId?: string; runId?: string; toolCallId?: string; }
interface StalePath { path: string; implicit?: PythonEdge & {current:string|null}; qualname?: string; current_source_blob: string|null; anchor?: {line_start?: number|null; line_end?: number|null; reliable?: boolean}; }
interface Collision { schema_version: string; collision_id: string; canonical_repo_root: string; canonical_state_root: string; blocked_action_fingerprint: string; blocked_tool: string; blocked_target_path: string; stale_paths: StalePath[]; java_uses?: string[][]; recovery_commands?: string[]; reason?: string; session_identity?: string; run_identity?: string|null; }
interface Pending { generation: symbol; ttlMs: number; collision: Collision; session: string; cleanupKey?: string; repoKey: string; createdAt: number; expiresAt: number; notices: number; observed: Set<string>; pages: Map<string, [number, number][]>; blockedDrafts:Set<string>; sourceChanged: boolean; }
interface ReadCandidate { pendingKey: string; generation: symbol; paths: string[]; blobs: Map<string,string>; params: Record<string,unknown>; file: string; }
interface MutationCandidate { pendingKey: string; generation: symbol; fingerprint: string; }

const pending = new Map<string, Pending>();
const reads = new Map<string, ReadCandidate[]>();
const mutations = new Map<string, MutationCandidate>();
// No eviction: late public receipts have no invocation-instance token. This
// registry survives cleanup/reset but NOT module/process replacement.
export const RECEIPT_IDENTITY_CAPACITY = 4096;
const MAX_IDENTITY_LENGTH = 256;
const identities = new Map<string, { tool: string; tainted: boolean }>();

function inside(candidate: string, root: string): boolean {
  const c = path.resolve(candidate), r = path.resolve(root);
  return c === r || c.startsWith(r + path.sep);
}
function canonicalPath(value:string):string {
  const expanded=value==="~"?os.homedir():value.startsWith("~/")?path.join(os.homedir(),value.slice(2)):value;
  let parent=path.resolve(expanded); const tail:string[]=[];
  while(!fs.existsSync(parent) && path.dirname(parent)!==parent) { tail.unshift(path.basename(parent)); parent=path.dirname(parent); }
  return path.join(fs.realpathSync(parent),...tail);
}
function canonicalRepo(repo: RepoConfig): Required<RepoConfig> {
  const stateRoot=canonicalPath(repo.stateRoot || path.join(repo.repoRoot, ".tmf"));
  if (path.basename(stateRoot)!==".tmf") throw new Error("TMF state_root_error: stateRoot must resolve to a directory named .tmf");
  return {repoRoot: canonicalPath(repo.repoRoot), stateRoot};
}
export function resolveFile(params: Record<string, unknown>, cwd: string): string | undefined {
  const value = params.file_path || params.path || params.file || params.filePath || params.filepath;
  if (typeof value !== "string" || !value) return undefined;
  return path.resolve(cwd, value);
}
// Native apply_patch carries its target paths in the operation headers.
function patchEvents(event:any):any[] {
  if (String(event.toolName||"").toLowerCase()!=="apply_patch") return [event];
  let targets:string[];
  try { targets=patchTargets(event.params||{}); } catch { return [event]; }
  return targets.length ? targets.map(file=>({...event,params:{...event.params,file_path:file}})) : [event];
}
function scopedPatch(item:any,event:any,ctx:HookContext,index:number,count:number) {
  if (count===1 || !callKey(ctx,event)) return {item,ctx};
  const id=JSON.stringify([ctx.toolCallId||event.toolCallId,index]);
  return {item:{...item,toolCallId:id},ctx:{...ctx,toolCallId:id}};
}
export function route(file: string, repos: RepoConfig[]): RepoConfig | undefined {
  const matches = repos.map(canonicalRepo).filter((r) => inside(file, r.repoRoot));
  return matches.length === 1 ? matches[0] : undefined;
}
function sessionIdentity(ctx: HookContext, event?: any): string | undefined {
  const value=ctx.sessionKey || ctx.sessionId || ctx.runId || event?.runId;
  return value ? String(value) : undefined;
}
function repoKey(repo: RepoConfig): string { const r=canonicalRepo(repo); return `${r.repoRoot}\0${r.stateRoot}`; }
function pendingKey(session: string, repo: RepoConfig, file: string): string { return JSON.stringify([session,repoKey(repo),path.resolve(file)]); }
function callKey(ctx: HookContext, event: any): string | undefined {
  const values: Record<string,string> = {};
  for (const field of ["sessionKey", "sessionId", "runId", "toolCallId"] as const) {
    const a=ctx[field], b=event?.[field];
    for (const v of [a,b]) if (v!==undefined && (typeof v!=="string" || !v.trim() || v.length>MAX_IDENTITY_LENGTH)) return undefined;
    if (a!==undefined && b!==undefined && a!==b) return undefined;
    if (a!==undefined || b!==undefined) values[field]=(a??b)!;
  }
  const session=values.sessionKey || values.sessionId;
  return session && values.runId && values.toolCallId ? JSON.stringify([session,values.runId,values.toolCallId]) : undefined;
}
function reserveIdentity(key:string|undefined, tool:string): string|undefined {
  if (!key) return "identity_missing_or_mismatched";
  const prior=identities.get(key);
  if (prior) {
    prior.tainted=true;
    reads.delete(key); mutations.delete(key);
    return "identity_reused";
  }
  if (identities.size>=RECEIPT_IDENTITY_CAPACITY) return "identity_capacity";
  identities.set(key,{tool,tainted:false});
  return undefined;
}
function identityBlock(code:string):any {
  // Ambiguous identity is not safely overridable with approval.
  return {block:true,blockReason:`TMF dual gate [${code}]: receipt identity unavailable; use unique session/run/tool-call IDs. Registry exhaustion requires a quiescent isolated lifecycle, not TTL retry.`};
}
function expire(now=Date.now()): void {
  for (const [key,value] of pending) if (value.expiresAt <= now && !value.collision.java_uses?.length) pending.delete(key);
  for (const [key,candidates] of reads) {
    const live=candidates.filter(c=>pending.get(c.pendingKey)?.generation===c.generation);
    if (!live.length) reads.delete(key);
    else if (live.length!==candidates.length) reads.set(key,live);
  }
  for (const [key,value] of mutations) if (pending.get(value.pendingKey)?.generation!==value.generation) mutations.delete(key);
}
function blobSha(file: string): string|null {
  try { const data=fs.readFileSync(file); return crypto.createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex"); }
  catch { return null; }
}
function parseDecision(proc: ReturnType<typeof spawnSync>): any|undefined {
  const raw = proc.status === 2 ? proc.stderr : proc.stdout;
  if (typeof raw !== "string") return undefined;
  const line=raw.trim().split("\n").at(-1); if (!line) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}
function checkSource(event:any,cwd:string,config:PluginConfig,repo:RepoConfig,session:string): {status:number|null; decision:any|undefined} {
  const input=event.params||{}, tool=String(event.toolName||"").toLowerCase(), file=resolveFile(input,cwd);
  const {repoRoot:root,stateRoot:state}=canonicalRepo(repo);
  let projected:string|null|undefined;
  if(file && mutationTools.has(tool) && (isScript(file) || (file.endsWith(".py") && tool!=="write"))) {
    try {projected=projectedContent(tool,input,root,cwd,file);} catch { /* no proven postimage */ }
    if(isScript(file)) {
      if(projected===undefined) return {status:1,decision:undefined};
      const rel=path.relative(root,file).split(path.sep).join("/");
      try {
        const paths=projected===null ? [] : staleScripts(root,state,session,file,projected);
        if(paths.length) {
          const fingerprint=actionFingerprint(tool,input,rel);
          const collision:Collision={schema_version:"tmf.reflex.collision.v1",collision_id:fingerprint,
            canonical_repo_root:root,canonical_state_root:state,blocked_action_fingerprint:fingerprint,
            blocked_tool:tool,blocked_target_path:rel,stale_paths:paths};
          return {status:2,decision:collision};
        }
        // The Python hook has no script claims and emits no decision for CJS/ESM.
        return {status:0,decision:{decision:"allow"}};
      } catch {return {status:1,decision:undefined};}
    }
  }
  const observations=file?.endsWith(".py") && mutationTools.has(tool)
    ? pythonEdges(state,session,path.relative(root,file).split(path.sep).join("/")) : [];
  const payload=JSON.stringify({tool_name:tool,tool_input:input,cwd,python_observations:observations,
    projected_source:file?.endsWith(".py") ? projected : undefined});
  const env:NodeJS.ProcessEnv={...process.env,TMF_WORKTREE:config.tmfRoot||path.resolve(integrationRoot,"../.."),TMF_STATE_ROOT:canonicalRepo(repo).stateRoot,TMF_REFLEX_NODE:process.execPath};
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot,"hooks","pre_tool_use.py")],{input:payload,encoding:"utf8",env});
  const decision=parseDecision(proc);
  if (observations.length && !((proc.status===0 && decision?.decision==="allow" && decision.schema_version==="tmf.reflex.decision.v1" && decision.reason_code!=="not_warmed")
      || (proc.status===2 && decision?.schema_version==="tmf.reflex.collision.v1")))
    return {status:proc.status,decision:{decision:"engine_error"}};
  return {status:proc.status,decision};
}
function block(config:PluginConfig, code:string, pendingValue?:Pending): any {
  const n=pendingValue ? ++pendingValue.notices : 1;
  const paths=pendingValue?.collision.stale_paths.map(x=>`${x.path}${x.qualname?`::${x.qualname}`:""}`).join(", ")||"current source";
  const command=pendingValue?.collision.recovery_commands?.[0];
  const detail:Record<string,string>={
    need_warm:`TMF dual gate [need_warm]: locally warm the exact stale source (${paths})${command?` with: ${command}`:""}.`,
    need_read:`TMF dual gate [need_read]: warm is current; now successfully Read the exact stale source and cover its anchor (${paths}).`,
    draft_unverified:"TMF dual gate [draft_unverified]: could not determine the resulting target content. Submit an applicable edit against the current file.",
    stale_retry:`TMF dual gate [stale_retry]: the target file would have the same content as a blocked draft. Read current source and submit a corrected retry.`,
    unchanged_java_use:"TMF [unchanged_java_use]: The proposed edit still contains a recorded use of the changed dependency on the affected call path. Reconsider that use before retrying.",
    source_changed:`TMF dual gate [source_changed]: source changed again after the collision/read; re-warm and Read the current exact source.`,
    missing:`TMF dual gate [missing]: a required source is missing or renamed. No rename is guessed; rediscover explicitly and re-establish TMF state.`,
    engine_error:`TMF dual gate [engine_error]: freshness could not be verified; retry later or inspect TMF state.`,
  };
  if (pendingValue && ["need_warm", "need_read", "source_changed"].includes(code) &&
      pendingValue.collision.stale_paths.every(item=>supportsReadRecovery(item.path))) {
    const required=pendingValue.collision.stale_paths.filter(item=>!pendingValue.observed.has(item.path));
    const descriptions=(required.length ? required : pendingValue.collision.stale_paths).map(item=>{
      const anchor=item.anchor;
      const lines=anchor?.reliable ? " lines "+anchor.line_start+"-"+anchor.line_end : " (read the complete file, in pages if needed)";
      return item.path+(item.qualname ? "::"+item.qualname : "")+lines+
          (item.implicit?.resource ? " (selected data changed: "+item.implicit.resource+")" : "");
    });
    detail[code]="TMF [need_read]: Read the current source with the Read tool: "+descriptions.join(", ")+". Return the indicated lines, then submit a revised edit.";
  }
  const reason=`${detail[code]||`TMF dual gate [${code}] blocked.`} (notice ${Math.min(n,3)}/3; repeated detail is bounded)`.slice(0,MAX_REASON);
  return config.mode==="approval"?{requireApproval:{reason}}:{block:true,blockReason:reason};
}
function inspectPython(config:PluginConfig,request:object) {
  const proc=spawnSync(config.python||"python3",["-E","-s","-B",path.join(integrationRoot,"scripts/implicit_dependencies.py")],
    {input:JSON.stringify(request),encoding:"utf8",timeout:5000});
  return proc.status===0 ? JSON.parse(proc.stdout) : undefined;
}
function resourceDigest(root:string,rel:string):string|null {
  const file=path.resolve(root,rel);
  try {
    if (!inside(file,root) || fs.realpathSync(file)!==file) return null;
    const info=fs.statSync(file);
    if (info.isFile() && info.size<=4*1024*1024)
      return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch { /* unavailable */ }
  return null;
}
function sameRequiredBlobs(value:Pending): "same"|"changed"|"missing" {
  for (const item of value.collision.stale_paths) {
    const current=blobSha(path.join(value.collision.canonical_repo_root,item.path));
    if (!current) return "missing";
    if (current!==item.current_source_blob) return "changed";
    const edge=item.implicit;
    if (edge?.resource) {
      const now=resourceDigest(value.collision.canonical_repo_root,edge.resource);
      if (!now) return "missing";
      if (now!==edge.current) return "changed";
    }
  }
  return "same";
}
function rearmSource(value:Pending): void {
  // A source rearm is a new authority epoch even if target/collision/blob recur.
  value.generation=Symbol("pending-generation");
  for (const item of value.collision.stale_paths) {
    const latest=blobSha(path.join(value.collision.canonical_repo_root,item.path));
    if (item.implicit?.resource) item.implicit.current=resourceDigest(value.collision.canonical_repo_root,item.implicit.resource);
    else if (item.implicit && latest!==item.current_source_blob) item.implicit.current=null;
    if (supportsReadRecovery(item.path) && latest!==item.current_source_blob) item.anchor={reliable:false};
    item.current_source_blob=latest;
  }
  // Re-observe the new version while retaining the original blocked call sites.
  value.sourceChanged=true;
  value.observed.clear();
  value.pages.clear();
  value.notices=0;
  value.createdAt=Date.now();
  value.expiresAt=value.createdAt+value.ttlMs;
  expire(); // discard both Read and mutation authority from the superseded epoch
}
function paginationInt(value:unknown, fallback:number|null):number|null {
  if (value==null) return fallback;
  if (typeof value==="number" && Number.isSafeInteger(value)) return value;
  if (typeof value==="string" && /^\d+$/.test(value.trim())) return Number(value);
  return null;
}
function coversAnchor(params:Record<string,unknown>, item:StalePath, totalLines?:number):boolean {
  const start=paginationInt(params.offset,1);
  const limit=paginationInt(params.limit,null);
  if (start==null || start<1) return false;
  if (item.anchor?.reliable && (!Number.isSafeInteger(item.anchor.line_start) || !Number.isSafeInteger(item.anchor.line_end) || item.anchor.line_start!<1 || item.anchor.line_end!<item.anchor.line_start!)) return false;
  if (!item.anchor?.reliable || !Number.isInteger(item.anchor.line_start) || !Number.isInteger(item.anchor.line_end)) {
    // Some parser bindings do not carry line anchors. In that case require a
    // demonstrable whole-file Read: start at line 1 and either omit the limit
    // or request at least the current file's complete line count.
    if (start!==1) return false;
    if (params.limit==null) return true;
    return limit!=null && limit>0 && totalLines!=null && limit>=totalLines;
  }
  // OpenClaw may normalize pagination fields to decimal strings between the
  // model tool call and plugin lifecycle event. Treat those exactly like the
  // numeric Read API while rejecting fractions, negatives, and junk.
  if (params.limit==null) return start<=item.anchor.line_start!;
  if (limit==null || limit<=0) return false;
  return start<=item.anchor.line_start! && start+limit-1>=item.anchor.line_end!;
}
/** Supported: OpenClaw single text-block Read, exact offset/limit slice, optionally
 * its user-limit continuation notice. No custom probe metadata is trusted.
 * Truncated/adaptive/sanitized/unknown shapes fail closed; use an explicit narrow
 * offset/limit Read covering the anchor to recover. No substring source search. */
export function actualReadCovers(result:any, params:Record<string,unknown>, item:StalePath, source:string):boolean {
  if (!result || result.isError || result.error || !Array.isArray(result.content) || result.content.length!==1) return false;
  if (result.details != null && (typeof result.details!=="object" || Object.keys(result.details).length>0)) return false;
  const block=result.content[0];
  if(block?.type!=="text" || typeof block.text!=="string") return false;
  const start=paginationInt(params.offset,1), limit=paginationInt(params.limit,null);
  if(start==null || start<1 || (params.limit!=null && (limit==null || limit<1))) return false;
  const lines=source.split("\n");
  if(start>lines.length) return false;
  const end=limit==null?lines.length:Math.min(lines.length,start-1+limit);
  const selected=lines.slice(start-1,end).join("\n");
  // Built-in base Read caps at 2000 lines/51200 bytes. Refuse larger receipts,
  // including adaptive concatenation, even if they resemble complete source.
  if(end-start+1>2000 || Buffer.byteLength(selected,"utf8")>51200) return false;
  const expected=end<lines.length ? `${selected}\n\n[${lines.length-end} more lines in file. Use offset=${end+1} to continue.]` : selected;
  if(block.text!==expected) return false;
  const total=source.length===0?0:lines.length-(source.endsWith("\n")?1:0);
  return coversAnchor({offset:start,limit:end-start+1},item,total);
}
function actionFingerprint(toolName:string,params:Record<string,unknown>,rel:string):string {
  const stable=(v:any):string=>Array.isArray(v)?`[${v.map(stable).join(",")}]`:v&&typeof v==="object"?`{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`:JSON.stringify(v);
  return crypto.createHash("sha256").update(stable({tool_name:toolName,path:rel,input:params})).digest("hex");
}
function dependencyMatch(value:Pending,tool:string,file:string|undefined):boolean {
  if (!file || !mutationTools.has(tool)) return false;
  return path.resolve(file)===path.join(value.collision.canonical_repo_root,value.collision.blocked_target_path) ;
}

// Native Read and plain paged adapters both return exact source. Only a verified
// byte-for-byte range contributes to recovery for the currently bound version.
function verifiedPage(result:any,params:Record<string,unknown>,source:string):[number,number]|undefined {
  if (!result || result.isError || result.error || result.ok===false || result.status!==undefined ||
      (result.details!=null && (typeof result.details!=="object" || Object.keys(result.details).length)) ||
      !Array.isArray(result.content) || result.content.length!==1) return;
  const part=result.content[0];
  if (part?.type!=="text" || typeof part.text!=="string") return;
  const start=paginationInt(params.offset,1), limit=paginationInt(params.limit,2000);
  const lines=source.split("\n");
  if (start===null || limit===null || start<1 || limit<1 || start>lines.length) return;
  const end=Math.min(lines.length,start-1+limit), bytes=lines.slice(start-1,end).join("\n");
  if (end-start+1>2000 || Buffer.byteLength(bytes)>51200) return;
  const continuation=bytes+"\n\n["+(lines.length-end)+" more lines in file. Use offset="+(end+1)+" to continue.]";
  if (part.text!==bytes && !(end<lines.length && part.text===continuation)) return;
  return [start,end];
}
function mergePages(pages:[number,number][],page:[number,number]):[number,number][] {
  const merged:[number,number][]=[];
  for (const [start,end] of [...pages,page].sort((a,b)=>a[0]-b[0])) {
    const last=merged.at(-1);
    if (last && start<=last[1]+1) last[1]=Math.max(last[1],end);
    else merged.push([start,end]);
  }
  return merged;
}
function supportsReadRecovery(file:string):boolean {
  return file.endsWith(".java") || file.endsWith(".py") || isScript(file);
}
function finishSourceRead(active:Pending,rel:string,text:string,digest:string,result:any,params:Record<string,unknown>,config:PluginConfig):void {
  const page=verifiedPage(result,params,text);
  if (!page || active.observed.has(rel)) return;
  const pages=mergePages(active.pages.get(rel)||[],page);
  active.pages.set(rel,pages);
  const count=Math.max(1,text.split("\n").length-(text.endsWith("\n")?1:0));
  const required=active.collision.stale_paths.filter(item=>item.path===rel);
  if (!required.every(item=>pages.some(([start,end])=>
    coversAnchor({offset:start,limit:end-start+1},item,count)))) return;
  const file=path.join(active.collision.canonical_repo_root,rel);
  if(isScript(rel)) {
    if(blobSha(file)===digest) {
      rememberScript(active.collision.canonical_state_root,active.session,rel,digest);
      active.observed.add(rel);
      active.sourceChanged=false;
    }
    return;
  }
  // A loader read acknowledges a specific version. It is not a
  // read receipt for the binary data itself.
  const implicit=required.flatMap(item=>item.implicit ? [item.implicit] : []);
  if (implicit.length && sameRequiredBlobs(active)!=="same") return;
  const refresh=()=>{
    if (!implicit.length) return;
    const {canonical_state_root:state,blocked_target_path:target}=active.collision;
    const edges=pythonEdges(state,active.session,target);
    const moved=implicit.filter(e=>!e.current && !e.resource);
    if (moved.length) {
      const fresh=inspectPython(config,{root:active.collision.canonical_repo_root,refresh:moved});
      if (!fresh || blobSha(file)!==digest) throw Error("Unverified changed declaration");
      for(const item of moved) item.current=fresh[item.use]||null;
    }
    for (const e of edges) {
      const item=implicit.find(x=>x.use===e.use && x.digest===e.digest);
      if (item?.current) e.digest=item.digest=item.current;
    }
    rememberScript(state,active.session,target,JSON.stringify(edges),"python-observed");
  };
  if (required.every(item=>item.implicit?.resource)) {
    refresh();
    active.observed.add(rel);
    active.sourceChanged=false;
    return;
  }
  const args=[path.join(integrationRoot,"scripts/local_warm.py"),active.collision.canonical_repo_root,
    rel,"--state-root",active.collision.canonical_state_root,"--expected-blob",digest];
  if (!pages.some(([start,end])=>start===1 && end>=count)) {
    const declarations=required.map(item=>[item.qualname,item.anchor?.line_start,item.anchor?.line_end]);
    args.push("--declarations",JSON.stringify(declarations));
  }
  const proc=spawnSync(config.python||"python3",args,{
    encoding:"utf8",timeout:15000,env:{...process.env,TMF_WORKTREE:config.tmfRoot||path.resolve(integrationRoot,"../.." )}});
  if (proc.status!==0) return;
  const warmed=JSON.parse(proc.stdout);
  if (warmed.all_fresh_now && warmed.blob===digest && blobSha(file)===digest) {
    refresh();
    active.observed.add(rel);
    active.sourceChanged=false;
  }
}

function mergeEvidence<T>(previous:T[],incoming:T[]):T[] {
  return [...new Map([...previous,...incoming].map(item=>[JSON.stringify(item),item] as const)).values()];
}

function checkTarget(event:any,cwd:string,config:PluginConfig,ctx:HookContext={}):any {
  expire();
  const toolName=String(event.toolName||"").toLowerCase(), params=event.params||{};
  if (!touchTools.has(toolName)) return undefined; // shell cannot unlock
  const file=resolveFile(params,cwd); if (!file) return undefined; // documented pathless fail-open
  let repo:RepoConfig|undefined;
  try { repo=route(file,config.repos||[]); } catch { return block(config,"state_root_error"); }
  if (!repo) return undefined;
  const identity=callKey(ctx,event), identityError=reserveIdentity(identity,toolName);
  if (identityError) return identityBlock(identityError);
  const session=JSON.parse(identity!)[0] as string;
  const key=pendingKey(session,repo,file);
  const active=pending.get(key);

  if (toolName==="read") {
    const candidates:ReadCandidate[]=[];
    const scope=repoKey(repo);
    let hasPending=false;
    for (const [key,active] of pending) {
      if (active.session!==session || active.repoKey!==scope) continue;
      hasPending=true;
      const matches=active.collision.stale_paths.filter(item=>path.join(active.collision.canonical_repo_root,item.path)===path.resolve(file));
      if (!matches.length) continue;
      if (supportsReadRecovery(file)) {
        if (sameRequiredBlobs(active)==="changed") rearmSource(active);
        const blob=blobSha(file);
        if (blob && matches.every(item=>item.current_source_blob===blob)) {
          const rel=matches[0].path;
          candidates.push({pendingKey:key,generation:active.generation,paths:[rel],blobs:new Map([[rel,blob]]),params:{...params},file:path.resolve(file)});
        }
        continue;
      }
      const state=sameRequiredBlobs(active); if (state==="missing") return block(config,"missing",active); if(state==="changed") { rearmSource(active); return block(config,"source_changed",active); }
      // Warm must be independently current before a Read can become an observation token.
      const check=checkSource(event,cwd,config,repo,session);
      if (check.status===2) return block(config,"need_warm",active);
      if (check.status!==0 || check.decision?.decision!=="allow") return block(config,"engine_error",active);
      active.sourceChanged=false;
      if (!matches.every(item=>{
        const source=path.join(active.collision.canonical_repo_root,item.path);
        let totalLines:number|undefined;
        try { const text=fs.readFileSync(source,"utf8"); totalLines=text.length===0?0:text.split(/\r?\n/).length-(text.endsWith("\n")?1:0); }
        catch { return false; }
        return coversAnchor(params,item,totalLines);
      })) return block(config,"need_read",active);
      candidates.push({pendingKey:key,generation:active.generation,paths:matches.map(x=>x.path),blobs:new Map(matches.map(x=>[x.path,x.current_source_blob!])),params:{...params},file:path.resolve(file)});
    }
    if (candidates.length) { reads.set(identity!,candidates); return undefined; }
    if (hasPending || file.endsWith(".py")) return undefined;
  }

  if (active && dependencyMatch(active,toolName,file)) {
    const state=sameRequiredBlobs(active); if(state==="missing") return block(config,"missing",active); if(state==="changed") { rearmSource(active); return block(config,"source_changed",active); }
    if (active.sourceChanged) return block(config,"need_warm",active);
    const check=checkSource(event,cwd,config,repo,session);
    if (check.status===2) {
      const incoming=check.decision as Collision;
      if (incoming?.schema_version==="tmf.reflex.collision.v1") {
        const previous=active.collision;
        const uses=mergeEvidence(previous.java_uses || [],incoming.java_uses || []);
        const script=isScript(file);
        const paths=script ? previous.stale_paths.concat(incoming.stale_paths.filter(dep=>
          !previous.stale_paths.some(old=>old.path===dep.path))) :
          uses.length ? mergeEvidence(previous.stale_paths,incoming.stale_paths) : incoming.stale_paths;
        const additional=uses.length!==(previous.java_uses?.length || 0) ||
          ((script || uses.length>0) && paths.length>previous.stale_paths.length);
        if (additional || toolName!==previous.blocked_tool) {
          active.generation=Symbol("pending-generation");
          active.collision={...incoming,stale_paths:paths,java_uses:uses,session_identity:session,run_identity:event.runId||ctx.runId||null};
          // sameRequiredBlobs already verified all prior versions for this session.
          if(!script) active.observed.clear();
          active.pages.clear();active.notices=0;active.createdAt=Date.now();active.expiresAt=active.createdAt+active.ttlMs;
          expire();
        }
      }
      const draft=projectedDraft(toolName,params,active.collision.canonical_repo_root,cwd,file);
      if (draft!==undefined) active.blockedDrafts.add(draft);
      return block(config,"need_warm",active);
    }
    if (check.status!==0 || check.decision?.decision!=="allow") return block(config,"engine_error",active);
    const required=new Set(active.collision.stale_paths.map(x=>x.path));
    if ([...required].some(p=>!active.observed.has(p))) return block(config,"need_read",active);
    const rel=path.relative(canonicalRepo(repo).repoRoot,file).split(path.sep).join("/");
    const draft=projectedDraft(toolName,params,active.collision.canonical_repo_root,cwd,file);
    if (draft===undefined) return block(config,"draft_unverified",active);
    if (active.blockedDrafts.has(draft)) return block(config,"stale_retry",active);
    const uses=active.collision.java_uses;
    if (uses?.length) {
      try {
        const proof=observation(config,repo,{action:"retry_uses",path:rel,tool:toolName,args:params,cwd,expected:draft,uses});
        if (proof.retained===true) {
          // A retained use requires a new observation. Discard receipts already in flight, too.
          active.generation=Symbol("pending-generation");
          active.observed.clear();
          active.pages.clear();
          expire();
          return block(config,"unchanged_java_use",active);
        }
        if (proof.retained!==false) return block(config,"draft_unverified",active);
      } catch { return block(config,"draft_unverified",active); }
    }
    const ck=callKey(ctx,event);
    if (!ck) return block(config,"engine_error",active);
    mutations.set(ck,{pendingKey:key!,generation:active.generation,fingerprint:actionFingerprint(toolName,params,rel)});
    return undefined;
  }

  const check=checkSource(event,cwd,config,repo,session);
  if (check.decision?.decision==="engine_error") return block(config,"engine_error");
  if ((isScript(file) || (file.endsWith(".java") && process.env.TMF_JAVA_CLASSPATH)) && mutationTools.has(toolName) &&
      !(check.status===0 && check.decision?.decision==="allow") &&
      !(check.status===2 && check.decision?.schema_version==="tmf.reflex.collision.v1")) return block(config,"engine_error");
  if (check.status!==2 || check.decision?.schema_version!=="tmf.reflex.collision.v1") return undefined;
  const collision=check.decision as Collision;
  if (session) {
    collision.session_identity=session; collision.run_identity=event.runId||ctx.runId||null;
    const draft=projectedDraft(toolName,params,collision.canonical_repo_root,cwd,file);
    const now=Date.now(), value:Pending={generation:Symbol("pending-generation"),ttlMs:config.pendingTtlMs||DEFAULT_TTL_MS,collision,session,cleanupKey:ctx.sessionKey ?? event.sessionKey,repoKey:repoKey(repo),createdAt:now,expiresAt:now+(config.pendingTtlMs||DEFAULT_TTL_MS),notices:0,observed:new Set(),pages:new Map(),blockedDrafts:new Set(draft===undefined?[]:[draft]),sourceChanged:false};
    pending.set(key,value);
    expire(); // a reused map slot must not retain the previous generation

    return block(config,"need_warm",value);
  }
  return block(config,"need_warm");
}

/** Positive receipts for the installed built-in Edit/Write contract only.
 * Unknown/custom/apply_patch shapes retain pending (pathless patch is outside
 * this gate). This is receipt evidence, not an independent filesystem oracle. */
function successfulMutation(tool:string, event:any):boolean {
  const result=event.result;
  if (event.error!==undefined && event.error!==null) return false;
  if (!result || typeof result!=="object" || Array.isArray(result)) return false;
  if ((result.error!==undefined && result.error!==null) ||
      (result.isError!==undefined && result.isError!==false) ||
      result.status!==undefined || (result.ok!==undefined && result.ok!==true)) return false;
  if (!Array.isArray(result.content) || result.content.length!==1) return false;
  const text=result.content[0];
  if (text?.type!=="text" || typeof text.text!=="string") return false;
  const params=event.params||{};
  const file=params.path ?? params.file_path;
  if (typeof file!=="string" || !file) return false;
  if (tool==="edit" && Array.isArray(params.edits) && params.edits.length>0 &&
      params.edits.every((e:any)=>e && typeof e.oldText==="string" && typeof e.newText==="string"))
    return text.text===`Successfully replaced ${params.edits.length} block(s) in ${file}.`;
  // Installed Write says "bytes" but uses JS string.length (UTF-16 units).
  if (tool==="write" && typeof params.content==="string")
    return text.text===`Successfully wrote ${params.content.length} bytes to ${file}`;
  return false;
}

function finishTarget(event:any,cwd:string,config:PluginConfig,ctx:HookContext={},confirmed=false):void {
  expire();
  const ck=callKey(ctx,event); if(!ck) return;
  const tool=String(event.toolName||"").toLowerCase();
  const ownership=identities.get(ck);
  if (!ownership || ownership.tainted || ownership.tool!==tool) return;
  if(tool==="read") {
    const candidates=reads.get(ck); reads.delete(ck); if(!candidates || event.error) return;
    for (const candidate of candidates) {
      const active=pending.get(candidate.pendingKey); if(!active || active.generation!==candidate.generation) continue;
      if (resolveFile(event.params||{},cwd)!==candidate.file ||
          paginationInt(event.params?.offset,1)!==paginationInt(candidate.params.offset,1) ||
          paginationInt(event.params?.limit,null)!==paginationInt(candidate.params.limit,null)) continue;
      for(const rel of candidate.paths) {
        const file=path.join(active.collision.canonical_repo_root,rel);
        const items=active.collision.stale_paths.filter(x=>x.path===rel);
        try {
          const bytes=fs.readFileSync(file), text=bytes.toString("utf8");
          const digest=crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
          if(digest!==candidate.blobs.get(rel) || !Buffer.from(text,"utf8").equals(bytes)) continue;
          if (supportsReadRecovery(rel)) {
            finishSourceRead(active,rel,text,digest,event.result,candidate.params,config);
            continue;
          }
          if(items.every(item=>actualReadCovers(event.result,candidate.params,item,text)) && blobSha(file)===digest) active.observed.add(rel);
        } catch { /* missing/unreadable is not an observation */ }
      }
    }
    return;
  }
  const candidate=mutations.get(ck); mutations.delete(ck); if(!candidate || !(confirmed || successfulMutation(tool,event))) return;
  const active=pending.get(candidate.pendingKey); if(!active || active.generation!==candidate.generation) return;
  const file=resolveFile(event.params||{},cwd);
  if(!file) return;
  const rel=path.relative(active.collision.canonical_repo_root,file).split(path.sep).join("/");
  if (active.collision.java_uses?.length && !confirmed) return;
  if(actionFingerprint(tool,event.params||{},rel)===candidate.fingerprint) pending.delete(candidate.pendingKey);
}
const sourceAttempts=new Map<string,{path:string; expected:string; tool:string; scope:string; offset:number|null; limit:number|null}>();
// Only verified intervals are held here, never file contents or fragments across versions.
const sourcePages=new Map<string,{session:string;sha:string;pages:[number,number][]}>();
const currentTasks=new Map<string,string>();
function observation(config:PluginConfig,repo:RepoConfig,record:any):any {
  const root=config.tmfRoot||path.resolve(integrationRoot,"../..");
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot,"scripts/java_observation.py")],{
    input:JSON.stringify({...record,repo:repo.repoRoot,state:canonicalRepo(repo).stateRoot}),encoding:"utf8",timeout:60000,
    env:{...process.env,TMF_WORKTREE:root,PYTHONPATH:root,PYTHONDONTWRITEBYTECODE:"1"}});
  if (proc.status!==0) throw Error("TMF Java observation failed: "+String(proc.stderr||proc.error).slice(-350));
  return JSON.parse(proc.stdout);
}
function sourceTarget(event:any,cwd:string,config:PluginConfig){
  const file=resolveFile(event.params||{},cwd);if(!file)return;
  const scriptRead=isScript(file) && String(event.toolName||"").toLowerCase()==="read";
  const python=file.endsWith(".py") && (event.toolName==="read" || mutationTools.has(String(event.toolName).toLowerCase()));
  if (python && (canonicalPath(file)!==file || (fs.existsSync(file) && (!fs.statSync(file).isFile() || fs.statSync(file).size>1048576)))) return;
  if(!scriptRead && !python && (path.extname(file)!==".java" || !process.env.TMF_JAVA_CLASSPATH))return;
  if(scriptRead && (!fs.existsSync(file) || canonicalPath(file)!==file || !fs.statSync(file).isFile()))return;
  const repo=route(file,config.repos||[]);if(!repo)return;
  return {repo,file,rel:path.relative(canonicalRepo(repo).repoRoot,file).split(path.sep).join("/")};
}
function recordBefore(event:any,cwd:string,config:PluginConfig,ctx:HookContext){
  const target=sourceTarget(event,cwd,config), key=callKey(ctx,event);if(!target||!key)return;
  const tool=String(event.toolName).toLowerCase();let expected;
  if(tool==="read" && fs.existsSync(target.file))expected=crypto.createHash("sha256").update(fs.readFileSync(target.file)).digest("hex");
  else if(mutationTools.has(tool))expected=projectedDraft(tool,event.params,canonicalRepo(target.repo).repoRoot,cwd,target.file);
  if(expected){if(sourceAttempts.size>=RECEIPT_IDENTITY_CAPACITY)sourceAttempts.delete(sourceAttempts.keys().next().value!);sourceAttempts.set(key,{path:target.rel,tool,expected,scope:repoKey(target.repo),
      offset:paginationInt(event.params?.offset,1),limit:paginationInt(event.params?.limit,2000)});}
}
function recordAfter(event:any,cwd:string,config:PluginConfig,ctx:HookContext){
  const key=callKey(ctx,event);if(!key)return;const attempt=sourceAttempts.get(key);sourceAttempts.delete(key);
  const target=sourceTarget(event,cwd,config);if(!attempt||!target||attempt.scope!==repoKey(target.repo)||attempt.path!==target.rel||attempt.tool!==String(event.toolName).toLowerCase()||identities.get(key)?.tainted||event.error!=null||event.result?.error!=null||event.result?.isError||event.result?.ok===false||event.result?.status!==undefined)return;
  const content=event.result?.content;
  if(!Array.isArray(content)||content.length!==1||content[0]?.type!=="text"||typeof content[0].text!=="string")return;
  const text=content[0].text, action=attempt.tool==="read"?"read":"write";
  if(action==="write" && !successfulMutation(attempt.tool,event)) {
    let targets=[target.rel];
    if (attempt.tool==="apply_patch") {
      try { targets=patchTargets(event.params).map(p=>path.relative(canonicalRepo(target.repo).repoRoot,path.resolve(cwd,p)).split(path.sep).join("/")); }
      catch { return; }
    }
    if (text!=="Successfully updated "+targets.join(", ")) return;
  }
  if (attempt.expected==='absent') return action==='write' && !fs.existsSync(target.file);
  if (!fs.existsSync(target.file)) return;
  const bytes=fs.readFileSync(target.file);
  if(crypto.createHash("sha256").update(bytes).digest("hex")!==attempt.expected)return;
  const session=JSON.parse(key)[0] as string;
  let ranges:[number,number][]|undefined;
  if(action==="read") {
    const source=bytes.toString("utf8"),params=event.params||{};
    if(!session || !Buffer.from(source).equals(bytes) || attempt.offset!==paginationInt(params.offset,1)
       || attempt.limit!==paginationInt(params.limit,2000)) return false;
    const page=verifiedPage(event.result,params,source);
    if(!page) return false;
    const id=JSON.stringify([session,attempt.scope,target.rel]),prior=sourcePages.get(id);
    const pages=mergePages(prior?.sha===attempt.expected ? prior.pages : [],page);
    const count=source.split("\n").length-(source.endsWith("\n")?1:0);
    sourcePages.delete(id);
    if(target.file.endsWith(".py") || pages[0][0]!==1 || pages[0][1]<count) {
      if(sourcePages.size>=RECEIPT_IDENTITY_CAPACITY) sourcePages.delete(sourcePages.keys().next().value!);
      sourcePages.set(id,{session,sha:attempt.expected,pages});
      ranges=pages;
    }
    if(isScript(target.file)) {
      if(!ranges) {
        const digest=crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
        rememberScript(canonicalRepo(target.repo).stateRoot,session,target.rel,digest);
      }
      return false;
    }
  }
  if(target.file.endsWith(".py")) {
    if(action==="write" && bytes.length<=1048576) {
      const {repoRoot:root,stateRoot:state}=canonicalRepo(target.repo);
      const entries=[];
      for(const [id,source] of sourcePages) {
        if(source.session!==session) continue;
        const [,scope,rel]=JSON.parse(id);
        if(scope===attempt.scope && rel!==target.rel && rel.endsWith(".py"))
          entries.push([rel,{sha:source.sha,pages:source.pages}]);
      }
      const previous=pythonEdges(state,session,target.rel);
      if(!entries.length && !previous.length) return false;
      const edges=inspectPython(config,{root,rel:target.rel,expected:attempt.expected,
        reads:Object.fromEntries(entries.slice(-64)),previous});
      if(edges && (edges.length || previous.length))
        rememberScript(state,session,target.rel,JSON.stringify(edges),"python-observed");
    }
    return false;
  }
  observation(config,target.repo,{action,path:target.rel,sha:attempt.expected,ranges,task:currentTasks.get(session)||""});
  return action==="write";
}
export function runPreToolUse(event:any,cwd:string,config:PluginConfig,ctx:HookContext={}):any {
  const events=patchEvents(event).map((item,i,all)=>scopedPatch(item,event,ctx,i,all.length));
  for (const scoped of events) {
    const result=checkTarget(scoped.item,cwd,config,scoped.ctx);
    if (result) return result;
  }
  for (const scoped of events) recordBefore(scoped.item,cwd,config,scoped.ctx);
}
export function runAfterToolCall(event:any,cwd:string,config:PluginConfig,ctx:HookContext={}):void {
  patchEvents(event).forEach((item,i,all)=>{
    const scoped=scopedPatch(item,event,ctx,i,all.length);
    const confirmed=recordAfter(scoped.item,cwd,config,scoped.ctx);
    finishTarget(scoped.item,cwd,config,scoped.ctx,confirmed===true);
  });
}
export function cleanupSession(event:any,ctx:HookContext={}):void {
  // session_end supplies a key and a UUID, not interchangeable aliases.
  // Without an authoritative key (including legacy sessionId-only calls),
  // leave transients alone; no guessed UUID -> key mapping or run alias.
  for (const field of ["sessionKey", "sessionId"] as const) {
    const a=ctx[field], b=event?.[field];
    for (const v of [a,b]) if (v!==undefined && (typeof v!=="string" || !v.trim() || v.length>MAX_IDENTITY_LENGTH)) return;
    if (a!==undefined && b!==undefined && a!==b) return;
  }
  const session=ctx.sessionKey ?? event?.sessionKey;
  if (!session) return;
  currentTasks.delete(session);
  for(const [id,entry] of sourcePages) if(entry.session===session) sourcePages.delete(id);
  for(const id of sourceAttempts.keys()) if(JSON.parse(id)[0]===session) sourceAttempts.delete(id);
  const removed=new Set<string>();
  for(const [key,value] of pending) if(value.cleanupKey===session) { pending.delete(key); removed.add(key); }
  expire(); // Discard read candidates for every removed target.
  for(const [key,value] of mutations) if(removed.has(value.pendingKey)) mutations.delete(key);
}
export function debugState():any { expire(); return {pending:pending.size,reads:reads.size,mutations:mutations.size}; }
/** Clear transient state only. Never reopen a previously seen receipt tuple. */
export function resetState():void { pending.clear(); reads.clear(); mutations.clear(); sourceAttempts.clear(); sourcePages.clear(); currentTasks.clear(); }
export function debugReceiptIdentityState():any { return {size:identities.size,capacity:RECEIPT_IDENTITY_CAPACITY}; }

export function runSessionStart(repo:RepoConfig,config:PluginConfig):string|undefined {
  const stateRoot=canonicalRepo(repo).stateRoot!; if(!fs.existsSync(stateRoot)) return undefined;
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot,"hooks","session_start.py"),"--repo",path.resolve(repo.repoRoot),"--state-root",stateRoot,"--json"],{encoding:"utf8"});
  if(proc.status!==0)return undefined; try{return JSON.parse(proc.stdout).injection||undefined}catch{return undefined}
}
const plugin={id:"tmf-reflex",register(api:any){
  const config:PluginConfig=api.pluginConfig||{}; if(config.enabled===false)return;
  for(const repo of config.repos||[]) canonicalRepo(repo); // reject invalid configuration at registration
  const cwd=(()=>{try{return api.runtime.agent.resolveAgentWorkspaceDir(api.config)||process.cwd()}catch{return process.cwd()}})();
  api.on("before_prompt_build",async(event:any,ctx:any)=>{const session=sessionIdentity(ctx,event);if(session && typeof event.currentUserMessage==="string")currentTasks.set(session,event.currentUserMessage);});
  api.on("before_tool_call",async(event:any,ctx:any)=>runPreToolUse(event,cwd,config,ctx));
  api.on("after_tool_call",async(event:any,ctx:any)=>runAfterToolCall(event,cwd,config,ctx));
  api.on("session_start",async(event:any)=>{for(const repo of config.repos||[]){const injection=runSessionStart(repo,config);if(injection)await api.session.workflow.enqueueNextTurnInjection({text:injection,placement:"prepend_context",metadata:{kind:"tmf_session_start_calibration"}})}});
  api.on("session_end",async(event:any,ctx:any)=>cleanupSession(event,ctx));
}};
export default plugin;
