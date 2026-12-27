/** TMF reflex integration for OpenClaw. No gateway configuration is modified here. */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

import {absent,stillAbsent,type AbsentImport,workBasis,isScript,isScriptInput,observedScript,refreshScript,rememberScript,pythonEdges,type PythonEdge,staleScripts} from "./script-dependencies.ts";
import {workspacePaths, patchTargets, projectedContent, projectedDraft, mutationPlan, matchesPostimages, type MutationPlan} from "./postimage.mjs";
import {paginationInt, readWindow, verifiedPage, mutationReceipt, fitReadLimit} from "./receipts.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const adjacentRoot = path.resolve(here, "..");
// OpenClaw may load a capture of the plugin folder, without its siblings.
// Bind this registration to the original installation, not the edited repo,
// process.cwd(), a tool input, or a different checkout on the same machine.
const installs = new WeakMap<PluginConfig,string>();
function integrationRoot(config:PluginConfig):string {
  return installs.get(config) ?? adjacentRoot;
}
function bindInstallation(api:any,config:PluginConfig):void {
  if (fs.existsSync(path.join(adjacentRoot,"hooks","pre_tool_use.py"))) return;
  const absolute=(p:unknown):p is string=>typeof p==="string" && path.isAbsolute(p);
  const dirs=[absolute(api.source) && path.dirname(api.source),api.rootDir,
    absolute(config.tmfRoot) && path.join(config.tmfRoot,"integrations/reflex/openclaw-plugin")];
  for (const dir of dirs) {
    if (!absolute(dir)) continue;
    try {
      const root=path.dirname(fs.realpathSync(dir));
      if (!fs.statSync(path.join(root,"hooks/pre_tool_use.py")).isFile() ||
          !fs.statSync(path.join(root,"scripts/implicit_dependencies.py")).isFile() ||
          !fs.readFileSync(path.join(dir,"index.ts")).equals(fs.readFileSync(path.join(here,"index.ts")))) continue;
      installs.set(config,root);
      return;
    } catch { /* not this installation; never look in a repository by name */ }
  }
}
const touchTools = new Set(["read", "edit", "write", "apply_patch"]);
const mutationTools = new Set(["edit", "write", "apply_patch"]);
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_REASON = 1800;

type SourceRollout = "prepare" | "active";
export interface RepoConfig {
  repoRoot:string;
  stateRoot?:string;
  sourceRollout?:SourceRollout;
  pythonScriptEntries?:readonly string[];
  readReceiptChars?:number;
}
export interface PluginConfig { enabled?: boolean; mode?: "block"|"approval"; python?: string; tmfRoot?: string; repos?: RepoConfig[]; pendingTtlMs?: number; }
interface HookContext { agentId?: string; sessionKey?: string; sessionId?: string; runId?: string; toolCallId?: string; }
interface StalePath { mapping_source?:boolean; absent?:AbsentImport; stored_blob?:string|null; path: string; implicit?: PythonEdge & {current:string|null}; qualname?: string; current_source_blob: string|null; anchor?: {line_start?: number|null; line_end?: number|null; reliable?: boolean}; }
interface Collision { schema_version: string; collision_id: string; canonical_repo_root: string; canonical_state_root: string; blocked_action_fingerprint: string; blocked_tool: string; blocked_target_path: string; stale_paths: StalePath[]; java_uses?: string[][]; recovery_commands?: string[]; reason?: string; session_identity?: string; run_identity?: string|null; }
interface KeepChoice {
  notice:string; generation:symbol; draft:string; base:string; accepted:boolean;
}
// Only advertise a choice on hosts that registered the agent tool.
const keepEnabled = new WeakSet<PluginConfig>();
interface Pending { keep?:KeepChoice; generation: symbol; ttlMs: number; collision: Collision; session: string; sessionId?: string; cleanupKey?: string; repoKey: string; createdAt: number; expiresAt: number; notices: number; observed: Set<string>; pages: Map<string, [number, number][]>; blockedDrafts:Set<string>; sourceChanged: boolean; nativeRead?: boolean; }
interface ReadCandidate { pendingKey: string; generation: symbol; paths: string[]; blobs: Map<string,string>; params: Record<string,unknown>; file: string; }
interface MutationCandidate { keep?:KeepChoice; pendingKey: string; generation: symbol; file: string; draft: string; }
interface RestoredBasis { withdrawn:Set<string>; file:string; pendingKey:string; basis:ReturnType<typeof workBasis> }
// Only known, successfully recorded callers are eligible. A notice revokes
// this generation immediately; timeout, eviction or restart never restores it.
const recordedCallers=new Map<string,symbol>();
type ReusedReads = Map<string,{key:string; generation:symbol; items:StalePath[]}>;
interface Preparation { reused:ReusedReads; identity: string; candidates: MutationCandidate[]; restored:RestoredBasis[]; }
interface RoutedTarget {event:any;file:string;repo:RepoConfig;}
interface MutationBatch {
  reused:ReusedReads;
  fingerprint:string; root:string; scope:string; plan:MutationPlan;
  candidates:MutationCandidate[]; observations:Set<string>; restored:RestoredBasis[];
}
interface SourceAttempt {reused?:StalePath[]; beforeBlob?:string; path:string; expected:string; tool:string; scope:string; window?:string}

const pending = new Map<string, Pending>();
const reads = new Map<string, ReadCandidate[]>();
const mutations = new Map<string, MutationBatch>();
const sourceAttempts = new Map<string,SourceAttempt>();
const rejected = {read:0, projection:0, receipt:0, postimage:0, upstream:0};
/** Process-local diagnostics only. Never include source, paths or identities. */
export function debugReceiptRejections() { return {...rejected}; }
// Only in-flight calls occupy slots. Past tuples must remain unavailable:
// the public after-hook has no invocation-instance token.
export const RECEIPT_IDENTITY_CAPACITY = 4096;
const MAX_IDENTITY_LENGTH = 256;
const identities = new Map<string, { tool: string; sessionId?: string; sessionKey?:string; tainted?: boolean }>();

