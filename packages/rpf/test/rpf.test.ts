import { describe, expect, it } from 'vitest';
import { deflateSync } from 'fflate';
import {
  RPF7_MAGIC,
  RPF_DIRECTORY_IDENT,
  RPF_ENCRYPTION_NG,
  RPF_ENCRYPTION_OPEN,
  RpfError,
  extractRpfFile,
  readRpf7,
  readRpfFileByPath,
  readU16,
  readU24,
  readU32,
  writeRpf7,
  writeU32,
  type RpfInputFile,
} from '../src';

const text = (s: string) => new TextEncoder().encode(s);

/** A fake compiled resource: RSC7 header (version 13, given flags) + payload. */
function fakeResource(payloadBytes: number, systemFlags = 0x10000001, graphicsFlags = 0x20000002): Uint8Array {
  const b = new Uint8Array(16 + payloadBytes);
  writeU32(b, 0, 0x37435352);
  writeU32(b, 4, 13);
  writeU32(b, 8, systemFlags);
  writeU32(b, 12, graphicsFlags);
  for (let i = 16; i < b.length; i++) b[i] = (i * 31) & 0xff;
  return b;
}

const sample = (): RpfInputFile[] => [
  { path: 'content/w_pi_pistol.ytd', data: fakeResource(3000) },
  { path: 'assembly.xml', data: text('<package/>'.repeat(50)) },
  { path: 'content/w_pi_pistol+hi.ytd', data: fakeResource(700, 0x30000005, 0x40000006) },
  { path: 'content/readme.txt', data: text('hello') },
];

