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
export function rememberScript(state:string,session:string,rel:string,digest:string,kind:"python-observed"|"script-observed"|"work-basis"="script-observed") {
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

export function staleScripts(root:string,state:string,session:string,target:string,projected:string) {
  const stale:{path:string;stored_blob:string;current_source_blob:string|null}[]=[];
  const dir=observations(state,session);
  if(!fs.existsSync(dir)||fs.realpathSync(dir)!==dir||!local(root,target))return stale;
  const ts:typeof TS=load("typescript"); // loaded only for edits after a verified script read
  const options={moduleResolution:ts.ModuleResolutionKind.Bundler,allowJs:true};
  const host:TS.ModuleResolutionHost={
    fileExists:f=>regular(root,f),
    readFile:f=>regular(root,f)&&fs.statSync(f).size<=262144?fs.readFileSync(f,"utf8"):undefined,
  };
  const seen=new Set([target]), queue:[string,string][]=[[target,projected]];
  let remaining=8*1024*1024;
  while(queue.length && seen.size<=128) {
    const [file,source]=queue.shift()!;
    for(const spec of specifiers(ts,file,source)) {
      if(seen.size>=128)break;
      // No package/declaration fallback for data, and no computed imports.
      const dep=spec.endsWith(".json") ? path.resolve(path.dirname(file),spec)
        : ts.resolveModuleName(spec,file,options,host).resolvedModule?.resolvedFileName;
      if(!dep || seen.has(dep) || !isScriptInput(dep) || !regular(root,dep))continue;
      seen.add(dep);
      const rel=path.relative(root,dep).split(path.sep).join("/"), record=path.join(dir,sha(rel));
      const size=fs.statSync(dep).size;
      if(size>remaining || size>2*1024*1024)continue;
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
