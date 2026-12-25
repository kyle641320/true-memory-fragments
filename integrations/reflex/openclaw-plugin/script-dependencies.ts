/** Static, repository-local dependencies. Neither parse nor resolution executes project code. */
import * as fs from "node:fs";
import * as path from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import type * as TS from "typescript";

const load = createRequire(import.meta.url);
const sha = (text:string) => createHash("sha256").update(text).digest("hex");
export const isScript = (file:string) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file);
// JSON can be an observed leaf, never an executable module to traverse.
export const isScriptInput = (file:string) => isScript(file) || file.endsWith(".json");
const local = (root:string, file:string) => {
  const rel = path.relative(root,file);
  return !!rel && !path.isAbsolute(rel) && !rel.split(path.sep).some(p=>["..","node_modules",".git",".tmf"].includes(p));
};
function regular(root:string, file:string) {
  if(!local(root,file)) return false;
  try {return fs.realpathSync(file)===file && fs.statSync(file).isFile();}
  catch {return false;}
}

// Scope the observation to the reader. A second agent reading a newer version
// must not silently refresh the first agent's knowledge. Store digests only.
function observations(state:string,session:string,kind="script-observed") {
  return path.join(state,kind,sha(session));
}
export function rememberScript(state:string,session:string,rel:string,digest:string,kind:"python-observed"|"script-observed"|"work-basis"|"script-absence"="script-observed") {
  const dir=observations(state,session,kind);
  for(const d of [state,path.dirname(dir),dir]) {
    if(!fs.existsSync(d)) fs.mkdirSync(d,{mode:0o700,recursive:true});
    if(fs.realpathSync(d)!==d || !fs.lstatSync(d).isDirectory()) throw Error("Invalid script observation directory");
  }
  const record=path.join(dir,sha(rel)), tmp=record+"."+randomUUID();
  fs.writeFileSync(tmp,digest,{flag:"wx",mode:0o600});
  try {fs.renameSync(tmp,record);} finally {fs.rmSync(tmp,{force:true});}
}

// A target check is separate from import traversal: even a leaf file can change.
// Only advance an existing, complete observation belonging to this session.
export function observedScript(state:string,session:string,rel:string):string|undefined {
  const dir=observations(state,session), record=path.join(dir,sha(rel));
  if (!fs.existsSync(record)) return;
  if (!regular(state,record) || fs.statSync(record).size!==40) throw Error("Invalid script observation");
  const digest=fs.readFileSync(record,"utf8");
  if (!/^[0-9a-f]{40}$/.test(digest)) throw Error("Invalid script digest");
  return digest;
}

export function refreshScript(state:string,session:string,rel:string,before:string,after:string|null) {
  if (observedScript(state,session,rel)!==before) return;
  if (after===null) fs.unlinkSync(path.join(observations(state,session),sha(rel)));
  else if (after!==before) rememberScript(state,session,rel,after);
}

function specifiers(ts:typeof TS, file:string, source:string) {
  const unit=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,false);
  const names=new Set<string>();
  function visit(n:TS.Node) {
    let s:TS.Node|undefined;
    if(ts.isImportDeclaration(n)||ts.isExportDeclaration(n)) s=n.moduleSpecifier;
    else if(ts.isExternalModuleReference(n)) s=n.expression;
    else if(ts.isCallExpression(n) && (n.expression.kind===ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(n.expression) && n.expression.text==="require" && n.arguments.length===1))) s=n.arguments[0];
    if(s && ts.isStringLiteralLike(s) && /^\.\.?\//.test(s.text)) names.add(s.text);
    ts.forEachChild(n,visit);
  }
  visit(unit);
  return names;
}

