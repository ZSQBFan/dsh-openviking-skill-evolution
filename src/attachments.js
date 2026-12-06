import { createHash } from 'node:crypto';
import { validPackagePath } from './skill-archive.js';

const roots = new Set(['references', 'scripts', 'templates', 'assets']);
const generated = new Set(['.source.json', '.overview.md', '.abstract.md', 'skill.md']);
const maxBytes = 16 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/i;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isPathPrefix = (ancestor, descendant) => descendant.startsWith(`${ancestor}/`);

function parentPaths(path) {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

export function validateAttachmentOperations(operations, invalid = code => new TypeError(code)) {
  if (operations === undefined) return [];
  if (!Array.isArray(operations) || operations.length > 255) throw invalid('invalid_attachment_operations', undefined, undefined, 'An array of at most 255 file operations.', 'Supply valid file operations in an array.');
  const paths = new Set();
  let total = 0;
  return Array.from(operations, (operation, index) => {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) throw invalid('invalid_attachment_operation', index, undefined, 'A file operation object.', 'Supply an object with action, path, and baseSha256.');
    const { action, path, content, baseSha256 } = operation;
    const parts = typeof path === 'string' ? path.split('/') : [];
    if (!validPackagePath(path) || !path.isWellFormed() || parts.length < 2 || !roots.has(parts[0]) ||
        parts.some(part => generated.has(part.toLowerCase())) ||
        [...paths].some(previous => previous === path || isPathPrefix(previous, path) || isPathPrefix(path, previous))) {
      throw invalid('invalid_attachment_path', index, 'path', 'A unique allowed package path with no conflicting ancestor or descendant.',
        'Use a path under references/, scripts/, templates/, or assets/.');
    }
    paths.add(path);
    const hasHash = typeof baseSha256 === 'string' && hashPattern.test(baseSha256);
    if (action === 'write_file') {
      if (typeof content !== 'string' || !content.isWellFormed() || content.includes('\0') ||
          (total += Buffer.byteLength(content)) > maxBytes) {
        throw invalid('invalid_attachment_write', index, 'content', 'Well-formed text without NUL and within the package byte limit.',
          'Supply the file text within the size limit.');
      }
      if (!(baseSha256 === null || hasHash)) throw invalid('invalid_attachment_write', index, 'baseSha256',
        'null for a new file or its observed SHA-256 for replacement.', 'Copy the observed file hash or set null for a new file.');
      return { action, path, content, baseSha256: hasHash ? baseSha256.toLowerCase() : null };
    }
    if (action === 'remove_file' && content === undefined && hasHash) {
      return { action, path, baseSha256: baseSha256.toLowerCase() };
    }
    if (action !== 'remove_file') throw invalid('invalid_attachment_operation', index, 'action', 'write_file or remove_file.',
      'Use a supported file operation.');
    if (content !== undefined) throw invalid('invalid_attachment_operation', index, undefined, 'A remove_file operation without content.',
      'Keep action, path, and the observed baseSha256 in this operation.');
    throw invalid('invalid_attachment_operation', index, 'baseSha256', 'The observed SHA-256 of the file to remove.', 'Copy the observed file hash.');
  });
}

// Return null when the declared attachment base differs from the current snapshot.
export function applyAttachmentOperations(snapshot, operations) {
  if (!operations.length) return snapshot;
  const files = new Map(Object.entries(snapshot.files));
  const directories = new Set(snapshot.metadata.directories ?? []);
  const removalAncestors = new Set();
  for (const { action, path, content, baseSha256 } of operations) {
    const exists = files.has(path);
    if (baseSha256 === null ? exists : !exists || sha256(Buffer.from(files.get(path), 'base64')) !== baseSha256) return null;
    const parents = parentPaths(path);
    if (action === 'remove_file') {
      files.delete(path);
      for (const parent of parents) removalAncestors.add(parent);
      continue;
    }
    if (parents.some(parent => files.has(parent)) || directories.has(path) ||
        [...files.keys(), ...directories].some(entry => isPathPrefix(path, entry))) return null;
    files.set(path, Buffer.from(content, 'utf8').toString('base64'));
    for (const parent of parents) directories.add(parent);
  }
  // The OpenViking ZIP importer drops empty directories. Only prune emptied ancestors of deleted files.
  for (const parent of [...removalAncestors].sort((a, b) => b.length - a.length)) {
    if (![...files.keys(), ...directories].some(entry => isPathPrefix(parent, entry))) directories.delete(parent);
  }
  return { ...snapshot, files: Object.fromEntries(files), metadata: { ...snapshot.metadata, directories: [...directories].sort() } };
}
