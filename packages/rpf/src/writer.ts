/**
 * Writes an unencrypted (OPEN) RPF7 archive. Clean-room implementation of the layout documented in `format.ts`.
 *
 * Output is deterministic: the same inputs give the same bytes (sorted entries, fixed compression level, zero
 * padding), so a pack can be rebuilt and diffed.
 */
import { deflateSync } from 'fflate';
import {
  RPF7_MAGIC,
  RPF_BLOCK_SIZE,
  RPF_DIRECTORY_IDENT,
  RPF_ENCRYPTION_OPEN,
  RPF_ENTRY_SIZE,
  RPF_HEADER_SIZE,
  RPF_MAX_BLOCK_OFFSET,
  RPF_MAX_ENTRY_SIZE,
  RPF_MAX_NAMES_LENGTH,
  RPF_NAME_PATTERN,
  RPF_RESOURCE_FLAG,
  RpfError,
  alignTo,
  compareNames,
  isResource,
  readResourceHeader,
  writeU16,
  writeU24,
  writeU32,
} from './format';

export interface RpfInputFile {
  /** '/'-separated path inside the archive, e.g. `content/w_pi_pistol.ytd`. Lower-case; see RPF_NAME_PATTERN. */
  path: string;
  data: Uint8Array;
  /**
   * Binary files only: raw-DEFLATE the data (default true, as CodeWalker and OpenIV do). Kept uncompressed when
   * compression does not make it smaller. Resources (RSC7) are always stored as they are: they are compressed inside.
   */
  compress?: boolean;
}

export interface RpfWriteOptions {
  /** Refuse to build archives larger than this (bytes). Default 1 GiB. */
  maxArchiveBytes?: number;
}

export interface WrittenEntry {
  path: string;
  kind: 'directory' | 'binary' | 'resource';
  /** Bytes stored in the archive for this entry (0 for directories). */
  storedBytes: number;
  blockOffset: number;
}

export interface RpfWriteResult {
  bytes: Uint8Array;
  entries: WrittenEntry[];
}

interface DirNode {
  kind: 'directory';
  name: string;
  path: string;
  children: Map<string, Node>;
}

interface FileNode {
  kind: 'binary' | 'resource';
  name: string;
  path: string;
  data: Uint8Array;
  compress: boolean;
}

type Node = DirNode | FileNode;

export function splitRpfPath(path: string): string[] {
  if (typeof path !== 'string' || path.length === 0) throw new RpfError('bad_name', 'An archive path must not be empty.');
  const parts = path.split('/');
  for (const part of parts) {
    if (!RPF_NAME_PATTERN.test(part)) {
      throw new RpfError(
        'bad_name',
        `Invalid archive path "${path}": every part must be lower-case letters, digits, "_", ".", "+" or "-" ` +
          `(and not start with "." or "+"); "${part}" is not.`,
      );
    }
    if (part === '.' || part === '..') throw new RpfError('bad_name', `Invalid archive path "${path}".`);
  }
  return parts;
}

function buildTree(files: readonly RpfInputFile[]): DirNode {
  const root: DirNode = { kind: 'directory', name: '', path: '', children: new Map() };
  for (const file of files) {
    const parts = splitRpfPath(file.path);
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]!;
      const existing = dir.children.get(name);
      if (existing === undefined) {
        const next: DirNode = { kind: 'directory', name, path: parts.slice(0, i + 1).join('/'), children: new Map() };
        dir.children.set(name, next);
        dir = next;
      } else if (existing.kind === 'directory') {
        dir = existing;
      } else {
        throw new RpfError('path_conflict', `"${existing.path}" is a file, so "${file.path}" cannot be placed inside it.`);
      }
    }
    const name = parts[parts.length - 1]!;
    const existing = dir.children.get(name);
    if (existing !== undefined) {
      throw existing.kind === 'directory'
        ? new RpfError('path_conflict', `"${file.path}" is already a folder.`)
        : new RpfError('duplicate_path', `"${file.path}" was given twice.`);
    }
    if (!(file.data instanceof Uint8Array)) throw new RpfError('bad_name', `"${file.path}" has no data.`);
    const resource = isResource(file.data);
    if (resource) readResourceHeader(file.data); // validates the header
    if (file.data.length > RPF_MAX_ENTRY_SIZE) {
      throw new RpfError(
        'too_large',
        `"${file.path}" is ${file.data.length} bytes; files of 16 MiB or more need RPF size tricks this writer does not implement.`,
      );
    }
    dir.children.set(name, {
      kind: resource ? 'resource' : 'binary',
      name,
      path: file.path,
      data: file.data,
      compress: file.compress ?? true,
    });
  }
  return root;
}

/**
 * Orders entries breadth-first: the root is entry 0 and every directory's children are one contiguous run, sorted
 * byte-wise. (Any order with contiguous, sorted children is valid; breadth-first keeps it easy to reason about.)
 */