// Only an absent path component proves absence. In particular a dangling
// symlink, an inaccessible directory or a non-file is not a deletion.
export function absent(root:string,file:string) {
  let at=root;
  for (const name of path.relative(root,file).split(path.sep)) {
    at=path.join(at,name);
    const entry=fs.lstatSync(at,{throwIfNoEntry:false});
    if (!entry) return true;
    if (entry.isSymbolicLink() || (at!==file && !entry.isDirectory())) return false;
  }
  return false;
}

function resolveLocal(root:string,file:string,spec:string,attempts:Set<string>) {
  if (spec.endsWith(".json")) {
    const data=path.resolve(path.dirname(file),spec);
    attempts.add(data);
    return regular(root,data) ? data : undefined;
  }
  const ts:typeof TS=load("typescript");
  const host:TS.ModuleResolutionHost={
    fileExists:f=>{ if (isScript(f)) attempts.add(f); return regular(root,f); },
    readFile:f=>regular(root,f)&&fs.statSync(f).size<=262144?fs.readFileSync(f,"utf8"):undefined,
  };
  return ts.resolveModuleName(spec,file,{moduleResolution:ts.ModuleResolutionKind.Bundler,allowJs:true},host)
    .resolvedModule?.resolvedFileName;
}

export interface AbsentImport { file:string; spec:string; replacement?:string; key:string; stamp:string }
export function stillAbsent(root:string,rel:string,item:AbsentImport) {
  try {
    const missing=path.join(root,rel), attempts=new Set<string>();
    const current=resolveLocal(root,item.file,item.spec,attempts);
    return attempts.has(missing) && absent(root,missing) &&
      (!current || regular(root,current)) && current===item.replacement;
  } catch {return false;}
}

export function staleScripts(root:string,state:string,session:string,target:string,projected:string,scan?:{complete:boolean}) {
  const stale:{path:string;stored_blob:string;current_source_blob:string|null; absent?:AbsentImport}[]=[];
  const dir=observations(state,session);
  if(!fs.existsSync(dir)||fs.realpathSync(dir)!==dir||!local(root,target))return stale;
  const ts:typeof TS=load("typescript");
  const missing=new Set<string>();
  const accepted=observations(state,session,"script-absence");
  const seen=new Set([target]), queue:[string,string][]=[[target,projected]];
  let remaining=8*1024*1024;
  let complete=true;
  while(queue.length && seen.size<=128) {
    const [file,source]=queue.shift()!;
    for(const spec of specifiers(ts,file,source)) {
      if(seen.size>=128) {complete=false;break;}
      // No package/declaration fallback for data, and no computed imports.
      const attempts=new Set<string>();
      const dep=resolveLocal(root,file,spec,attempts);
      // Ask the same resolver, not a basename search. Only previously read
      // candidates actually probed before the current winner are relevant.
      for (const candidate of attempts) {
        if (candidate===dep || !local(root,candidate) || !isScriptInput(candidate)) continue;
        const rel=path.relative(root,candidate).split(path.sep).join("/");
        const before=observedScript(state,session,rel);
        if (!before) continue;
        if (!absent(root,candidate)) {
          if (!regular(root,candidate)) throw Error("Unverified import");
          continue;
        }
        const key=JSON.stringify([target,file,spec,rel]);
        if (missing.has(key)) continue;
        missing.add(key);
        // A later full read of even identical bytes is a new observation.
        // A copied state directory may conservatively require reconfirmation.
        const record=fs.statSync(path.join(dir,sha(rel)),{bigint:true});
        const stamp=sha(JSON.stringify([before,dep,String(record.ino),String(record.ctimeNs)]));
        const marker=path.join(accepted,sha(key));
        if (regular(state,marker) && fs.statSync(marker).size===64 &&
            fs.readFileSync(marker,"utf8")===stamp) continue;
        stale.push({path:rel,stored_blob:before,current_source_blob:null,
          absent:{file,spec,replacement:dep,key,stamp}});
      }
      if(!dep || seen.has(dep) || !isScriptInput(dep) || !regular(root,dep))continue;
      seen.add(dep);
      const rel=path.relative(root,dep).split(path.sep).join("/"), record=path.join(dir,sha(rel));
      const size=fs.statSync(dep).size;
      if(size>remaining || size>2*1024*1024) {complete=false;continue;}
      const bytes=fs.readFileSync(dep);
      remaining-=bytes.length;
      if(regular(dir,record) && fs.statSync(record).size===40) {
        const observed=fs.readFileSync(record,"utf8");
        const blob=createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
        if(/^[0-9a-f]{40}$/.test(observed) && observed!==blob)stale.push({path:rel,stored_blob:observed,current_source_blob:blob});
      }
      // Traversing a helper reveals edges only. It is never a Read receipt.
      if (isScript(dep)) queue.push([dep,bytes.toString("utf8")]);
    }
  }
  if (scan) scan.complete=complete;
  return stale;
}