describe('writeRpf7', () => {
  it('writes the header FiveM expects (RPF7 magic, OPEN, counts)', () => {
    const { bytes } = writeRpf7(sample());
    expect(readU32(bytes, 0)).toBe(RPF7_MAGIC);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('7FPR'); // 'RPF7' as a little-endian u32
    expect(readU32(bytes, 4)).toBe(6); // root, assembly.xml, content/, 3 files
    expect(readU32(bytes, 8) % 16).toBe(0);
    expect(readU32(bytes, 12)).toBe(RPF_ENCRYPTION_OPEN);
    expect(bytes.length % 512).toBe(0);
  });

  it('lays entries out breadth-first with sorted, contiguous children and the root as entry 0', () => {
    const { bytes, entries } = writeRpf7(sample());
    expect(entries.map((e) => e.path)).toEqual([
      '',
      'assembly.xml',
      'content',
      'content/readme.txt',
      'content/w_pi_pistol+hi.ytd', // '+' (0x2B) sorts before '.' (0x2E)
      'content/w_pi_pistol.ytd',
    ]);
    // root directory entry
    expect(readU32(bytes, 16 + 4)).toBe(RPF_DIRECTORY_IDENT);
    expect(readU32(bytes, 16 + 8)).toBe(1);
    expect(readU32(bytes, 16 + 12)).toBe(2);
    // "content" directory entry (index 2) -> children 3..5
    expect(readU32(bytes, 16 + 2 * 16 + 4)).toBe(RPF_DIRECTORY_IDENT);
    expect(readU32(bytes, 16 + 2 * 16 + 8)).toBe(3);
    expect(readU32(bytes, 16 + 2 * 16 + 12)).toBe(3);
  });

  it('encodes resource entries with the 0x800000 offset bit, total size and the RSC7 flags', () => {
    const res = fakeResource(700, 0x30000005, 0x40000006);
    const { bytes, entries } = writeRpf7([{ path: 'a.ytd', data: res }]);
    const e = 16 + 16; // entry 1
    expect(readU24(bytes, e + 2)).toBe(res.length);
    const offsetField = readU24(bytes, e + 5);
    expect(offsetField & 0x800000).toBe(0x800000);
    expect((offsetField & 0x7fffff) * 512).toBe(entries[1]!.blockOffset * 512);
    expect(readU32(bytes, e + 8)).toBe(0x30000005);
    expect(readU32(bytes, e + 12)).toBe(0x40000006);
    // stored verbatim, header included
    const start = (offsetField & 0x7fffff) * 512;
    expect(bytes.subarray(start, start + res.length)).toEqual(res);
  });

  it('compresses binary files with raw DEFLATE only when it helps, and records both sizes', () => {
    const big = text('a'.repeat(5000));
    const tiny = text('x');
    const { bytes } = writeRpf7([
      { path: 'big.xml', data: big },
      { path: 'tiny.xml', data: tiny },
      { path: 'raw.xml', data: big, compress: false },
    ]);
    const a = readRpf7(bytes);
    const bigE = a.byPath.get('big.xml')!;
    const tinyE = a.byPath.get('tiny.xml')!;
    const rawE = a.byPath.get('raw.xml')!;
    if (bigE.kind !== 'binary' || tinyE.kind !== 'binary' || rawE.kind !== 'binary') throw new Error('kinds');
    expect(bigE.compressedSize).toBeGreaterThan(0);
    expect(bigE.compressedSize).toBeLessThan(200);
    expect(bigE.uncompressedSize).toBe(5000);
    expect(tinyE.compressedSize).toBe(0); // deflate would grow it
    expect(rawE.compressedSize).toBe(0);
    expect(extractRpfFile(a, bigE)).toEqual(big);
    expect(extractRpfFile(a, tinyE)).toEqual(tiny);
    expect(extractRpfFile(a, rawE)).toEqual(big);
  });

  it('starts every file on a 512-byte block after the table of contents', () => {
    const { entries } = writeRpf7(sample());
    const files = entries.filter((e) => e.kind !== 'directory');
    const blocks = files.map((f) => f.blockOffset).sort((a, b) => a - b);
    expect(blocks[0]).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < blocks.length; i++) expect(blocks[i]).toBeGreaterThan(blocks[i - 1]!);
  });

  it('is deterministic regardless of input order', () => {
    const a = writeRpf7(sample()).bytes;
    const b = writeRpf7([...sample()].reverse()).bytes;
    expect(a).toEqual(b);
  });

  it('round-trips through the reader', () => {
    const files = sample();
    const archive = readRpf7(writeRpf7(files).bytes);
    expect(archive.problems).toEqual([]);
    expect(archive.encryptionName).toBe('OPEN');
    for (const f of files) expect(readRpfFileByPath(archive, f.path)).toEqual(f.data);
    const res = archive.byPath.get('content/w_pi_pistol+hi.ytd')!;
    if (res.kind !== 'resource') throw new Error('kind');
    expect(res.systemFlags).toBe(0x30000005);
    expect(res.flagsVersion).toBe((0x40000006 >>> 28) | ((0x30000005 >>> 28) << 4));
  });

  it('handles an empty archive and empty files', () => {
    const empty = readRpf7(writeRpf7([]).bytes);
    expect(empty.entries).toHaveLength(1);
    const withEmpty = readRpf7(writeRpf7([{ path: 'e.txt', data: new Uint8Array(0) }]).bytes);
    expect(readRpfFileByPath(withEmpty, 'e.txt')).toEqual(new Uint8Array(0));
  });

  it.each([
    ['Upper.ytd', 'bad_name'],
    ['', 'bad_name'],
    ['a//b.ytd', 'bad_name'],
    ['../x.ytd', 'bad_name'],
    ['/abs.ytd', 'bad_name'],
    ['a\\b.ytd', 'bad_name'],
    ['.hidden', 'bad_name'],
    ['spa ce.ytd', 'bad_name'],
  ])('rejects the path %j', (path, code) => {
    expect(() => writeRpf7([{ path, data: text('x') }])).toThrow(expect.objectContaining({ code }));
  });

  it('rejects duplicates and file/folder conflicts', () => {
    expect(() => writeRpf7([{ path: 'a.xml', data: text('1') }, { path: 'a.xml', data: text('2') }])).toThrow(
      expect.objectContaining({ code: 'duplicate_path' }),
    );
    expect(() => writeRpf7([{ path: 'a', data: text('1') }, { path: 'a/b.xml', data: text('2') }])).toThrow(
      expect.objectContaining({ code: 'path_conflict' }),
    );
    expect(() => writeRpf7([{ path: 'a/b.xml', data: text('2') }, { path: 'a', data: text('1') }])).toThrow(
      expect.objectContaining({ code: 'path_conflict' }),
    );
  });

  it('refuses files the 24-bit size field cannot describe', () => {
    expect(() => writeRpf7([{ path: 'huge.ytd', data: fakeResource(0xffffff) }])).toThrow(expect.objectContaining({ code: 'too_large' }));
  });

  it('refuses archives over the size limit', () => {
    expect(() => writeRpf7([{ path: 'a.bin', data: new Uint8Array(4096), compress: false }], { maxArchiveBytes: 2048 })).toThrow(
      expect.objectContaining({ code: 'too_large' }),
    );
  });
});