function flatten(root: DirNode): { nodes: Node[]; firstChild: Map<DirNode, number> } {
  const nodes: Node[] = [root];
  const firstChild = new Map<DirNode, number>();
  const queue: DirNode[] = [root];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    const children = [...dir.children.values()].sort((a, b) => compareNames(a.name, b.name));
    firstChild.set(dir, nodes.length);
    for (const child of children) {
      nodes.push(child);
      if (child.kind === 'directory') queue.push(child);
    }
  }
  return { nodes, firstChild };
}

export function writeRpf7(files: readonly RpfInputFile[], options: RpfWriteOptions = {}): RpfWriteResult {
  const maxArchiveBytes = options.maxArchiveBytes ?? 1024 * 1024 * 1024;
  const root = buildTree(files);
  const { nodes, firstChild } = flatten(root);

  // Name table (deduplicated, root's empty name at offset 0).
  const encoder = new TextEncoder();
  const nameOffsets = new Map<string, number>();
  const nameChunks: Uint8Array[] = [];
  let namesUsed = 0;
  for (const node of nodes) {
    if (nameOffsets.has(node.name)) continue;
    nameOffsets.set(node.name, namesUsed);
    const bytes = encoder.encode(node.name);
    nameChunks.push(bytes, new Uint8Array(1));
    namesUsed += bytes.length + 1;
  }
  const namesLength = alignTo(namesUsed, 16);
  if (namesLength > RPF_MAX_NAMES_LENGTH) {
    throw new RpfError('too_large', `The archive's file names take ${namesLength} bytes; the format allows 65,536.`);
  }

  // Stored payloads.
  const stored = nodes.map((node) => {
    if (node.kind !== 'binary') return node.kind === 'resource' ? node.data : null;
    if (!node.compress || node.data.length === 0) return node.data;
    const deflated = deflateSync(node.data, { level: 9 });
    return deflated.length < node.data.length ? deflated : node.data;
  });

  const headerBytes = RPF_HEADER_SIZE + nodes.length * RPF_ENTRY_SIZE + namesLength;
  let cursor = alignTo(headerBytes, RPF_BLOCK_SIZE);
  const offsets: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const payload = stored[i];
    if (payload === null || payload === undefined) {
      offsets.push(0);
      continue;
    }
    offsets.push(cursor / RPF_BLOCK_SIZE);
    cursor = alignTo(cursor + payload.length, RPF_BLOCK_SIZE);
  }
  const total = cursor;
  if (total > maxArchiveBytes || total / RPF_BLOCK_SIZE > RPF_MAX_BLOCK_OFFSET) {
    throw new RpfError('too_large', `The archive would be ${total} bytes, over the ${maxArchiveBytes}-byte limit.`);
  }

  const out = new Uint8Array(total);
  writeU32(out, 0, RPF7_MAGIC);
  writeU32(out, 4, nodes.length);
  writeU32(out, 8, namesLength);
  writeU32(out, 12, RPF_ENCRYPTION_OPEN);

  const written: WrittenEntry[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const e = RPF_HEADER_SIZE + i * RPF_ENTRY_SIZE;
    const nameOffset = nameOffsets.get(node.name)!;
    if (node.kind === 'directory') {
      writeU32(out, e, nameOffset);
      writeU32(out, e + 4, RPF_DIRECTORY_IDENT);
      writeU32(out, e + 8, firstChild.get(node)!);
      writeU32(out, e + 12, node.children.size);
      written.push({ path: node.path, kind: 'directory', storedBytes: 0, blockOffset: 0 });
      continue;
    }
    const payload = stored[i]!;
    const blockOffset = offsets[i]!;
    writeU16(out, e, nameOffset);
    if (node.kind === 'resource') {
      const header = readResourceHeader(node.data);
      writeU24(out, e + 2, node.data.length);
      writeU24(out, e + 5, blockOffset | RPF_RESOURCE_FLAG);
      writeU32(out, e + 8, header.systemFlags);
      writeU32(out, e + 12, header.graphicsFlags);
    } else {
      const compressed = payload !== node.data;
      writeU24(out, e + 2, compressed ? payload.length : 0);
      writeU24(out, e + 5, blockOffset);
      writeU32(out, e + 8, node.data.length);
      writeU32(out, e + 12, 0);
    }
    out.set(payload, blockOffset * RPF_BLOCK_SIZE);
    written.push({ path: node.path, kind: node.kind, storedBytes: payload.length, blockOffset });
  }

  let n = RPF_HEADER_SIZE + nodes.length * RPF_ENTRY_SIZE;
  for (const chunk of nameChunks) {
    out.set(chunk, n);
    n += chunk.length;
  }

  return { bytes: out, entries: written };
}
