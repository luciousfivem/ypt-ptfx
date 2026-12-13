/**
 * Reads RPF7 archives with an unencrypted table of contents (OPEN, CFXP, NONE) — for verifying what `writeRpf7`
 * produced and for inspecting mod packs. Every offset, count and size is bounds-checked: archives are untrusted input.
 */
import { inflateSync } from 'fflate';
import {
  RPF7_MAGIC,
  RPF_BLOCK_SIZE,
  RPF_DIRECTORY_IDENT,
  RPF_ENCRYPTION_CFXP,
  RPF_ENCRYPTION_NONE,
  RPF_ENCRYPTION_OPEN,
  RPF_ENTRY_SIZE,
  RPF_HEADER_SIZE,
  RPF_RESOURCE_FLAG,
  RpfError,
  compareNames,
  describeEncryption,
  readU16,
  readU24,
  readU32,
} from './format';

export interface RpfReadLimits {
  maxEntries: number;
  /** Refuse to inflate a binary entry above this many bytes. */
  maxUncompressedBytes: number;
}

export const DEFAULT_READ_LIMITS: RpfReadLimits = { maxEntries: 200_000, maxUncompressedBytes: 256 * 1024 * 1024 };

interface EntryBase {
  index: number;
  /** '/'-separated path from the root ('' for the root itself). */
  path: string;
  name: string;
  nameOffset: number;
}

export interface RpfDirectoryEntry extends EntryBase {
  kind: 'directory';
  firstChild: number;
  childCount: number;
}

export interface RpfBinaryEntry extends EntryBase {
  kind: 'binary';
  blockOffset: number;
  /** 0 when stored uncompressed. */
  compressedSize: number;
  uncompressedSize: number;
  encrypted: boolean;
}

export interface RpfResourceEntry extends EntryBase {
  kind: 'resource';
  blockOffset: number;
  size: number;
  systemFlags: number;
  graphicsFlags: number;
  /** Resource version as FiveM derives it from the flags: (phys >> 28) | ((virt >> 28) << 4). */
  flagsVersion: number;
}

export type RpfEntry = RpfDirectoryEntry | RpfBinaryEntry | RpfResourceEntry;

export interface RpfArchive {
  bytes: Uint8Array;
  encryption: number;
  encryptionName: string;
  entries: RpfEntry[];
  /** Files and folders by path. */
  byPath: Map<string, RpfEntry>;
  /** Structural problems that do not stop reading (e.g. unsorted children, which break FiveM's bsearch). */
  problems: string[];
}

const READABLE_ENCRYPTIONS = new Set([RPF_ENCRYPTION_OPEN, RPF_ENCRYPTION_CFXP, RPF_ENCRYPTION_NONE]);

export function readRpf7(bytes: Uint8Array, limits: RpfReadLimits = DEFAULT_READ_LIMITS): RpfArchive {
  if (bytes.length < RPF_HEADER_SIZE) throw new RpfError('truncated', 'The file is too short to be an RPF archive.');
  if (readU32(bytes, 0) !== RPF7_MAGIC) throw new RpfError('not_rpf', 'The file does not start with "RPF7"; it is not a GTA V archive.');
  const entryCount = readU32(bytes, 4);
  const namesLength = readU32(bytes, 8);
  const encryption = readU32(bytes, 12);
  if (!READABLE_ENCRYPTIONS.has(encryption)) {
    throw new RpfError(
      'unsupported_encryption',
      `The archive's table of contents is encrypted (${describeEncryption(encryption)}); only OPEN/CFXP/NONE archives can be read here.`,
    );
  }
  if (entryCount < 1 || entryCount > limits.maxEntries) throw new RpfError('corrupt', `Unreasonable entry count ${entryCount}.`);
  const namesStart = RPF_HEADER_SIZE + entryCount * RPF_ENTRY_SIZE;
  if (namesStart + namesLength > bytes.length) throw new RpfError('truncated', 'The table of contents runs past the end of the file.');
  const names = bytes.subarray(namesStart, namesStart + namesLength);

  const nameAt = (offset: number, index: number): string => {
    if (offset >= names.length) throw new RpfError('corrupt', `Entry ${index} has a name offset outside the name table.`);
    let end = offset;
    while (end < names.length && names[end] !== 0) end++;
    if (end >= names.length) throw new RpfError('corrupt', `Entry ${index}'s name is not terminated.`);
    let s = '';
    for (let i = offset; i < end; i++) s += String.fromCharCode(names[i]!);
    return s;
  };

  const raw: RpfEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    const e = RPF_HEADER_SIZE + i * RPF_ENTRY_SIZE;
    const second = readU32(bytes, e + 4);
    if (second === RPF_DIRECTORY_IDENT) {
      const nameOffset = readU32(bytes, e);
      raw.push({
        kind: 'directory',
        index: i,
        path: '',
        name: nameAt(nameOffset, i),
        nameOffset,
        firstChild: readU32(bytes, e + 8),
        childCount: readU32(bytes, e + 12),
      });
      continue;
    }
    const nameOffset = readU16(bytes, e);
    const size = readU24(bytes, e + 2);
    const offsetField = readU24(bytes, e + 5);
    const blockOffset = offsetField & ~RPF_RESOURCE_FLAG & 0xffffff;
    const name = nameAt(nameOffset, i);
    if ((offsetField & RPF_RESOURCE_FLAG) !== 0) {
      const systemFlags = readU32(bytes, e + 8);
      const graphicsFlags = readU32(bytes, e + 12);
      raw.push({
        kind: 'resource',
        index: i,
        path: '',
        name,
        nameOffset,
        blockOffset,
        size,
        systemFlags,
        graphicsFlags,
        flagsVersion: ((graphicsFlags >>> 28) | ((systemFlags >>> 28) << 4)) >>> 0,
      });
    } else {
      raw.push({
        kind: 'binary',
        index: i,
        path: '',
        name,
        nameOffset,
        blockOffset,
        compressedSize: size,
        uncompressedSize: readU32(bytes, e + 8),
        encrypted: readU32(bytes, e + 12) !== 0,
      });
    }
  }

  const root = raw[0]!;
  if (root.kind !== 'directory') throw new RpfError('corrupt', 'Entry 0 is not the root directory.');

  const problems: string[] = [];
  const byPath = new Map<string, RpfEntry>();
  const visited = new Set<number>([0]);
  const queue: RpfDirectoryEntry[] = [root];
  byPath.set('', root);
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (dir.firstChild + dir.childCount > entryCount || (dir.childCount > 0 && dir.firstChild < 1)) {
      throw new RpfError('corrupt', `Folder "${dir.path || '/'}" points at entries outside the table.`);
    }
    let previous: string | null = null;
    for (let i = dir.firstChild; i < dir.firstChild + dir.childCount; i++) {
      if (visited.has(i)) throw new RpfError('corrupt', `Entry ${i} is reachable twice (a loop or shared child).`);
      visited.add(i);
      const child = raw[i]!;
      child.path = dir.path === '' ? child.name : `${dir.path}/${child.name}`;
      if (child.name.length === 0) throw new RpfError('corrupt', `Entry ${i} in "${dir.path || '/'}" has an empty name.`);
      if (previous !== null && compareNames(previous, child.name) >= 0) {
        problems.push(
          `"${dir.path || '/'}": "${child.name}" is not sorted after "${previous}" (FiveM looks names up with a binary search).`,
        );
      }
      previous = child.name;
      if (byPath.has(child.path)) problems.push(`"${child.path}" appears twice.`);
      byPath.set(child.path, child);
      if (child.kind === 'directory') queue.push(child);
      else checkFileRange(bytes, child);
    }
  }
  if (visited.size !== entryCount) problems.push(`${entryCount - visited.size} entries are not reachable from the root.`);

  return { bytes, encryption, encryptionName: describeEncryption(encryption), entries: raw, byPath, problems };
}

