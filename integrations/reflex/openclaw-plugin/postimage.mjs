import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parsePatchText, applyChunks, normalizeUpdateComparison} from './native/patch.mjs';
import {editText} from './native/edit.mjs';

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
function patchResult(params, root, cwd, target) {
  const virtual = new Map();
  const read = file => virtual.has(file) ? virtual.get(file) : regularText(file);
  const resolve = name => inRepo(root, path.resolve(cwd,name));
  for (const h of parsePatchText(patchBody(params)).hunks) {
    const file = resolve(h.path), before = read(file);
    if (h.kind === 'add') {
      if (before !== null) throw new Error('Add target exists');
      virtual.set(file,h.contents);
    } else if (h.kind === 'delete') {
      if (before === null) throw new Error('Delete target missing');
      virtual.set(file,null);
    } else {
      if (before === null) throw new Error('Update target missing');
      const after = applyChunks(before,h.chunks,file);
      const destination = h.movePath ? resolve(h.movePath) : file;
      if (destination !== file) {
        if (read(destination) !== null) throw new Error('Move target exists');
        virtual.set(file,null); virtual.set(destination,after);
      } else virtual.set(file,normalizeUpdateComparison(before) === normalizeUpdateComparison(after) ? before : after);
    }
  }
  if (!virtual.has(target)) throw new Error('Target missing from patch');
  return virtual.get(target);
}
// Compare only the bytes that this action would leave at this collision's target.
// A missing file is distinct from a zero-byte file. Unknown projections do not authorize a retry.
export function projectedContent(tool, params, root, cwd, file) {
  const target = inRepo(root, path.resolve(file));
  if (tool === 'apply_patch') return patchResult(params, root, cwd, target);
  if (tool === 'edit') {
    const before = regularText(target);
    if (before === null) throw new Error('Edit target missing');
    return editText(before, textEdits(params), target);
  }
  if (tool === 'write' && typeof params.content === 'string') return params.content;
  throw new Error('Unsupported mutation');
}
export function projectedDraft(tool, params, root, cwd, file) {
  try {
    const result = projectedContent(tool, params, root, cwd, file);
    return result === null ? 'absent' : createHash('sha256').update(result,'utf8').digest('hex');
  } catch { return undefined; }
}
