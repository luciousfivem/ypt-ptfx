/**
 * RPF7 ("RAGE package file", version 7) — the archive format GTA V and FiveM load.
 *
 * Layout, as read by FiveM's own reader (citizenfx/fivem `code/components/vfs-core/src/VFSRagePackfile7.cpp`
 * and `include/VFSRagePackfile7.h`) and by CodeWalker's `RpfFile`:
 *
 *   header   16 bytes  u32 magic 'RPF7' (0x52504637) · u32 entryCount · u32 namesLength · u32 encryption
 *   entries  16 bytes each (little-endian; see below), entry 0 is the root directory
 *   names    NUL-terminated names, the table padded to a multiple of 16 bytes
 *   data     every file starts on a 512-byte block; entries store offsets in blocks
 *
 * Entry (FiveM's bitfield view: nameOffset:16 · size:24 · offset:24 · u32 virtFlags · u32 physFlags):
 *
 *   directory  u32 nameOffset · u32 0x7FFFFF00 · u32 firstChildIndex · u32 childCount
 *              (so FiveM sees offset == 0x7FFFFF; children are contiguous and must be sorted by strcmp,
 *               because the lookup is a bsearch — CodeWalker notes the game "crashes otherwise")
 *   binary     u16 nameOffset · u24 storedSize (0 = stored uncompressed, else raw-DEFLATE size) · u24 blockOffset
 *              · u32 uncompressedSize · u32 isEncrypted
 *   resource   u16 nameOffset · u24 totalSize (RSC7 header included) · u24 blockOffset | 0x800000
 *              · u32 systemFlags · u32 graphicsFlags   (copied from bytes 8..15 of the RSC7 header)
 *
 * Encryption: FiveM's `RagePackfile7::OpenArchive` accepts only `OPEN` (0x4E45504F, an unencrypted table of
 * contents — what OpenIV and CodeWalker write for mods) and `CFXP` (0x50584643, Cfx.re-signed). Rockstar's AES/NG
 * encryption needs keys from the game executable and is never written here.
 */

export const RPF7_MAGIC = 0x52504637;
export const RPF_ENCRYPTION_NONE = 0;
export const RPF_ENCRYPTION_OPEN = 0x4e45504f;
export const RPF_ENCRYPTION_CFXP = 0x50584643;
export const RPF_ENCRYPTION_AES = 0x0ffffff9;
export const RPF_ENCRYPTION_NG = 0x0fefffff;

/** 'RSC7' as a little-endian u32 at offset 0 of a compiled resource (.ytd, .ydr, .ypt …). */
export const RSC7_MAGIC = 0x37435352;

export const RPF_BLOCK_SIZE = 512;
export const RPF_HEADER_SIZE = 16;
export const RPF_ENTRY_SIZE = 16;
export const RPF_DIRECTORY_IDENT = 0x7fffff00;
export const RPF_RESOURCE_FLAG = 0x800000;

/** 24-bit size field; larger resources need a header hack this package deliberately does not implement. */
export const RPF_MAX_ENTRY_SIZE = 0xffffff - 1;
/** Name offsets are 16-bit in FiveM's entry bitfield, for directories too. */
export const RPF_MAX_NAMES_LENGTH = 0x10000;
/** 24-bit block offset, minus the directory marker and the resource bit. */
export const RPF_MAX_BLOCK_OFFSET = RPF_RESOURCE_FLAG - 1;

/**
 * Names this package writes: lower-case ASCII so the byte order used for sorting equals the order FiveM's `strcmp`
 * bsearch expects and lookups never depend on case folding. `+` is allowed because GTA's high-detail texture
 * dictionaries use it (`w_pi_pistol+hi.ytd`).
 */
export const RPF_NAME_PATTERN = /^[a-z0-9_][a-z0-9_.+\-]*$/;

export type RpfEntryKind = 'directory' | 'binary' | 'resource';

export class RpfError extends Error {
  constructor(
    public readonly code:
      | 'bad_name'
      | 'duplicate_path'
      | 'path_conflict'
      | 'too_large'
      | 'not_resource'
      | 'not_rpf'
      | 'unsupported_encryption'
      | 'truncated'
      | 'corrupt',
    message: string,
  ) {
    super(message);
    this.name = 'RpfError';
  }
}

export function describeEncryption(value: number): string {
  switch (value >>> 0) {
    case RPF_ENCRYPTION_NONE:
      return 'NONE';
    case RPF_ENCRYPTION_OPEN:
      return 'OPEN';
    case RPF_ENCRYPTION_CFXP:
      return 'CFXP';
    case RPF_ENCRYPTION_AES:
      return 'AES';
    case RPF_ENCRYPTION_NG:
      return 'NG';
    default:
      return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
  }
}

/** Byte-wise comparison: the order of C `strcmp` on the stored names. */
export function compareNames(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

export function isResource(data: Uint8Array): boolean {
  return data.length >= 16 && readU32(data, 0) === RSC7_MAGIC;
}

/** RSC7 header: magic · version · systemFlags · graphicsFlags. */
export function readResourceHeader(data: Uint8Array): { version: number; systemFlags: number; graphicsFlags: number } {
  if (!isResource(data)) throw new RpfError('not_resource', 'The data does not start with an RSC7 resource header.');
  return { version: readU32(data, 4), systemFlags: readU32(data, 8), graphicsFlags: readU32(data, 12) };
}

export function readU32(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

export function readU24(b: Uint8Array, o: number): number {
  return b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
}

export function readU16(b: Uint8Array, o: number): number {
  return b[o]! | (b[o + 1]! << 8);
}

export function writeU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

export function writeU24(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
}

export function writeU16(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

export function alignTo(n: number, block: number): number {
  return Math.ceil(n / block) * block;
}