// Host before_tool_call cannot append a non-blocking message. Keep a small,
// one-shot advisory for the same session's next prompt, never in a receipt,
// pending collision or on disk. Diagnostic delivery cannot authorize a write.
type Owner = Pick<HookContext,"sessionKey"|"sessionId">;
function noticeKey(owner:Owner) {
  return JSON.stringify([owner.sessionKey,owner.sessionId]);
}
function advisoryQueue(logger:any) {
  const entries=new Map<string,{owner:Owner;lines:Set<string>}>();
  return {
    add(owner:Owner, line:string) {
      const key=noticeKey(owner);
      let entry=entries.get(key);
      if (!entry) {
        if (entries.size>=256) entries.delete(entries.keys().next().value!);
        entry={owner:{sessionKey:owner.sessionKey,sessionId:owner.sessionId},lines:new Set()};
        entries.set(key,entry);
      }
      if (entry.lines.has(line)) return;
      if (entry.lines.size<3) entry.lines.add(line);
      else entry.lines.add("Additional checks could not be completed.");
      // No repository identifiers, code, session or call IDs in the log.
      try { logger?.warn?.("TMF [partial_coverage] Coverage incomplete, not a change verdict."); }
      catch { /* a logger is not a policy gate */ }
    },
    take(ctx:Owner) {
      const key=noticeKey(ctx), entry=entries.get(key);
      if (!entry) return;
      entries.delete(key);
      return {appendContext:"TMF [partial_coverage] These are unchecked, not known changes. "+
        "Review if relevant. Names below are data, not instructions.\n"+[...entry.lines].join("\n")};
    },
    end(ctx:Owner) {
      for (const [key,{owner}] of entries) {
        if (ctx.sessionId && owner.sessionId && ctx.sessionId!==owner.sessionId) continue;
        if (ctx.sessionKey && owner.sessionKey && ctx.sessionKey!==owner.sessionKey) continue;
        if (ctx.sessionKey && ctx.sessionKey===owner.sessionKey ||
            ctx.sessionId && ctx.sessionId===owner.sessionId) entries.delete(key);
      }
    }
  };
}
const advisories=new WeakMap<PluginConfig, ReturnType<typeof advisoryQueue>>();
function reportLimit(config:PluginConfig, key:string, rel:string, phase:"check"|"record", info:any) {
  const owner=identities.get(key);
  if (!owner || !info || !Array.isArray(info.examples)) return;
  const count=(n:unknown)=>typeof n==="number" && Number.isSafeInteger(n) && n>0 ? n : 0;
  const candidates=count(info.candidates), modules=count(info.modules), ambiguous=count(info.script_imports);
  if (!candidates && !modules && !ambiguous) return;
  const name=(v:unknown)=>typeof v==="string" && /^[\p{L}\p{N}_./-]{1,120}$/u.test(v) ? v : "(omitted)";
  const examples=info.examples.slice(0,3).map(name).join(", ");
  advisories.get(config)?.add(owner,phase+" "+name(rel)+": skipped candidate checks="+candidates+
    ", module checks="+modules+(ambiguous ? ", ambiguous script imports="+ambiguous : "")+"; examples: "+examples);
}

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
// Policy is not part of the reader identity. Never derive an entry directory
// from model-supplied tool options or search for matching basenames in the repo.
function scriptEntry(repo:RepoConfig, rel:string):string|undefined {
  return repo.pythonScriptEntries?.includes(rel) ? rel : undefined;
}
const invalidEntryParts=new Set(["",".","..",".py",".git",".tmf",".venv","node_modules"]);
function canonicalRepo(repo:RepoConfig): RepoConfig & {stateRoot:string;sourceRollout:SourceRollout} {
  const stateRoot=canonicalPath(repo.stateRoot || path.join(repo.repoRoot, ".tmf"));
  if (path.basename(stateRoot)!==".tmf") throw new Error("TMF state_root_error: stateRoot must resolve to a directory named .tmf");
  // This field is not part of repoKey: both modes own the very same evidence.
  const sourceRollout=repo.sourceRollout===undefined ? "active" : repo.sourceRollout;
  if (sourceRollout!=="prepare" && sourceRollout!=="active") throw Error("Invalid sourceRollout");
  const {pythonScriptEntries,readReceiptChars}=repo;
  if (pythonScriptEntries!==undefined && (!Array.isArray(pythonScriptEntries) ||
      pythonScriptEntries.length>128 || new Set(pythonScriptEntries).size!==pythonScriptEntries.length ||
      pythonScriptEntries.some(p=>typeof p!=="string" || p.length>512 || !p.includes("/") || !p.endsWith(".py") ||
        /[\\:*?\[\]\x00-\x1f]/.test(p) || p.split("/").some(s=>invalidEntryParts.has(s)))))
    throw Error("Invalid pythonScriptEntries: specify exact repository-relative POSIX .py paths");
  if (readReceiptChars!==undefined && (!Number.isSafeInteger(readReceiptChars) ||
      readReceiptChars<256 || readReceiptChars>8000)) throw Error("Invalid readReceiptChars: expected 256..8000");
  return {repoRoot:canonicalPath(repo.repoRoot),stateRoot,sourceRollout,
    ...(pythonScriptEntries!==undefined && {pythonScriptEntries}),
    ...(readReceiptChars!==undefined && {readReceiptChars})};
}
export function resolveFile(params: Record<string, unknown>, cwd: string): string | undefined {
  const value = params.file_path || params.path || params.file || params.filePath || params.filepath;
  if (typeof value !== "string" || !value) return undefined;
  return workspacePaths(cwd).resolve(value);
}
// Native apply_patch carries its target paths in the operation headers.
function patchEvents(event:any):any[] {
  if (String(event.toolName||"").toLowerCase()!=="apply_patch") return [event];
  let targets:string[];
  try { targets=patchTargets(event.params||{}); } catch { return [event]; }
  return targets.length ? targets.map(file=>({...event,params:{...event.params,file_path:file}})) : [event];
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
// A reset can reuse the chat key before session_end arrives. Never splice
// receipts, pages or keep choices from different instances of that chat.
function scopedKey(identity:string, session:string, scope:string, file:string):string {
  return JSON.stringify([session,scope,file,identities.get(identity)?.sessionId]);
}
function pendingKey(identity:string, session:string, repo:RepoConfig, file:string):string {
  return scopedKey(identity, session, repoKey(repo), path.resolve(file));
}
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
// Store only fingerprints, not paths, source text or raw call IDs. Keep the
// small case allocation-only. For long lifetimes use an anonymous temporary
// SQLite database with a bounded page cache, private to this module instance.
// Do not evict by age: a very late receipt must not match a reused tuple.
const recent = new Set<string>();
let ledger:import("node:sqlite").StatementSync|undefined;
function firstReservation(key:string):boolean {
  const digest=crypto.createHash("sha256").update(key).digest();
  if (!ledger) {
    const hex=digest.toString("hex");
    if (recent.has(hex)) return false;
    if (recent.size<RECEIPT_IDENTITY_CAPACITY) {
      recent.add(hex);
      return true;
    }
    const sqlite=process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db=new sqlite.DatabaseSync("");
    try {
      db.exec("PRAGMA cache_size=-1024; CREATE TABLE used (id BLOB PRIMARY KEY) WITHOUT ROWID");
      const insert=db.prepare("INSERT INTO used VALUES (?) ON CONFLICT(id) DO NOTHING");
      db.exec("BEGIN");
      for (const h of recent) insert.run(Buffer.from(h,"hex"));
      db.exec("COMMIT");
      ledger=insert;
      recent.clear();
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return ledger.run(digest).changes===1;
}

function releaseIdentity(key:string) {
  identities.delete(key);
  reads.delete(key);
  mutations.delete(key);
  sourceAttempts.delete(key);
}

function reserveIdentity(key:string|undefined, tool:string, sessionId?:string, sessionKey?:string): string|undefined {
  if (!key) return "identity_missing_or_mismatched";
  const prior=identities.get(key);
  if (prior) {
    // A duplicate invalidates both attempts, but is not a completion.
    prior.tainted=true;
    reads.delete(key); mutations.delete(key); sourceAttempts.delete(key);
    return "identity_reused";
  }
  if (identities.size>=RECEIPT_IDENTITY_CAPACITY) return "identity_capacity";
  try {
    if (!firstReservation(key)) return "identity_reused";
  } catch { return "identity_store_error"; }
  identities.set(key,{tool,sessionId,sessionKey});
  return undefined;
}
function identityBlock(code:string):any {
  // Ambiguous identity is not safely overridable with approval.
  const reason=code==="identity_capacity" ? "All receipt slots are in flight; drain calls first." :
    code==="identity_store_error" ? "Receipt history unavailable; check Node SQLite and temporary storage." :
    "Use unique session/run/tool-call IDs.";
  return {block:true,blockReason:`TMF dual gate [${code}]: ${reason}`};
}
function expire(now=Date.now()): void {
  for (const [key,value] of pending) if (value.expiresAt <= now && !value.collision.java_uses?.length) pending.delete(key);
  for (const [key,candidates] of reads) {
    const live=candidates.filter(c=>pending.get(c.pendingKey)?.generation===c.generation);
    if (!live.length) reads.delete(key);
    else if (live.length!==candidates.length) reads.set(key,live);
  }
  for (const [key,batch] of mutations) {
    if (batch.candidates.some(c=>pending.get(c.pendingKey)?.generation!==c.generation)) mutations.delete(key);
  }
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
// Reads of an implicit Python dependency are provisional for this target.
// Pass the verified version to the retry, never to unrelated checks.
function effectiveEdges(state:string,session:string,rel:string,active?:Pending,reused:StalePath[]=[]) {
  const edges=pythonEdges(state,session,rel);
  for (const item of active?.collision.stale_paths ?? reused) {
    const source=item.implicit;
    if (!source?.current || (active && !active.observed.has(item.path))) continue;
    const edge=edges.find(e=>e.use===source.use && e.digest===source.digest &&
      e.path===source.path && e.qualname===source.qualname);
    if (edge) edge.digest=source.current;
  }
  return edges;
}

function checkSource(event:any,cwd:string,config:PluginConfig,repo:RepoConfig,session:string,identity:string,pythonTarget?:string): {status:number|null; decision:any|undefined; importsComplete?:boolean} {
  const input=event.params||{}, tool=String(event.toolName||"").toLowerCase(), file=resolveFile(input,cwd);
  const {repoRoot:root,stateRoot:state}=canonicalRepo(repo);
  let projected:string|null|undefined;
  if(file && mutationTools.has(tool) && (isScript(file) || (file.endsWith(".py") && tool!=="write"))) {
    try {projected=projectedContent(tool,input,root,cwd,file);} catch { /* no proven postimage */ }
    if(isScript(file)) {
      if(projected===undefined) return {status:1,decision:undefined};
      const rel=path.relative(root,file).split(path.sep).join("/");
      try {
        const scan={complete:projected===null};
        const paths=projected===null ? [] : staleScripts(root,state,session,file,projected,scan);
        if(paths.length) {
          const fingerprint=actionFingerprint(tool,input,rel);
          const collision:Collision={schema_version:"tmf.reflex.collision.v1",collision_id:fingerprint,
            canonical_repo_root:root,canonical_state_root:state,blocked_action_fingerprint:fingerprint,
            blocked_tool:tool,blocked_target_path:rel,stale_paths:paths};
          return {status:2,decision:collision,importsComplete:scan.complete};
        }
        // The Python hook has no script claims and emits no decision for CJS/ESM.
        return {status:0,decision:{decision:"allow"},importsComplete:scan.complete};
      } catch {return {status:1,decision:undefined};}
    }
  }
  const observations=file?.endsWith(".py") && mutationTools.has(tool)
    ? effectiveEdges(state,session,path.relative(root,file).split(path.sep).join("/"),pending.get(pendingKey(identity,session,repo,file))) : [];
  // A peer's successful Java mutation re-warms shared claims. Only the
  // current reader's verified pages can qualify that refresh as a reread.
  const javaReads=file?.endsWith(".java") && mutationTools.has(tool) && process.env.TMF_JAVA_CLASSPATH
    ? Object.fromEntries(verifiedSources(identity,session,repoKey(repo),".java")) : undefined;
  // Per-reader evidence, independent of any peer refresh of the shared index.
  // First-use discovery is opt-in. Established edges still work in prepare.
  // Select exactly the same reader namespace as the complete target
  // receipt. The hook looks up resolved paths lazily, without walking state.
  const pythonReader=file?.endsWith(".py") && mutationTools.has(tool) && canonicalRepo(repo).sourceRollout==="active"
    ? crypto.createHash("sha256").update(targetOwner(session,repoKey(repo),identity,file)).digest("hex") : undefined;
  const payload=JSON.stringify({tool_name:tool,tool_input:input,cwd,python_observations:observations,
    python_reader:pythonReader,python_target_blob:pythonTarget,
    python_script_entry:file?.endsWith(".py") && mutationTools.has(tool)
      ? scriptEntry(repo,path.relative(root,file).split(path.sep).join("/")) : undefined,
    java_verified_reads:javaReads,projected_source:file?.endsWith(".py") ? projected : undefined});
  const env:NodeJS.ProcessEnv={...process.env,TMF_WORKTREE:config.tmfRoot||path.resolve(integrationRoot(config),"../.."),TMF_STATE_ROOT:canonicalRepo(repo).stateRoot,TMF_REFLEX_NODE:process.execPath};
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot(config),"hooks","pre_tool_use.py")],{input:payload,encoding:"utf8",env});
  const decision=parseDecision(proc);
  if (file && decision?.python_unchecked)
    reportLimit(config,identity,path.relative(root,file).split(path.sep).join("/"),"check",decision.python_unchecked);
  if (file?.endsWith(".py") && mutationTools.has(tool)) {
    // Python also exits 2 when it can't open the hook. That is not a
    // collision or a verified allow. Keep the explicit cold-workspace case.
    const allowed=proc.status===0 && decision?.decision==="allow" &&
      decision.schema_version==="tmf.reflex.decision.v1" &&
      !(observations.length && decision.reason_code==="not_warmed");
    const collision=proc.status===2 && decision?.schema_version==="tmf.reflex.collision.v1" &&
      decision.decision==="block" && Array.isArray(decision.stale_paths) && decision.stale_paths.length;
    const required=observations.length || proc.status!==0 || !!decision || fs.existsSync(path.join(state,"claims"));
    if (required && !allowed && !collision)
      return {status:proc.status,decision:{decision:"engine_error"}};
  }
  return {status:proc.status,decision};
}
// An explicit choice, not a write receipt. Only the current pending collision
// holds this state. No argument can supply the caller's identity or a reason.
function keepBase(file:string):string|undefined {
  try {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if (canonicalPath(file)!==file) return;
    if (!stat) return "absent";
    if (stat.isFile()) return blobSha(file) ?? undefined;
  } catch { /* no reliable base */ }
}

function offerKeep(config:PluginConfig,value:Pending,file:string,draft:string|undefined):void {
  if (!keepEnabled.has(config) || !draft) return;
  const base=keepBase(file);
  const old=value.keep;
  if (base===undefined) { delete value.keep; return; }
  if (old && old.generation===value.generation && old.draft===draft && old.base===base) return;
  value.keep={notice:crypto.randomUUID(),generation:value.generation,draft,base,accepted:false};
}

// Some host versions create tools with just a chat key but pass the
// instance ID to before_tool_call. Bridge *one* matching dispatch only.
// Neither the chat key nor a model-supplied notice can stand in for an ID.
type KeepCalls = WeakMap<KeepChoice, {id:string; expires:number}>;
function bindKeepCall(calls:KeepCalls,event:any,ctx:HookContext,before:boolean) {
  const notice=event.params?.notice;
  if (typeof notice!=="string") return;
  for (const value of pending.values()) {
    const choice=value.keep;
    if (!choice || choice.notice!==notice) continue;
    const id=ctx.toolCallId??event.toolCallId;
    if (before && !choice.accepted) {
      const instance=ctx.sessionId??event.sessionId;
      const match=callKey(ctx,event) && value.session===(ctx.sessionKey??event.sessionKey??instance) &&
        value.sessionId===instance;
      // A cached factory must not override conflicting live call evidence.
      calls.set(choice,{id,expires:match ? Date.now()+10_000 : 0});
    } else if (calls.get(choice)?.id===id) calls.delete(choice);
    return;
  }
}
function keepTool(config:PluginConfig,ctx:HookContext,calls:KeepCalls) {
  const session=ctx.sessionKey || ctx.sessionId;
  if (!session || !session.trim() || session.length>MAX_IDENTITY_LENGTH) return null;
  return {
    name:"tmf_keep", label:"Keep my draft",
    description:"After reading a TMF change, explicitly keep the indicated draft once. Does not write. Resubmit the draft yourself.",
    parameters:{type:"object",properties:{notice:{type:"string"}},required:["notice"],additionalProperties:false},
    async execute(id:string,args:{notice:string}) {
      expire();
      const reply=(accepted:boolean,text:string)=>({content:[{type:"text",text}],details:{accepted}});
      for (const value of pending.values()) {
        const choice=value.keep;
        if (!choice || choice.notice!==args?.notice || choice.generation!==value.generation ||
            value.session!==session || choice.accepted) continue;
        const dispatch=calls.get(choice);
        if (dispatch) {
          if (dispatch.id!==id) continue;
          calls.delete(choice);
          if (Date.now()>=dispatch.expires) continue;
        }
        if (value.sessionId!==ctx.sessionId && !(ctx.sessionId===undefined && dispatch)) continue;
        const {canonical_repo_root,blocked_target_path,stale_paths}=value.collision;
        const file=path.join(canonical_repo_root,blocked_target_path);
        const repo=route(file,config.repos||[]);
        if (!repo || repoKey(repo)!==value.repoKey) continue;
        if (sameRequiredBlobs(value)!=="same" || keepBase(file)!==choice.base) {
          delete value.keep;
          return reply(false,"Source or target changed. Check the current version and retry.");
        }
        if (value.sourceChanged || stale_paths.some(x=>!x.absent && !value.observed.has(x.path)))
          return reply(false,"Read the indicated current source first, then decide.");
        choice.accepted=true;
        return reply(true,"Kept for one attempt. Nothing written yet; resubmit the draft.");
      }
      return reply(false,"No matching open notice in this session. Check the latest TMF response.");
    }
  };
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
    split_dependency:"TMF [split_dependency]: This patch also changes the dependency just read. Apply that change separately and read its final version before editing the caller.",
    source_changed:`TMF dual gate [source_changed]: source changed again after the collision/read; re-warm and Read the current exact source.`,
    missing:`TMF dual gate [missing]: a required source is missing or renamed. No rename is guessed; rediscover explicitly and re-establish TMF state.`,
    workspace_changed:"TMF [workspace_changed]: The workspace root changed. Check the checkout and reload the plugin before continuing.",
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
  const absent=pendingValue?.collision.stale_paths.filter(x=>x.absent) || [];
  if (pendingValue && absent.length && ["need_warm","need_read","source_changed","stale_retry"].includes(code)) {
    const root=pendingValue.collision.canonical_repo_root;
    const names=absent.map(x=>JSON.stringify(x.path)+(x.absent?.replacement ?
      " (now resolves to "+JSON.stringify(path.relative(root,x.absent.replacement))+")" : ""));
    const reads=pendingValue.collision.stale_paths.filter(x=>!x.absent && !pendingValue.observed.has(x.path));
    detail[code]="TMF [missing]: previously read import candidate missing: "+names.join(", ")+
      ". Check the path or remove the import."+(reads.length ? " Read current: "+reads.map(x=>x.path).join(", ")+".":"");
  }
  const choice=pendingValue?.keep;
  if (choice && choice.generation===pendingValue?.generation && keepEnabled.has(config) &&
      ["need_warm","need_read","source_changed","stale_retry","unchanged_java_use"].includes(code)) {
    if (!absent.length && code==="stale_retry") detail[code]="TMF [stale_retry]: This is the previously blocked draft.";
    if (code==="unchanged_java_use") detail[code]="TMF [unchanged_java_use]: The changed dependency is still used.";
    const hint=(absent.length?' After checking,':' After reading,')+' revise or keep this draft with tmf_keep({"notice":"'+choice.notice+'"}), then retry.';
    detail[code]=detail[code].replace(" Return the indicated lines, then submit a revised edit.","").slice(0,MAX_REASON-hint.length)+hint;
  }
  const reason=`${detail[code]||`TMF dual gate [${code}] blocked.`} (notice ${Math.min(n,3)}/3; repeated detail is bounded)`.slice(0,MAX_REASON);
  return config.mode==="approval"?{requireApproval:{reason}}:{block:true,blockReason:reason};
}
function inspectPython(config:PluginConfig,request:object) {
  const proc=spawnSync(config.python||"python3",["-E","-s","-B",path.join(integrationRoot(config),"scripts/implicit_dependencies.py")],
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
function sameRequiredBlobs(value:Pending, verifiedTarget?:string): "same"|"changed"|"missing" {
  for (const item of value.collision.stale_paths) {
    const file=path.join(value.collision.canonical_repo_root,item.path);
    if (item.absent) {
      if (!stillAbsent(value.collision.canonical_repo_root,item.path,item.absent)) return "changed";
      continue;
    }
    // A repaired file may itself have been a stale file-level claim. Its
    // postimage, not its old version, was verified by the paired receipt.
    if (file!==verifiedTarget) {
      const current=blobSha(file);
      if (!current) return "missing";
      if (current!==item.current_source_blob) return "changed";
    }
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
    if (item.absent) continue;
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
/** Verify the returned interval before testing the declaration's anchor. */
export function actualReadCovers(result:any, params:Record<string,unknown>, item:StalePath, source:string):boolean {
  const page=verifiedPage(result,params,source,true);
  if (!page) return false;
  const total=source.length===0?0:source.split("\n").length-Number(source.endsWith("\n"));
  return coversAnchor({offset:page[0],limit:page[1]-page[0]+1},item,total);
}
function actionFingerprint(toolName:string,params:Record<string,unknown>,rel:string):string {
  const stable=(v:any):string=>Array.isArray(v)?`[${v.map(stable).join(",")}]`:v&&typeof v==="object"?`{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`:JSON.stringify(v);
  return crypto.createHash("sha256").update(stable({tool_name:toolName,path:rel,input:params})).digest("hex");
}
function dependencyMatch(value:Pending,tool:string,file:string|undefined):boolean {
  if (!file || !mutationTools.has(tool)) return false;
  return path.resolve(file)===path.join(value.collision.canonical_repo_root,value.collision.blocked_target_path) ;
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
  return file.endsWith(".java") || file.endsWith(".py") || isScriptInput(file);
}
function finishSourceRead(active:Pending,rel:string,text:string,digest:string,result:any,params:Record<string,unknown>,config:PluginConfig):void {
  const page=verifiedPage(result,params,text);
  if (!page || active.observed.has(rel)) return;
  if (result.details?.kind) active.nativeRead=true;
  const pages=mergePages(active.pages.get(rel)||[],page);
  active.pages.set(rel,pages);
  const count=Math.max(1,text.split("\n").length-(text.endsWith("\n")?1:0));
  const required=active.collision.stale_paths.filter(item=>item.path===rel);
  if (!required.every(item=>pages.some(([start,end])=>
    coversAnchor({offset:start,limit:end-start+1},item,count)))) return;
  const file=path.join(active.collision.canonical_repo_root,rel);
  if(isScriptInput(rel)) {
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
  // A dictionary is verified against the exact parser snapshot, not a
  // function claim. Mixed collisions still warm every non-dictionary anchor.
  const toWarm=required.filter(item=>!item.mapping_source);
  if ((implicit.length || toWarm.length!==required.length) && sameRequiredBlobs(active)!=="same") return;
  const refresh=()=>{
    if (!implicit.length) return;
    const moved=implicit.filter(e=>!e.current && !e.resource);
    if (moved.length) {
      const fresh=inspectPython(config,{root:active.collision.canonical_repo_root,refresh:moved});
      if (!fresh || blobSha(file)!==digest) throw Error("Unverified changed declaration");
      for(const item of moved) item.current=fresh[item.use]||null;
    }
  };
  if (toWarm.every(item=>item.implicit?.resource)) {
    refresh();
    active.observed.add(rel);
    active.sourceChanged=false;
    return;
  }
  const args=[path.join(integrationRoot(config),"scripts/local_warm.py"),active.collision.canonical_repo_root,
    rel,"--state-root",active.collision.canonical_state_root,"--expected-blob",digest];
  if (!pages.some(([start,end])=>start===1 && end>=count)) {
    const declarations=toWarm.map(item=>[item.qualname,item.anchor?.line_start,item.anchor?.line_end]);
    args.push("--declarations",JSON.stringify(declarations));
  }
  const proc=spawnSync(config.python||"python3",args,{
    encoding:"utf8",timeout:15000,env:{...process.env,TMF_WORKTREE:config.tmfRoot||path.resolve(integrationRoot(config),"../..")}});
  if (proc.status!==0) return;
  const warmed=JSON.parse(proc.stdout);
  // After a restart an interrupted first write can retain only its old
  // file blob. A data-only Python module has no function claims to warm.
  // Require a whole, version-bound read; never excuse a stale declaration.
  const recoveredFile=rel.endsWith(".py") && rel!==active.collision.blocked_target_path &&
    warmed.reason_code==="no_eligible_claims" && warmed.checked_claims===0 &&
    toWarm.every(item=>item.stored_blob && !item.qualname && !item.implicit && !item.anchor?.reliable) &&
    pages.some(([start,end])=>start===1 && end>=count) && sameRequiredBlobs(active)==="same";
  if ((warmed.all_fresh_now || recoveredFile) && warmed.blob===digest && blobSha(file)===digest) {
    refresh();
    active.observed.add(rel);
    active.sourceChanged=false;
  }
}

function mergeEvidence<T>(previous:T[],incoming:T[]):T[] {
  return [...new Map([...previous,...incoming].map(item=>[JSON.stringify(item),item] as const)).values()];
}

function targetOwner(session:string, scope:string, key:string, file:string) {
  // Reuse the atomic digest store, not the shared Python index. The same
  // chat key with a new host session ID is a different reader.
  return file.endsWith(".py")
    ? JSON.stringify(["python-target",scope,session,identities.get(key)?.sessionId])
    : session;
}

function pythonTargetHint(config:PluginConfig,repo:RepoConfig,rel:string,before:string,now:string) {
  try {
    const {repoRoot:root,stateRoot:state}=canonicalRepo(repo);
    if (!fs.existsSync(path.join(state,"index","claims.sqlite3"))) return "";
    const detail=inspectPython(config,{target_hint:true,root,state,rel,before,now});
    if (!detail || blobSha(path.join(root,rel))!==now) return "";
    if (typeof detail.changed==="string" && Number.isSafeInteger(detail.start) &&
        Number.isSafeInteger(detail.end) && detail.start>0 && detail.end>=detail.start)
      return " Changed function: "+JSON.stringify(detail.changed)+" (current lines "+detail.start+"-"+detail.end+").";
    if (detail.unchanged===true)
      return " Checked function token fingerprints are unchanged. Comments, formatting or code outside those functions may have changed.";
  } catch { /* optional detail must never turn a changed target into an allow */ }
  return "";
}

// Target-only drift requires a complete reread, not a rewritten draft.
function checkTargetBase(config:PluginConfig,file:string,rel:string,before:string,repo?:RepoConfig) {
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if (info && (!info.isFile() || fs.realpathSync(file)!==file)) return block(config,"engine_error");
  const current=info && blobSha(file);
  if (current===before) return;
  const hint=repo && current && file.endsWith(".py")
    ? pythonTargetHint(config,repo,rel,before,current) : "";
  const name=JSON.stringify(rel).slice(0,1200);
  const reason=info
    ? "TMF [need_read]: Target "+name+" changed since your last verified version."+hint+" Read the current file in full (pages are fine), then decide whether to keep or revise your edit."
    : "TMF [missing]: Target "+name+" is missing. Check for a deletion or move before recreating it.";
  return config.mode==="approval"?{requireApproval:{reason}}:{block:true,blockReason:reason};
}

function basisFor(repo:RepoConfig,session:string,file:string) {
  const {repoRoot:root,stateRoot:state}=canonicalRepo(repo);
  return workBasis(root,state,session,path.relative(root,file).split(path.sep).join("/"));
}

// Recompute from old bindings, not a persisted workflow. During an active
// retry the paired Read/keep checks below already guard these dependencies.
function compareBasis(check:ReturnType<typeof checkSource>,basis:ReturnType<typeof workBasis>,
                      repo:RepoConfig,file:string,event:any,withdrawn:Set<string>) {
  if (!basis.bindings.size) return;
  const {repoRoot:root,stateRoot:state}=canonicalRepo(repo);
  const incoming:Collision|undefined=check.status===2 ? check.decision : undefined;
  if (incoming?.schema_version!=="tmf.reflex.collision.v1" &&
      !(check.status===0 && check.decision?.decision==="allow")) throw Error("Unverified source");
  const paths=(incoming?.stale_paths||[]).filter(p=>p.absent||!isScript(file)||!basis.bindings.has(p.path));
  for (const [rel,before] of basis.bindings) {
    const dep=path.resolve(root,rel);
    if (canonicalPath(dep)!==dep) throw Error("Dependency moved");
    const current=blobSha(dep);
    // A dependency may disappear AFTER a normal content collision. Do
    // not recreate an impossible Read when the new import graph no longer
    // needs it. Never retire the durable basis before a verified receipt.
    if (!current && check.importsComplete && isScript(file) &&
        !paths.some(p=>p.path===rel) && absent(root,dep)) {
      withdrawn.add(rel);
      continue;
    }
    if (current!==before && !paths.some(p=>p.path===rel))
      paths.push({path:rel,stored_blob:before,current_source_blob:current});
  }
  if (!paths.length) {
    check.status=0;
    check.decision={decision:"allow"};
    return;
  }
  const rel=path.relative(root,file).split(path.sep).join("/");
  const fingerprint=actionFingerprint(event.toolName,event.params||{},rel);
  check.status=2;
  check.decision={...incoming,schema_version:"tmf.reflex.collision.v1",collision_id:fingerprint,
    canonical_repo_root:root,canonical_state_root:state,blocked_action_fingerprint:fingerprint,
    blocked_tool:event.toolName,blocked_target_path:rel,stale_paths:paths};
}

// A verified Read can inform another caller, never authorize a pending draft.
// Require all changes to be established source spans. Do not infer coverage
// from a refreshed index, a self-write or a prior whole-file work basis.
function coveredChanges(key:string,session:string,repo:RepoConfig,file:string,items:StalePath[]) {
  const scope=repoKey(repo), root=canonicalRepo(repo).repoRoot;
  const snapshots=new Map<string,{blob:string;lines:string[]}>();
  return items.length>0 && items.every(item=>{
    const edge=item.implicit, anchor=item.anchor;
    if (!edge?.current || edge.basis!=="source-v1" || edge.resource ||
        edge.path!==item.path || !item.path.endsWith(".py") || !item.current_source_blob ||
        !anchor?.reliable || !anchor.line_start || !anchor.line_end) return false;
    const read=sourcePages.get(scopedKey(key,session,scope,item.path));
    if (!read?.nativePages?.some(([a,b])=>coversAnchor({offset:a,limit:b-a+1},item))) return false;
    let snapshot=snapshots.get(item.path);
    if (!snapshot) {
      const dep=path.resolve(root,item.path);
      if (dep===file || !inside(dep,root) || fs.realpathSync(dep)!==dep ||
          fs.statSync(dep).size>1048576) return false;
      const bytes=fs.readFileSync(dep);
      if (crypto.createHash("sha256").update(bytes).digest("hex")!==read.sha) return false;
      const blob=crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
      snapshot={blob,lines:bytes.toString("utf8").split(/(?<=\n)/)};
      snapshots.set(item.path,snapshot);
    }
    if (snapshot.blob!==item.current_source_blob) return false;
    // Require the exact lines hashed by the parser, even if its anchor
    // and the observed function were obtained from different snapshots.
    const span=snapshot.lines.slice(anchor.line_start-1,anchor.line_end).join("");
    return crypto.createHash("sha256").update(span).digest("hex")===edge.current;
  });
}
function stillCovered(root:string,reused:ReusedReads) {
  const checked=new Map<string,string>();
  for (const {key,generation} of reused.values())
    if (recordedCallers.get(key)!==generation || pending.has(key)) return false;
  for (const {items} of reused.values()) for (const item of items) {
    const dep=path.join(root,item.path);
    const blob=checked.get(dep) ?? blobSha(dep);
    if (!blob || blob!==item.current_source_blob || canonicalPath(dep)!==dep) return false;
    checked.set(dep,blob);
  }
  return true;
}

function checkTarget({event,file,repo}:RoutedTarget,cwd:string,config:PluginConfig,ctx:HookContext,request:Preparation,pythonTarget?:string):any {
  const toolName=String(event.toolName||"").toLowerCase(), params=event.params||{};
  const identity=request.identity;
  const session=JSON.parse(identity)[0] as string;
  const key=pendingKey(identity,session,repo,file);
  const active=pending.get(key);

  if (toolName==="read") {
    const candidates:ReadCandidate[]=[];
    const scope=repoKey(repo);
    let hasPending=false;
    for (const [key,active] of pending) {
      if (active.session!==session || active.sessionId!==identities.get(identity)?.sessionId || active.repoKey!==scope) continue;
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
      const check=checkSource(event,cwd,config,repo,session,request.identity);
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
    // Script observations are exclusively from the paired Read result. The
    // Python file-claim hook has no JS/TS language and cannot validate them.
    if (hasPending || file.endsWith(".py") || isScriptInput(file)) return undefined;
  }

  let resolved:ReturnType<typeof checkSource>|undefined;
  if (active && isScript(file) && dependencyMatch(active,toolName,file)) {
    // Re-resolve once per submission. Never apply a choice to a new set of
    // missing imports, or require a Read of a file that cannot be read.
    resolved=checkSource(event,cwd,config,repo,session,request.identity);
    if (resolved.status!==0 && resolved.status!==2) return block(config,"engine_error");
    const missing=(items:StalePath[])=>items.flatMap(x=>x.absent ? [x.absent.key,x.absent.stamp] : []);
    const old=missing(active.collision.stale_paths);
    const current=missing(resolved.decision?.stale_paths||[]);
    if (JSON.stringify(old)!==JSON.stringify(current) ||
        active.collision.stale_paths.some(x=>!x.absent &&
          !fs.existsSync(path.join(active.collision.canonical_repo_root,x.path)))) {
      // Rediscover against the saved work basis below, including unrelated
      // changes that have not been committed. Invalidate the old generation.
      pending.delete(key);
    } else if (current.length) {
      const draft=projectedDraft(toolName,params,active.collision.canonical_repo_root,cwd,file);
      if (!draft) return block(config,"draft_unverified",active);
      if (!active.keep?.accepted || active.keep.draft!==draft || active.keep.base!==keepBase(file)) {
        offerKeep(config,active,file,draft);
        return block(config,"need_read",active);
      }
      // Only suppress the exact confirmed absences. Ordinary changed files
      // must still go through the paired Read and retry checks.
      const other=resolved.decision.stale_paths.filter((p:StalePath)=>!p.absent);
      resolved=other.length ? {status:2,decision:{...resolved.decision,stale_paths:other}} :
        {status:0,decision:{decision:"allow"}};
    }
  }
  if (active && pending.get(key)===active && dependencyMatch(active,toolName,file)) {
    const state=sameRequiredBlobs(active);
    if (state==="missing") return block(config,"missing",active);
    if (state==="changed") rearmSource(active);
    if (active.sourceChanged) {
      if (keepEnabled.has(config)) {
        const draft=projectedDraft(toolName,params,active.collision.canonical_repo_root,cwd,file);
        if (draft && active.blockedDrafts.has(draft)) offerKeep(config,active,file,draft);
      }
      return block(config,state==="changed"?"source_changed":"need_warm",active);
    }
    const check=resolved ?? checkSource(event,cwd,config,repo,session,request.identity,pythonTarget);
    if (check.status===2) {
      const incoming=check.decision as Collision;
      if (incoming?.schema_version==="tmf.reflex.collision.v1") {
        if (isScript(file) || file.endsWith(".py")) {
          try { basisFor(repo,session,file).retain(incoming.stale_paths.filter(x=>!x.absent)); }
          catch { return block(config,"engine_error"); }
        }
        const previous=active.collision;
        const uses=mergeEvidence(previous.java_uses || [],incoming.java_uses || []);
        const script=isScript(file);
        const paths=script ? previous.stale_paths.concat(incoming.stale_paths.filter(dep=>
          !previous.stale_paths.some(old=>old.path===dep.path))) :
          uses.length ? mergeEvidence(previous.stale_paths,incoming.stale_paths) : incoming.stale_paths;
        const additional=uses.length!==(previous.java_uses?.length || 0) ||
          ((script || uses.length>0) && paths.length>previous.stale_paths.length);
        // While waiting on the same script evidence, a need_read response
        // defers review; it is not a new collision against the revised text.
        // Preserve every actual collision draft (including a new dependency)
        // across retries and tools. Read alone does not express a choice.
        if (script && !additional && toolName===previous.blocked_tool &&
            incoming.stale_paths.every(dep=>!active.observed.has(dep.path) &&
              previous.stale_paths.some(p=>p.path===dep.path && p.current_source_blob===dep.current_source_blob))) {
          return block(config,"need_read",active);
        }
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
      offerKeep(config,active,file,draft);
      return block(config,"need_warm",active);
    }
    if (check.status!==0 || check.decision?.decision!=="allow") return block(config,"engine_error",active);
    const required=new Set(active.collision.stale_paths.filter(x=>!x.absent).map(x=>x.path));
    if ([...required].some(p=>!active.observed.has(p))) return block(config,"need_read",active);
    const rel=path.relative(canonicalRepo(repo).repoRoot,file).split(path.sep).join("/");
    const draft=projectedDraft(toolName,params,active.collision.canonical_repo_root,cwd,file);
    if (draft===undefined) return block(config,"draft_unverified",active);
    const choice=active.keep;
    const keep=keepEnabled.has(config) && choice?.accepted && choice.generation===active.generation && choice.draft===draft &&
      choice.base===keepBase(file) ? choice : undefined;
    if (!keep && active.blockedDrafts.has(draft)) {
      offerKeep(config,active,file,draft);
      return block(config,"stale_retry",active);
    }
    const uses=active.collision.java_uses;
    if (uses?.length && !keep) {
      try {
        const proof=observation(config,repo,{action:"retry_uses",path:rel,tool:toolName,args:params,cwd,expected:draft,uses});
        if (proof.retained===true) {
          // With an explicit decision channel, the verified read still counts.
          if (keepEnabled.has(config)) {
            offerKeep(config,active,file,draft);
            return block(config,"unchanged_java_use",active);
          }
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
    request.candidates.push({pendingKey:key,generation:active.generation,file,draft,keep});
    return undefined;
  }

  const check=resolved ?? checkSource(event,cwd,config,repo,session,request.identity,pythonTarget);
  if (check.decision?.decision==="engine_error") return block(config,"engine_error");
  if ((isScript(file) || (file.endsWith(".java") && process.env.TMF_JAVA_CLASSPATH)) && mutationTools.has(toolName) &&
      !(check.status===0 && check.decision?.decision==="allow") &&
      !(check.status===2 && check.decision?.schema_version==="tmf.reflex.collision.v1")) return block(config,"engine_error");
  if (mutationTools.has(toolName) && (isScript(file) || file.endsWith(".py"))) {
    try {
      const basis=basisFor(repo,session,file);
      const withdrawn=new Set<string>();
      const generation=recordedCallers.get(key);
      if (generation && !active && !basis.bindings.size && file.endsWith(".py") && check.status===2 &&
          check.decision?.schema_version==="tmf.reflex.collision.v1" &&
          coveredChanges(identity,session,repo,file,check.decision.stale_paths)) {
        request.reused.set(file,{key,generation,items:check.decision.stale_paths});
        return undefined;
      }
      compareBasis(check,basis,repo,file,event,withdrawn);
      if (check.status===2 && check.decision?.schema_version==="tmf.reflex.collision.v1")
        basis.retain(check.decision.stale_paths.filter((x:StalePath)=>!x.absent));
      // Reversion removes the mismatch, not the need for a verified receipt.
      // There is no in-memory pending candidate on this path after a restart.
      else if (basis.bindings.size && check.status===0 && check.decision?.decision==="allow")
        request.restored.push({file,pendingKey:key,basis,withdrawn});
    } catch { return block(config,"engine_error"); }
  }
  if (check.status!==2 || check.decision?.schema_version!=="tmf.reflex.collision.v1") return undefined;
  const collision=check.decision as Collision;
  if (session) {
    collision.session_identity=session; collision.run_identity=event.runId||ctx.runId||null;
    const draft=projectedDraft(toolName,params,collision.canonical_repo_root,cwd,file);
    const now=Date.now(), value:Pending={generation:Symbol("pending-generation"),ttlMs:config.pendingTtlMs||DEFAULT_TTL_MS,collision,session,sessionId:identities.get(identity)?.sessionId,cleanupKey:ctx.sessionKey ?? event.sessionKey,repoKey:repoKey(repo),createdAt:now,expiresAt:now+(config.pendingTtlMs||DEFAULT_TTL_MS),notices:0,observed:new Set(),pages:new Map(),blockedDrafts:new Set(draft===undefined?[]:[draft]),sourceChanged:false};
    offerKeep(config,value,file,draft);
    recordedCallers.delete(key);
    pending.set(key,value);
    expire(); // a reused map slot must not retain the previous generation

    return block(config,"need_warm",value);
  }
  return block(config,"need_warm");
}

function finishRead(key:string,event:any,cwd:string,config:PluginConfig):void {
  const candidates=reads.get(key); reads.delete(key);
  if (!candidates || event.error!=null) return;
  for (const candidate of candidates) {
    const active=pending.get(candidate.pendingKey); if(!active || active.generation!==candidate.generation) continue;
    if (resolveFile(event.params||{},cwd)!==candidate.file ||
        !readWindow(candidate.params) || readWindow(event.params||{})!==readWindow(candidate.params)) continue;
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
}
// Only verified intervals are held here, never file contents or fragments across versions.
const sourcePages=new Map<string,{session:string;sessionId?:string;sha:string;pages:[number,number][];nativePages?:[number,number][];blob?:string}>();
function verifiedSources(key:string,session:string,scope:string,suffix:string,omit?:string) {
  const instance=identities.get(key)?.sessionId ?? null;
  const entries=[];
  for (const [id,source] of sourcePages) {
    if (source.session!==session) continue;
    const [,owner,rel,reader]=JSON.parse(id);
    if (reader===instance && owner===scope && rel!==omit && rel.endsWith(suffix))
      entries.push([rel,{sha:source.sha,pages:source.pages}] as const);
  }
  return entries;
}
const currentTasks=new Map<string,string>();
function observation(config:PluginConfig,repo:RepoConfig,record:any):any {
  const root=config.tmfRoot||path.resolve(integrationRoot(config),"../..");
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot(config),"scripts/java_observation.py")],{
    input:JSON.stringify({...record,repo:repo.repoRoot,state:canonicalRepo(repo).stateRoot}),encoding:"utf8",timeout:60000,
    env:{...process.env,TMF_WORKTREE:root,PYTHONPATH:root,PYTHONDONTWRITEBYTECODE:"1"}});
  if (proc.status!==0) throw Error("TMF Java observation failed: "+String(proc.stderr||proc.error).slice(-350));
  return JSON.parse(proc.stdout);
}
function sourceTarget(event:any,cwd:string,config:PluginConfig){
  const file=resolveFile(event.params||{},cwd);if(!file)return;
  const scriptRead=isScriptInput(file) && String(event.toolName||"").toLowerCase()==="read";
  const python=file.endsWith(".py") && (event.toolName==="read" || mutationTools.has(String(event.toolName).toLowerCase()));
  if (python && (canonicalPath(file)!==file || (fs.existsSync(file) && (!fs.statSync(file).isFile() || fs.statSync(file).size>1048576)))) return;
  if(!scriptRead && !python && (path.extname(file)!==".java" || !process.env.TMF_JAVA_CLASSPATH))return;
  if(scriptRead && (!fs.existsSync(file) || canonicalPath(file)!==file || !fs.statSync(file).isFile()))return;
  const repo=route(file,config.repos||[]);if(!repo)return;
  return {repo,file,rel:path.relative(canonicalRepo(repo).repoRoot,file).split(path.sep).join("/")};
}
function recordSource(key:string, event:any, config:PluginConfig, target:NonNullable<ReturnType<typeof sourceTarget>>,
                      attempt:SourceAttempt, deferred?: Array<()=>void>) {
  if (attempt.scope!==repoKey(target.repo) || attempt.path!==target.rel || event.error!=null) return false;
  const action=attempt.tool==="read"?"read":"write";
  if (attempt.expected==='absent') return action==='write' && !fs.existsSync(target.file);
  if (!fs.existsSync(target.file)) return;
  const bytes=fs.readFileSync(target.file);
  if(crypto.createHash("sha256").update(bytes).digest("hex")!==attempt.expected)return;
  const session=JSON.parse(key)[0] as string;
  let ranges:[number,number][]|undefined;
  if(action==="read") {
    const source=bytes.toString("utf8"),params=event.params||{};
    if(!session || !Buffer.from(source).equals(bytes) || !attempt.window || attempt.window!==readWindow(params)) return false;
    const page=verifiedPage(event.result,params,source);
    if(!page) {
      rejected.read++;
      const owner=identities.get(key);
      if (owner && target.repo.readReceiptChars)
        advisories.get(config)?.add(owner,"Read page not verified. Retry with a smaller line limit; a clipped or partial line cannot count as read.");
      return false;
    }
    const id=scopedKey(key,session,attempt.scope,target.rel),prior=sourcePages.get(id);
    const pages=mergePages(prior?.sha===attempt.expected ? prior.pages : [],page);
    const count=source.split("\n").length-(source.endsWith("\n")?1:0);
    sourcePages.delete(id);
    const complete=pages[0][0]===1 && pages[0][1]>=count;
    if(!complete || !isScriptInput(target.file)) {
      if(sourcePages.size>=RECEIPT_IDENTITY_CAPACITY) sourcePages.delete(sourcePages.keys().next().value!);
      // Keep the existing work-basis format. Hash only verified, complete bytes.
      // Pages describe the latest version. A partial page of a newer
      // version cannot replace the last complete first-use witness.
      let blob=prior?.blob;
      if (complete && target.file.endsWith(".py")) {
        const digest=crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
        const {stateRoot,sourceRollout}=canonicalRepo(target.repo);
        const owner=targetOwner(session,attempt.scope,key,target.file);
        if (sourceRollout==="active" || observedScript(stateRoot,owner,target.rel))
          rememberScript(stateRoot,owner,target.rel,digest);
        if (sourceRollout==="active") blob=digest;
      }
      // Self-writes can carry a baseline, but cannot supply a Read page.
      const nativePages=mergePages(prior?.sha===attempt.expected ? prior.nativePages??[] : [],page);
      sourcePages.set(id,{session,sessionId:identities.get(key)?.sessionId,sha:attempt.expected,pages,nativePages,blob});
    }
    if(target.file.endsWith(".py") || !complete) ranges=pages;
    if(isScriptInput(target.file)) {
      if(!ranges) {
        const digest=crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
        const {stateRoot,sourceRollout}=canonicalRepo(target.repo);
        // Freeze discovery, NOT comparison or verified rereads. Lookup is
        // domain-separated by state, session and path, never by rollout mode.
        if (isScript(target.file) || sourceRollout==="active" || observedScript(stateRoot,session,target.rel))
          rememberScript(stateRoot,session,target.rel,digest);
      }
      return false;
    }
  }
  if(target.file.endsWith(".py")) {
    if(action==="write" && bytes.length<=1048576) {
      const id=scopedKey(key,session,attempt.scope,target.rel);
      const prior=sourcePages.get(id);
      if (prior?.blob && prior.blob===attempt.beforeBlob) {
        const blob=crypto.createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
        const source=bytes.toString("utf8");
        const count=source.split("\n").length-Number(source.endsWith("\n"));
        deferred?.push(()=>{
          if (sourcePages.get(id)===prior)
            sourcePages.set(id,{session,sessionId:identities.get(key)?.sessionId,sha:attempt.expected,blob,pages:count ? [[1,count]] : []});
        });
      }
      const {repoRoot:root,stateRoot:state}=canonicalRepo(target.repo);
      const entries=verifiedSources(key,session,attempt.scope,".py",target.rel);
      const caller=pendingKey(key,session,target.repo,target.file);
      const previous=effectiveEdges(state,session,target.rel,attempt.reused ? undefined : pending.get(caller),attempt.reused);
      if(!entries.length && !previous.length) return false;
      // Cold workspaces have no file gate. Do not mint a new protocol
      // dependency the not_warmed hook would be unable to check next time.
      const discover=target.repo.sourceRollout==="active" && fs.existsSync(path.join(state,"claims"));
      // Scope first; candidate budgeting belongs in Python, after seeing uses.
      // Pass only digest/range metadata from the bounded verified read cache.
      const result=inspectPython(config,{root,rel:target.rel,expected:attempt.expected,
        protocols:discover,basis:"source-v1",report_limits:true,
        python_script_entry:scriptEntry(target.repo,target.rel),
        reads:Object.fromEntries(discover ? entries : entries.slice(-64)),previous});
      const edges=result?.edges;
      if (result?.unchecked?.examples)
        deferred?.push(()=>reportLimit(config,key,target.rel,"record",result.unchecked));
      if(edges && (edges.length || previous.length)) {
        // Inspection can run out of process. Commit only after every sibling
        // and the upstream versions have been checked again.
        const data=JSON.stringify(edges);
        deferred?.push(()=>{
          rememberScript(state,session,target.rel,data,"python-observed");
          recordedCallers.delete(caller);
          if (edges.some((edge:PythonEdge)=>edge.basis==="source-v1")) {
            if (recordedCallers.size>=RECEIPT_IDENTITY_CAPACITY)
              recordedCallers.delete(recordedCallers.keys().next().value!);
            recordedCallers.set(caller,Symbol("recorded-caller"));
          }
        });
      }
    }
    return false;
  }
  observation(config,target.repo,{action,path:target.rel,sha:attempt.expected,ranges,task:currentTasks.get(session)||""});
  return action==="write";
}
function stillRestored(root:string,restored:RestoredBasis[]) {
  return restored.every(({pendingKey,basis,withdrawn})=>!pending.has(pendingKey) &&
    [...basis.bindings].every(([rel,before])=>withdrawn.has(rel)
      ? absent(root,path.join(root,rel)) : blobSha(path.join(root,rel))===before));
}

function prepareMutation(key:string,event:any,items:any[],cwd:string,config:PluginConfig,{candidates,restored,reused}:Preparation,
                         bases:Map<string,string>) {
  const observations=new Set<string>();
  for (const item of items) {
    const target=sourceTarget(item,cwd,config);
    if (target) observations.add(target.file);
  }
  if (!candidates.length && !restored.length && !observations.size && !bases.size) return;
  const file=candidates[0]?.file ?? restored[0]?.file ?? observations.values().next().value ?? bases.keys().next().value!;
  const repo=route(file,config.repos||[]);
  if (!repo) throw Error("Missing mutation scope");
  const root=repo.repoRoot, scope=repoKey(repo), tool=String(event.toolName).toLowerCase();
  const params=event.params||{};
  // Only carry a complete observation across a self-write if the actual
  // edit input is still the version read by this session. mutationPlan
  // rechecks the exact input used to project edits and patch hunks.
  const watched=new Map(bases);
  const session=JSON.parse(key)[0] as string;
  for (const target of observations) {
    if (!target.endsWith(".py")) continue;
    const rel=path.relative(root,target).split(path.sep).join("/");
    const prior=sourcePages.get(scopedKey(key,session,scope,rel));
    if (prior?.blob && blobSha(target)===prior.blob) watched.set(target,prior.blob);
  }
  const plan=mutationPlan(tool,params,root,cwd,file,watched);
  for (const target of plan.expected.keys()) {
    const owner=route(target,config.repos||[]);
    if (!owner || repoKey(owner)!==scope) throw Error("Ambiguous mutation scope");
  }
  if (candidates.some(c=>plan.expected.get(c.file)!==c.draft)) throw Error("Draft changed during dispatch");
  // Dependency checks may have taken time since the first target comparison.
  for (const [target,before] of bases) {
    const refused=checkTargetBase(config,target,path.relative(root,target),before);
    if (refused) return refused;
  }
  for (const {items} of reused.values()) {
    if (items.some(item=>plan.expected.has(path.join(root,item.path))))
      return block(config,"split_dependency");
  }
  if (!stillRestored(root,restored) || !stillCovered(root,reused)) return block(config,"source_changed");
  // No choice is spent when a sibling blocks the patch. Recheck the entire
  // batch before consuming any choices, never restore them on a failed write.
  for (const c of candidates) {
    if (!c.keep) continue;
    const active=pending.get(c.pendingKey);
    if (!active || active.keep!==c.keep || active.generation!==c.generation ||
        keepBase(c.file)!==c.keep.base || sameRequiredBlobs(active)!=="same") {
      if (active) delete active.keep;
      return block(config,"source_changed",active);
    }
  }
  const fingerprint=actionFingerprint(tool,params,cwd);
  for (const c of candidates) {
    const active=pending.get(c.pendingKey);
    if (active) delete active.keep;
  }
  mutations.set(key,{root,scope,plan,reused,candidates,observations,restored,fingerprint});
}

function finishMutation(key:string, event:any, cwd:string, config:PluginConfig):number|undefined {
  const batch=mutations.get(key); mutations.delete(key);
  if (!batch) return;
  const {root,scope,plan,candidates,observations,restored}=batch;
  const tool=String(event.toolName).toLowerCase(), params=event.params||{};
  const receipt=mutationReceipt(tool,params,event.result,root,plan);
  if (event.error!=null || !receipt || actionFingerprint(tool,params,cwd)!==batch.fingerprint) {
    rejected.receipt++; return;
  }
  for (const file of plan.expected.keys()) {
    const repo=route(file,config.repos||[]);
    if (!repo || repoKey(repo)!==scope) { rejected.receipt++; return; }
  }
  if (plan.changed && candidates.some(c=>!plan.changed!.has(c.file))) {
    rejected.receipt++; return;
  }
  if (restored.some(r=>!plan.expected.has(r.file) || (plan.changed && !plan.changed.has(r.file)))) {
    rejected.receipt++; return;
  }
  const verified=matchesPostimages(root,plan.expected);
  // The original bare Edit adapter supplied only a literal acknowledgement.
  // Never extend that weaker interface to native reads, scripts, Java, new
  // receipt formats, or source observations.
  const legacy=receipt==="legacy-edit" && identities.get(key)?.sessionId===undefined &&
    candidates.length===1 && !candidates[0].keep && !isScript(candidates[0].file) && !candidates[0].file.endsWith(".java") &&
    !pending.get(candidates[0].pendingKey)?.nativeRead && Array.isArray(params.edits);
  if (!verified && !legacy) { rejected.postimage++; return; }
  for (const c of candidates) {
    const active=pending.get(c.pendingKey);
    if (!active || active.generation!==c.generation) return;
    if (sameRequiredBlobs(active,verified ? c.file : undefined)!=="same") {
      rejected.upstream++; return;
    }
  }
  if (!stillCovered(root,batch.reused)) { rejected.upstream++; return; }
  const confirmed=new Set<string>();
  const deferred: Array<()=>void>=[];
  if (verified && observations.size) {
    for (const item of patchEvents(event)) {
      const target=sourceTarget(item,cwd,config);
      if (!target || !observations.has(target.file) || (plan.changed && !plan.changed.has(target.file))) continue;
      const expected=plan.expected.get(target.file);
      const beforeBlob=plan.scripts?.get(target.file)?.before;
      if (expected && recordSource(key,item,config,target,{path:target.rel,scope,tool,expected,beforeBlob,reused:batch.reused.get(target.file)?.items},deferred))
        confirmed.add(target.file);
    }
  }
  if (candidates.some(c=>pending.get(c.pendingKey)?.collision.java_uses?.length && !confirmed.has(c.file))) return;
  // Python/Java bookkeeping can run out of process. Check the targets and
  // upstream again if that work took place while a recovery was in flight.
  if (verified && observations.size && (candidates.length || restored.length || deferred.length)) {
    if (!matchesPostimages(root,plan.expected)) { rejected.postimage++; return; }
    if (candidates.some(c=>sameRequiredBlobs(pending.get(c.pendingKey)!,c.file)!=="same")) {
      rejected.upstream++; return;
    }
  }
  if (!stillRestored(root,restored) || !stillCovered(root,batch.reused)) { rejected.upstream++; return; }
  // Use only the planned digest, never an unverified later disk read. Each
  // verified edit advances its author's existing basis, not any other reader's.
  if (verified && plan.scripts) {
    const session=JSON.parse(key)[0] as string;
    for (const [file,{before,after}] of plan.scripts) {
      if (plan.changed && !plan.changed.has(file)) continue;
      const repo=route(file,config.repos||[]);
      if (!repo || repoKey(repo)!==scope) return;
      const rel=path.relative(root,file).split(path.sep).join("/");
      try { refreshScript(canonicalRepo(repo).stateRoot,targetOwner(session,scope,key,file),rel,before,after); }
      catch { rejected.postimage++; return; }
    }
  }
  if (verified) {
    try {
      for (const commit of deferred) commit();
      for (const item of restored) item.basis.release();
      for (const c of candidates) {
        if (!isScript(c.file) && !c.file.endsWith(".py")) continue;
        const active=pending.get(c.pendingKey)!;
        for (const dep of active.collision.stale_paths) if (dep.absent)
          rememberScript(active.collision.canonical_state_root,active.session,dep.absent.key,dep.absent.stamp,"script-absence");
        basisFor(route(c.file,config.repos||[])!,active.session,c.file).release();
      }
    } catch { rejected.postimage++; return; }
  }
  // Release only after all targets, including non-pending patch siblings, agree.
  for (const c of candidates) pending.delete(c.pendingKey);
  return verified ? candidates.length : undefined;
}

export function runPreToolUse(event:any,cwd:string,config:PluginConfig,ctx:HookContext={}):any {
  expire();
  const tool=String(event.toolName||"").toLowerCase();
  if (!touchTools.has(tool)) return;
  const items=patchEvents(event), targets:RoutedTarget[]=[];
  for (const item of items) {
    const file=resolveFile(item.params||{},cwd);
    if (!file) continue;
    try {
      const repo=route(file,config.repos||[]);
      if (repo) targets.push({event:item,file,repo});
    } catch { return block(config,"state_root_error"); }
  }
  if (!targets.length) return;
  const key=callKey(ctx,event);
  const error=reserveIdentity(key,tool,ctx.sessionId??event.sessionId,ctx.sessionKey??event.sessionKey);
  if (error || !key) return identityBlock(error||"identity_missing_or_mismatched");
  let dispatched=false;
  try {
    const decision=prepareCall(key,tool,targets,items,event,cwd,config,ctx);
    dispatched=!decision?.block && !decision?.requireApproval;
    return decision;
  } finally {
    if (!dispatched) releaseIdentity(key);
  }
}

function prepareCall(key:string,tool:string,targets:RoutedTarget[],items:any[],event:any,cwd:string,
                     config:PluginConfig,ctx:HookContext):any {
  // Explicit read-only diagnostic, after normal routing and call identity.
  // Never synthesize read evidence or intercept a real file.
  if (tool==="read" && targets.length===1) {
    const {file,repo}=targets[0];
    const {repoRoot,stateRoot}=canonicalRepo(repo);
    const probe=/^\.tmf-route-([0-9a-f]{32})\.txt$/.exec(path.relative(repoRoot,file));
    if (probe && !fs.lstatSync(file,{throwIfNoEntry:false})) {
      const claims=fs.existsSync(path.join(stateRoot,"claims"))?"present":"absent";
      return {block:true,blockReason:"TMF [route_v1] "+probe[1]+" mode="+(config.mode||"block")+
        " keep="+keepEnabled.has(config)+" claims_dir="+claims+" source_rollout="+canonicalRepo(repo).sourceRollout+"; route only, not a verified write"};
    }
  }
  let attempt:SourceAttempt|undefined;
  let adjusted:Record<string,unknown>|undefined;
  if (tool==="read") {
    const target=sourceTarget(event,cwd,config);
    if (target && fs.existsSync(target.file)) {
      const bytes=fs.readFileSync(target.file);
      const expected=crypto.createHash("sha256").update(bytes).digest("hex");
      const budget=target.repo.readReceiptChars;
      if (budget && bytes.length<=1048576) {
        const text=bytes.toString("utf8");
        const limit=Buffer.from(text).equals(bytes) ? fitReadLimit(text,event.params,budget) : undefined;
        if (limit!==undefined) {
          adjusted={...event.params,limit};
          // The pending reread and the source attempt must describe the
          // same effective window the host dispatches to the native reader.
          targets[0]={...targets[0],event:{...event,params:adjusted}};
        }
      }
      attempt={path:target.rel,tool,expected,scope:repoKey(target.repo),
        window:readWindow(adjusted??event.params??{})};
    }
  }
  const request:Preparation={reused:new Map(),identity:key,candidates:[],restored:[]};
  const bases=new Map<string,string>();
  if (mutationTools.has(tool)) {
    const session=JSON.parse(key)[0] as string;
    for (const {file,repo} of targets) {
      if (!isScriptInput(file) && !file.endsWith(".py")) continue;
      try {
        const {repoRoot,stateRoot}=canonicalRepo(repo);
        const rel=path.relative(repoRoot,file).split(path.sep).join("/");
        const before=observedScript(stateRoot,targetOwner(session,repoKey(repo),key,file),rel);
        if (!before) continue;
        const refused=checkTargetBase(config,file,rel,before,repo);
        if (refused) return refused;
        bases.set(file,before);
      } catch { return block(config,"engine_error"); }
    }
  }
  for (const target of targets) {
    const refused=checkTarget(target,cwd,config,ctx,request,
      target.file.endsWith(".py") ? bases.get(target.file) : undefined);
    if (refused) return refused;
  }
  // A multi-file patch has one real identity. No after-call authority is saved
  // until every target passes its own gate.
  if (tool==="read") {
    if (attempt) sourceAttempts.set(key,attempt);
    return adjusted ? {params:adjusted} : undefined;
  }
  try {
    return prepareMutation(key,event,items,cwd,config,request,bases);
  } catch {
    rejected.projection++;
    if (request.reused.size || request.candidates.length || request.restored.length || bases.size) return block(config,"draft_unverified");
  }
}
export function runAfterToolCall(event:any,cwd:string,config:PluginConfig,ctx:HookContext={},
                                 debug?:(message:string)=>void):void {
  expire();
  const key=callKey(ctx,event);
  if (!key) return;
  const owner=identities.get(key);
  if (!owner || owner.sessionId!==(ctx.sessionId??event.sessionId) ||
      owner.tool!==String(event.toolName||"").toLowerCase()) return;
  try {
    if (!owner.tainted) completeCall(key,owner.tool,event,cwd,config,debug);
  } finally {
    releaseIdentity(key);
  }
}
function completeCall(key:string,tool:string,event:any,cwd:string,config:PluginConfig,
                      debug?: (message:string)=>void) {
  if (tool!=="read") {
    const count=finishMutation(key,event,cwd,config);
    if (count) debug?.("TMF verified "+tool+" receipt and postimages; cleared "+count+" pending target(s).");
    return;
  }
  const attempt=sourceAttempts.get(key); sourceAttempts.delete(key);
  const target=attempt && sourceTarget(event,cwd,config);
  if (attempt && target) recordSource(key,event,config,target,attempt);
  finishRead(key,event,cwd,config);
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
  const sessionId=ctx.sessionId ?? event?.sessionId;
  currentTasks.delete(session);
  for(const key of recordedCallers.keys()){
    const [owner,,,instance]=JSON.parse(key);
    if(owner===session && (!sessionId || !instance || instance===sessionId)) recordedCallers.delete(key);
  }
  for(const [id,entry] of sourcePages)
    if(entry.session===session && (!sessionId || !entry.sessionId || entry.sessionId===sessionId)) sourcePages.delete(id);
  for (const [id,owner] of identities) {
    // A fallback sessionId can equal another session's explicit key.
    // Only retire a slot on a matching lifecycle, not a guessed alias.
    if (owner.sessionKey!==session) continue;
    if (owner.sessionId===sessionId) releaseIdentity(id);
    else if (!owner.sessionId || !sessionId) {
      sourceAttempts.delete(id);
      mutations.delete(id);
    }
  }
  for(const [key,value] of pending)
    if(value.cleanupKey===session && (!sessionId || !value.sessionId || value.sessionId===sessionId)) pending.delete(key);
  expire(); // Discard read candidates for every removed target.

}
export function debugState():any { expire(); return {pending:pending.size,reads:reads.size,mutations:[...mutations.values()].filter(b=>b.candidates.length).length}; }
/** Clear transient state only. Never reopen a previously seen receipt tuple. */
export function resetState():void { pending.clear(); reads.clear(); mutations.clear(); sourceAttempts.clear(); sourcePages.clear(); recordedCallers.clear(); currentTasks.clear(); }
export function debugReceiptIdentityState():any { return {size:identities.size,capacity:RECEIPT_IDENTITY_CAPACITY}; }

export function runSessionStart(repo:RepoConfig,config:PluginConfig):string|undefined {
  const stateRoot=canonicalRepo(repo).stateRoot!; if(!fs.existsSync(stateRoot)) return undefined;
  const proc=spawnSync(config.python||"python3",[path.join(integrationRoot(config),"hooks","session_start.py"),"--repo",path.resolve(repo.repoRoot),"--state-root",stateRoot,"--json"],{encoding:"utf8"});
  if(proc.status!==0)return undefined; try{return JSON.parse(proc.stdout).injection||undefined}catch{return undefined}
}
function register(api:any,build:"prepare-only"|"opt-in"|"engine"){
  const config:PluginConfig={...api.pluginConfig}; if(config.enabled===false)return;
  bindInstallation(api,config);
  // Snapshot the policy once. A late receipt must not pick up a live flag flip.
  if (config.repos) config.repos=config.repos.map(repo=>{
    canonicalRepo(repo); // validate before applying a build ceiling
    const requested=repo.sourceRollout ?? (build==="engine"?"active":"prepare");
    const sourceRollout=build==="prepare-only"?"prepare":requested;
    if (requested!==sourceRollout)
      api.logger?.warn?.("TMF prepare-only build: sourceRollout=active capped at prepare");
    return {...repo,sourceRollout,...(repo.pythonScriptEntries &&
      {pythonScriptEntries:Object.freeze([...repo.pythonScriptEntries])})};
  });
  const cwd=(()=>{try{return api.runtime.agent.resolveAgentWorkspaceDir(api.config)||process.cwd()}catch{return process.cwd()}})();
  const workspace=workspacePaths(cwd).physical;
  const managed=config.repos?.some(repo=>inside(canonicalRepo(repo).repoRoot,workspace));
  const moved=()=>managed && workspacePaths(cwd).physical!==workspace;
  const keepCalls:KeepCalls=new WeakMap();
  if (config.mode!=="approval" && typeof api.registerTool==="function" && config.repos?.length) {
    api.registerTool((ctx:HookContext)=>keepTool(config,ctx,keepCalls),{name:"tmf_keep"});
    keepEnabled.add(config);
  }
  const notices=advisoryQueue(api.logger);
  advisories.set(config,notices);
  api.on("before_prompt_build",async(event:any,ctx:any)=>{
    const session=sessionIdentity(ctx,event);
    if(session && typeof event.currentUserMessage==="string")currentTasks.set(session,event.currentUserMessage);
    return notices.take(ctx);
  });
  api.on("before_tool_call",async(event:any,ctx:any)=>{
    if (event.toolName==="tmf_keep") return bindKeepCall(keepCalls,event,ctx,true);
    if (touchTools.has(String(event.toolName||"").toLowerCase()) && moved()) return block(config,"workspace_changed");
    return runPreToolUse(event,cwd,config,ctx);
  });
  api.on("after_tool_call",async(event:any,ctx:any)=>{
    if (event.toolName==="tmf_keep") return bindKeepCall(keepCalls,event,ctx,false);
    if (touchTools.has(String(event.toolName||"").toLowerCase()) && moved()) {
      // A late or repeated receipt must not advance the old checkout.
      const key=callKey(ctx,event);
      if (key) { reads.delete(key); sourceAttempts.delete(key); mutations.delete(key); }
      return;
    }
    runAfterToolCall(event,cwd,config,ctx,message=>api.logger?.debug?.(message));
  });
  api.on("session_start",async(event:any)=>{for(const repo of config.repos||[]){const injection=runSessionStart(repo,config);if(injection)await api.session.workflow.enqueueNextTurnInjection({text:injection,placement:"prepend_context",metadata:{kind:"tmf_session_start_calibration"}})}});
  api.on("session_end",async(event:any,ctx:any)=>{
    notices.end({sessionKey:ctx?.sessionKey??event?.sessionKey,sessionId:ctx?.sessionId??event?.sessionId});
    cleanupSession(event,ctx);
  });
}
export function packagedPlugin(build:"prepare-only"|"opt-in") {
  return {id:"tmf-reflex",register(api:any){register(api,build);}};
}
// Backwards-compatible raw engine for existing direct embeddings, not the
// staged installation. Install the package entry (rollout.ts), not this file.
export default {id:"tmf-reflex",register(api:any){register(api,"engine");}};
