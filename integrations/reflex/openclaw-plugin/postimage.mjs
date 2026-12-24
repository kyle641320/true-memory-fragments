import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parsePatchText, applyChunks, normalizeUpdateComparison} from './native/patch.mjs';
import {editText} from './native/edit.mjs';

// A workspace may be opened through a directory link. Translate that one
// prefix in either direction; never dereference a tool-supplied path below it.
// Keep the request (including patch text) unchanged for identity checks.
export function workspacePaths(cwd) {
  const logical = path.resolve(cwd);
  let physical;
  try { physical = fs.realpathSync(logical); }
  catch { physical = logical; } // no usable alias for an absent workspace
  const rebase = (file, from, to) => {
    if (from === to) return file;
    const rel = path.relative(from, file);
    if (rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) return file;
    return path.join(to, rel);
  };
  return {
    physical,
    resolve: name => rebase(path.resolve(logical, name), logical, physical),
    reported: file => rebase(file, physical, logical),
  };
}

function patchBody(params) { return params.input ?? params.patch ?? params.value; }
export function patchTargets(params) {
  const body = patchBody(params);
  if (typeof body !== 'string') return [];
  return [...new Set(parsePatchText(body).hunks.flatMap(h => h.movePath ? [h.path, h.movePath] : [h.path]))];
}
function textEdits(params) {
  let batch = params.edits ?? [];
  if (typeof batch === 'string') batch = JSON.parse(batch);
  if (!Array.isArray(batch)) throw new Error('Invalid edit batch');
  const edits = batch.map(e => ({oldText:e.oldText, newText:e.newText}));
  const oldText = params.oldText ?? params.old_string, newText = params.newText ?? params.new_string;
  if (typeof oldText === 'string' && typeof newText === 'string' && !edits.some(e => e.oldText === oldText && e.newText === newText)) edits.push({oldText,newText});
  if (!edits.length || edits.some(e => typeof e.oldText !== 'string' || typeof e.newText !== 'string')) throw new Error('Missing edit text');
  return edits;
}
function regularText(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file');
    return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(fs.readFileSync(file));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function inRepo(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) throw new Error('Outside repository');
  let ancestor = file;
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  if (fs.realpathSync(ancestor) !== ancestor) throw new Error('Aliased path');
  return file;
}
function patchResult(params, root, cwd, original = regularText) {
  const workspace = workspacePaths(cwd);
  const virtual = new Map();
  const changed = new Set();
  const summary = {added:[],modified:[],deleted:[]};
  const note = (kind,file) => {
    changed.add(file);
    const name = path.relative(workspace.physical,file).split(path.sep).join('/');
    if (!summary[kind].includes(name)) summary[kind].push(name);
  };
  const read = file => virtual.has(file) ? virtual.get(file) : original(file);
  const resolve = name => inRepo(root, workspace.resolve(name));
  for (const h of parsePatchText(patchBody(params)).hunks) {
    const file = resolve(h.path), before = read(file);
    if (h.kind === 'add') {
      if (before !== null) throw new Error('Add target exists');
      virtual.set(file,h.contents);
      note('added',file);
    } else if (h.kind === 'delete') {
      if (before === null) throw new Error('Delete target missing');
      virtual.set(file,null);
      note('deleted',file);
    } else {
      if (before === null) throw new Error('Update target missing');
      const after = applyChunks(before,h.chunks,file);
      const destination = h.movePath ? resolve(h.movePath) : file;
      if (destination !== file) {
        if (read(destination) !== null) throw new Error('Move target exists');
        virtual.set(file,null); virtual.set(destination,after);
        changed.add(file);
        note('modified',destination);
      } else if (normalizeUpdateComparison(before) === normalizeUpdateComparison(after)) {
        virtual.set(file,before);
      } else {
        virtual.set(file,after);
        note('modified',file);
      }
    }
  }
  return {virtual,summary,changed};
}
// Compare only the bytes that this action would leave at this collision's target.
// A missing file is distinct from a zero-byte file. Unknown projections do not authorize a retry.
export function projectedContent(tool, params, root, cwd, file, original = regularText) {
  const target = inRepo(root, path.resolve(file));
  if (tool === 'apply_patch') {
    const {virtual} = patchResult(params, root, cwd, original);
    if (!virtual.has(target)) throw new Error('Target missing from patch');
    return virtual.get(target);
  }
  if (tool === 'edit') {
    const before = original(target);
    if (before === null) throw new Error('Edit target missing');
    return editText(before, textEdits(params), target);
  }
  if (tool === 'write' && typeof params.content === 'string') return params.content;
  throw new Error('Unsupported mutation');
}
const digest = content => content === null ? 'absent' : createHash('sha256').update(content).digest('hex');

export function projectedDraft(tool, params, root, cwd, file) {
  try {
    return digest(projectedContent(tool, params, root, cwd, file));
  } catch { return undefined; }
}

// Plan once before execution. Never re-apply a patch to an already edited file,
// nor infer the complete set of expected targets from its after-call summary.
export function mutationPlan(tool, params, root, cwd, file, bases) {
  const blob = s => s === null ? null :
    createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
  // Compare the actual input to an edit, not an earlier sample. For a patch
  // touching a file twice, patchResult consults original only on the first hunk.
  const original = name => {
    const s = regularText(name);
    if (bases?.has(name) && blob(s) !== bases.get(name)) throw new Error('Changed edit base');
    return s;
  };
  const plan = (contents, metadata) => {
    const expected = new Map([...contents].map(([name,s]) => [name,digest(s)]));
    if (!bases?.size) return {expected,...metadata};
    const scripts = new Map();
    for (const [name,before] of bases) {
      if (!contents.has(name)) throw new Error('Missing observed target');
      scripts.set(name,{before,after:blob(contents.get(name))});
    }
    return {expected,...metadata,scripts};
  };
  if (tool === 'apply_patch') {
    const {virtual,summary,changed} = patchResult(params, root, cwd, original);
    return plan(virtual,{summary,changed});
  }
  const content = projectedContent(tool,params,root,cwd,file,original);
  const metadata = tool === 'edit' ? {editCount:textEdits(params).length} : {created:!fs.existsSync(file)};
  const reported = workspacePaths(cwd).reported(file);
  if (reported !== file) metadata.workspaceTarget = reported;
  return plan(new Map([[file,content]]),metadata);
}

export function matchesPostimages(root, expected) {
  try {
    for (const [file,hash] of expected) {
      inRepo(root,file);
      const info = fs.lstatSync(file,{throwIfNoEntry:false});
      if (hash === 'absent') {
        if (info) return false;
      } else if (!info?.isFile() || digest(fs.readFileSync(file)) !== hash) return false;
    }
    return expected.size > 0;
  } catch { return false; }
}