describe('readRpf7 on hostile input', () => {
  const good = () => writeRpf7(sample()).bytes;

  it('rejects non-RPF data, encrypted TOCs and truncation', () => {
    expect(() => readRpf7(text('hello world, not an rpf'))).toThrow(RpfError);
    expect(() => readRpf7(new Uint8Array(4))).toThrow(expect.objectContaining({ code: 'truncated' }));
    const enc = good();
    writeU32(enc, 12, RPF_ENCRYPTION_NG);
    expect(() => readRpf7(enc)).toThrow(expect.objectContaining({ code: 'unsupported_encryption' }));
    expect(() => readRpf7(good().subarray(0, 40))).toThrow(expect.objectContaining({ code: 'truncated' }));
  });

  it('rejects absurd entry counts and child ranges', () => {
    const b = good();
    writeU32(b, 4, 0xffffffff);
    expect(() => readRpf7(b)).toThrow(expect.objectContaining({ code: 'corrupt' }));
    const c = good();
    writeU32(c, 16 + 12, 999); // root child count
    expect(() => readRpf7(c)).toThrow(expect.objectContaining({ code: 'corrupt' }));
  });

  it('rejects a directory loop', () => {
    const b = good();
    // make "content" (entry 2) list the root's children again
    writeU32(b, 16 + 2 * 16 + 8, 1);
    expect(() => readRpf7(b)).toThrow(expect.objectContaining({ code: 'corrupt' }));
  });

  it('rejects files that point past the end', () => {
    const b = good();
    const archive = readRpf7(b);
    const res = archive.byPath.get('content/w_pi_pistol.ytd')!;
    const e = 16 + res.index * 16;
    b[e + 5] = 0xff;
    b[e + 6] = 0xff;
    b[e + 7] = 0xff; // offset 0x7FFFFF | resource bit
    expect(() => readRpf7(b)).toThrow(expect.objectContaining({ code: 'truncated' }));
  });

  it('reports unsorted children (FiveM bsearches names)', () => {
    const b = good();
    // swap the names of the two root children by swapping their name offsets
    const e1 = 16 + 16;
    const e2 = 16 + 32;
    const n1 = readU16(b, e1);
    const n2 = readU32(b, e2);
    b[e1] = n2 & 0xff;
    b[e1 + 1] = (n2 >> 8) & 0xff;
    writeU32(b, e2, n1);
    const archive = readRpf7(b);
    expect(archive.problems.join('\n')).toMatch(/not sorted/);
  });

  it('detects a binary entry that inflates to more than it claims', () => {
    const payload = text('z'.repeat(1000));
    const b = writeRpf7([{ path: 'a.xml', data: payload }]).bytes;
    const e = 16 + 16;
    writeU32(b, e + 8, 10); // claim 10 bytes uncompressed
    const archive = readRpf7(b);
    const entry = archive.byPath.get('a.xml')!;
    if (entry.kind !== 'binary') throw new Error('kind');
    expect(() => extractRpfFile(archive, entry)).toThrow(expect.objectContaining({ code: 'corrupt' }));
  });

  it('detects corrupt deflate data', () => {
    const payload = text('q'.repeat(1000));
    const compressedLen = deflateSync(payload, { level: 9 }).length;
    const b = writeRpf7([{ path: 'a.xml', data: payload }]).bytes;
    const archive = readRpf7(b);
    const entry = archive.byPath.get('a.xml')!;
    if (entry.kind !== 'binary') throw new Error('kind');
    expect(entry.compressedSize).toBe(compressedLen);
    b.fill(0xff, entry.blockOffset * 512, entry.blockOffset * 512 + compressedLen);
    expect(() => extractRpfFile(readRpf7(b), entry)).toThrow(RpfError);
  });
});