export interface PythonEdge { use:string; path:string; qualname:string; digest:string; basis?:"source-v1"; resource?:string }
export function pythonEdges(state:string,session:string,rel:string):PythonEdge[] {
  const dir=observations(state,session,"python-observed"), file=path.join(dir,sha(rel));
  if (!regular(state,file) || fs.statSync(file).size>131072) return [];
  const values=JSON.parse(fs.readFileSync(file,"utf8"));
  const safe=(s:string)=>typeof s==="string" && !path.isAbsolute(s) && !/[\x00-\x1f]/.test(s) && path.normalize(s)===s && local(state,path.resolve(state,s));
  return Array.isArray(values) ? values.filter(e=>e && safe(e.path) && e.path.endsWith(".py") &&
    typeof e.qualname==="string" && /^[a-f0-9]{64}$/.test(e.digest) && /^[a-f0-9]{64}$/.test(e.use) &&
    (e.basis===undefined || e.basis==="source-v1") && (e.resource===undefined || safe(e.resource))) : [];
}


// A verified Read can advance the reader's knowledge without committing all
// of their work. Copy only the older dependency bindings of a blocked target.
// No draft, choice, notice, or read authority survives a process boundary.
export function workBasis(root:string,state:string,session:string,target:string) {
  const key=JSON.stringify([root,target]);
  const dir=observations(state,session,"work-basis"), file=path.join(dir,sha(key));
  const bindings=new Map<string,string>();
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if (info) {
    if (!regular(state,file) || info.size>1048576) throw Error("Invalid work basis");
    const rows=JSON.parse(fs.readFileSync(file,"utf8"));
    if (!Array.isArray(rows) || !rows.length) throw Error("Empty work basis");
    for (const row of rows) {
      if (!Array.isArray(row) || row.length!==2) throw Error("Invalid binding");
      const [rel,blob]=row;
      if (typeof rel!=="string" || path.isAbsolute(rel) || path.normalize(rel)!==rel ||
          !local(root,path.resolve(root,rel)) || typeof blob!=="string" || !/^[0-9a-f]{40}$/.test(blob))
        throw Error("Invalid work basis binding");
      bindings.set(rel,blob);
    }
  }
  return {
    bindings,
    retain(items: {path:string;stored_blob?:string|null}[]) {
      const size=bindings.size;
      for (const {path:rel,stored_blob:before} of items) {
        if (rel!==target && before && /^[0-9a-f]{40}$/.test(before) && !bindings.has(rel))
          bindings.set(rel,before);
      }
      if (bindings.size===size) return;
      const data=JSON.stringify([...bindings]);
      if (Buffer.byteLength(data)>1048576) throw Error("Oversized work basis");
      rememberScript(state,session,key,data,"work-basis");
    },
    release() {
      if (!info) return;
      // A late receipt cannot retire a replacement binding at the same path.
      const current=fs.lstatSync(file,{throwIfNoEntry:false});
      if (current && current.dev===info.dev && current.ino===info.ino && current.ctimeMs===info.ctimeMs)
        fs.unlinkSync(file);
    }
  };
}