function storedLength(entry: RpfBinaryEntry | RpfResourceEntry): number {
  if (entry.kind === 'resource') return entry.size;
  return entry.compressedSize > 0 ? entry.compressedSize : entry.uncompressedSize;
}

function checkFileRange(bytes: Uint8Array, entry: RpfBinaryEntry | RpfResourceEntry): void {
  const start = entry.blockOffset * RPF_BLOCK_SIZE;
  const end = start + storedLength(entry);
  if (end > bytes.length) throw new RpfError('truncated', `"${entry.path}" runs past the end of the archive.`);
  if (entry.blockOffset === 0 && storedLength(entry) > 0) {
    throw new RpfError('corrupt', `"${entry.path}" claims to start inside the table of contents.`);
  }
}

/**
 * Returns a file's bytes: binary files are inflated (and checked against their recorded size); resources are
 * returned exactly as stored, RSC7 header included — the same bytes you would put in a FiveM `stream/` folder.
 */
export function extractRpfFile(
  archive: RpfArchive,
  entry: RpfBinaryEntry | RpfResourceEntry,
  limits: RpfReadLimits = DEFAULT_READ_LIMITS,
): Uint8Array {
  const start = entry.blockOffset * RPF_BLOCK_SIZE;
  const stored = archive.bytes.subarray(start, start + storedLength(entry));
  if (entry.kind === 'resource') return stored.slice();
  if (entry.encrypted) throw new RpfError('unsupported_encryption', `"${entry.path}" is encrypted.`);
  if (entry.compressedSize === 0) return stored.slice();
  if (entry.uncompressedSize > limits.maxUncompressedBytes) {
    throw new RpfError('too_large', `"${entry.path}" would inflate to ${entry.uncompressedSize} bytes.`);
  }
  let out: Uint8Array;
  try {
    // One spare byte: fflate silently truncates at the end of a caller-supplied buffer, so an entry that inflates to
    // more than it claims would otherwise pass the length check below.
    out = inflateSync(stored, { out: new Uint8Array(entry.uncompressedSize + 1) });
  } catch (e) {
    throw new RpfError('corrupt', `"${entry.path}" could not be decompressed: ${(e as Error).message}`);
  }
  if (out.length !== entry.uncompressedSize) {
    throw new RpfError('corrupt', `"${entry.path}" inflated to ${out.length} bytes, but the entry says ${entry.uncompressedSize}.`);
  }
  return out;
}

/** Convenience: the bytes at `path`, or undefined when there is no such file. */
export function readRpfFileByPath(archive: RpfArchive, path: string): Uint8Array | undefined {
  const entry = archive.byPath.get(path);
  if (entry === undefined || entry.kind === 'directory') return undefined;
  return extractRpfFile(archive, entry);
}
