/**
 * Integration tests against the real CodeWalker.Core through tools/ypt-bridge. Skipped (with the reason printed)
 * when the bridge is not built; see docs/YPT_BRIDGE.md.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeDds, decodePng, encodeDds, encodePng, psnr, resizeImage } from '@vfxforge/media';
import { readRpf7, readRpfFileByPath } from '@vfxforge/rpf';
import { buildModPack, verifyModPack } from '../src';
import { BridgeError, buildSkinProject, inspectDictionary, resolveBridge, runBridge, verifyPackFile, type BridgeConfig } from '../src/node';
import { META, gradient } from './helpers';

const resolved = resolveBridge();
const bridge: BridgeConfig | null = 'missing' in resolved ? null : resolved;
if (!bridge) console.warn(`[skins] CodeWalker tests skipped: ${(resolved as { missing: string }).missing}`);

const DONOR_XML = `<?xml version="1.0" encoding="UTF-8"?>
<TextureDictionary>
 <Item>
  <Name>w_test_rifle</Name>
  <Unk32 value="0" />
  <Usage>DIFFUSE</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="64" />
  <Height value="64" />
  <MipLevels value="7" />
  <Format>D3DFMT_DXT1</Format>
  <FileName>w_test_rifle.dds</FileName>
 </Item>
 <Item>
  <Name>w_test_rifle_s</Name>
  <Unk32 value="0" />
  <Usage>SPECULAR</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="32" />
  <Height value="32" />
  <MipLevels value="6" />
  <Format>D3DFMT_A8R8G8B8</Format>
  <FileName>w_test_rifle_s.dds</FileName>
 </Item>
</TextureDictionary>
`;

describe.skipIf(!bridge)('weapon skins with the real CodeWalker', () => {
  let dir: string;
  let donorYtd: string;
  const art = gradient(128, 128, () => 255);
  for (let i = 0; i < art.data.length; i += 4) art.data[i + 2] = 200; // distinguishable from the donor

  const br = (args: string[]) => runBridge(bridge!, args);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vfxforge-skins-cw-'));
    // A synthetic donor dictionary written by CodeWalker itself from XML + DDS authored here.
    const src = join(dir, 'donor-src');
    mkdirSync(src);
    writeFileSync(join(src, 'w_test_rifle.dds'), encodeDds(gradient(64, 64), { format: 'BC1', mipmaps: true }));
    writeFileSync(join(src, 'w_test_rifle_s.dds'), encodeDds(gradient(32, 32), { format: 'BGRA8', mipmaps: true }));
    writeFileSync(join(src, 'w_test_rifle.ytd.xml'), DONOR_XML);
    mkdirSync(join(dir, 'donors'));
    donorYtd = join(dir, 'donors', 'w_test_rifle.ytd');
    const r = br(['xml2ytd', '--in', join(src, 'w_test_rifle.ytd.xml'), '--out', donorYtd]);
    expect(r.ok).toBe(true);
    mkdirSync(join(dir, 'art'));
    writeFileSync(join(dir, 'art', 'finish.png'), encodePng(art));
  });

  afterAll(() => {
    if (dir && !process.env.VFXFORGE_KEEP_ARTIFACTS) rmSync(dir, { recursive: true, force: true });
  });

  it('xml2ytd verifies its output by reading it back, pixel data included', () => {
    const src = join(dir, 'donor-src');
    const r = br(['xml2ytd', '--in', join(src, 'w_test_rifle.ytd.xml'), '--out', join(dir, 'again.ytd')]);
    const rt = r.roundTrip as { ok: boolean; mismatches: string[]; notes: string[] };
    expect(rt.ok).toBe(true);
    expect(rt.mismatches).toEqual([]);
    // the BC1 mip tail below 4x4: written in full, CodeWalker re-reads it "tightly" (2744 vs 2730 bytes)
    expect(rt.notes.join()).toMatch(/w_test_rifle: 14 bytes/);
    expect(r.resourceVersion).toBe(13);
    // deterministic
    expect(readFileSync(join(dir, 'again.ytd'))).toEqual(readFileSync(donorYtd));
  });

  it('inspect exports XML, DDS and PNG templates (including the CodeWalker-style BC1 tail)', () => {
    const out = join(dir, 'template');
    const r = inspectDictionary(bridge!, donorYtd, out);
    expect(r.gen).toBe('legacy');
    expect(r.textures.map((t) => [t.name, t.width, t.height, t.mipLevels, t.format])).toEqual([
      ['w_test_rifle', 64, 64, 7, 'D3DFMT_DXT1'],
      ['w_test_rifle_s', 32, 32, 6, 'D3DFMT_A8R8G8B8'],
    ]);
    for (const t of r.textures) {
      expect(existsSync(t.dds)).toBe(true);
      expect(t.png).not.toBeNull();
    }
    const png = decodePng(readFileSync(r.textures[1]!.png!));
    expect(psnr(png, gradient(32, 32))).toBe(Infinity); // BGRA8 is lossless
    expect(() => inspectDictionary(bridge!, donorYtd, out)).toThrow(/not empty/);
  });

  it('builds a pack end to end: the replaced texture carries the new pixels, the other is untouched', () => {
    const project = join(dir, 'skin.json');
    writeFileSync(
      project,
      JSON.stringify({
        id: 'test_rifle_skin',
        name: 'Test Rifle',
        author: 'VFXForge',
        description: 'Integration test',
        version: '2.3',
        dictionaries: [{ donor: 'donors/w_test_rifle.ytd', textures: { w_test_rifle: 'art/finish.png' } }],
        resource: true,
      }),
    );
    const out = join(dir, 'dist');
    const report = buildSkinProject(project, { outDir: out, bridge: bridge! });
    expect(report.codewalker.checked).toBe(true);
    expect(report.fivemSimulation.streamingOverrides).toEqual(['w_test_rifle']);
    expect(report.dictionaries[0]!.replaced).toEqual([expect.objectContaining({ name: 'w_test_rifle', width: 64, height: 64, format: 'BC1' })]);
    for (const f of ['test_rifle_skin.rpf', 'README.txt', 'report.json', 'test_rifle_skin-server-resource.zip']) expect(existsSync(join(out, f))).toBe(true);

    // Unpack our own archive, then let CodeWalker decode the dictionary inside it.
    const rpf = new Uint8Array(readFileSync(join(out, 'test_rifle_skin.rpf')));
    expect(verifyModPack(rpf).ok).toBe(true);
    const ytd = readRpfFileByPath(readRpf7(rpf), 'content/w_test_rifle.ytd')!;
    writeFileSync(join(dir, 'extracted.ytd'), ytd);
    const check = join(dir, 'check');
    mkdirSync(check);
    br(['ytd2xml', '--in', join(dir, 'extracted.ytd'), '--out', join(check, 'x.ytd.xml')]);

    const replaced = decodeDds(new Uint8Array(readFileSync(join(check, 'w_test_rifle.dds')))).levels[0]!;
    const expected = decodeDds(encodeDds(resizeImage(art, 64, 64), { format: 'BC1', mipmaps: true })).levels[0]!;
    expect(psnr(replaced, expected)).toBe(Infinity); // exactly what we encoded
    expect(psnr(replaced, resizeImage(art, 64, 64))).toBeGreaterThan(30); // and close to the art

    const untouched = decodeDds(new Uint8Array(readFileSync(join(check, 'w_test_rifle_s.dds')))).levels[0]!;
    expect(psnr(untouched, gradient(32, 32))).toBe(Infinity);
  });

  it("CodeWalker's RPF reader agrees with ours on entries and resource flags", () => {
    const ytd = new Uint8Array(readFileSync(donorYtd));
    const pack = buildModPack({ id: 'cw_check', metadata: META, dictionaries: [{ fileName: 'w_test_rifle.ytd', bytes: ytd }, { fileName: 'w_test_rifle+hi.ytd', bytes: ytd }] });
    const file = join(dir, 'cw_check.rpf');
    writeFileSync(file, pack.bytes);
    const r = br(['rpf-list', '--in', file]) as {
      ok: boolean;
      encryption: string;
      entries: Array<{ path: string; kind: string; systemFlags?: number; graphicsFlags?: number }>;
      ytds: Array<{ path: string; ok: boolean; textures: unknown[] }>;
    };
    expect(r.ok).toBe(true);
    expect(r.encryption).toBe('OPEN');
    const ours = readRpf7(pack.bytes);
    expect(r.entries.map((e) => `${e.path}:${e.kind}`).sort()).toEqual(ours.entries.map((e) => `${e.path}:${e.kind}`).sort());
    for (const e of r.entries.filter((x) => x.kind === 'resource')) {
      const mine = ours.byPath.get(e.path)!;
      if (mine.kind !== 'resource') throw new Error('kind');
      expect([e.systemFlags, e.graphicsFlags]).toEqual([mine.systemFlags, mine.graphicsFlags]);
    }
    expect(r.ytds.map((y) => [y.path, y.ok, y.textures.length])).toEqual([
      ['content/w_test_rifle+hi.ytd', true, 2],
      ['content/w_test_rifle.ytd', true, 2],
    ]);
    const v = verifyPackFile(file, { bridge: bridge! });
    expect(v.ok).toBe(true);
    expect(v.codewalkerProblems).toEqual([]);
  });

  it('writes nothing when a build fails (art that is not an image)', () => {
    writeFileSync(join(dir, 'art', 'fake.png'), 'this is text, not a PNG');
    const project = join(dir, 'bad.json');
    writeFileSync(
      project,
      JSON.stringify({
        id: 'bad_skin',
        name: 'Bad',
        author: 'A',
        description: 'D',
        dictionaries: [{ donor: 'donors/w_test_rifle.ytd', textures: { w_test_rifle: 'art/fake.png' } }],
      }),
    );
    const out = join(dir, 'bad-dist');
    expect(() => buildSkinProject(project, { outDir: out, bridge: bridge! })).toThrow(/neither a PNG nor a DDS/);
    expect(existsSync(out)).toBe(false);
  });

  it('rejects files that are not texture dictionaries with a precise error', () => {
    const notYtd = join(dir, 'garbage.ytd');
    writeFileSync(notYtd, 'garbage garbage garbage garbage');
    expect(() => br(['ytd2xml', '--in', notYtd, '--out', join(dir, 'g.ytd.xml')])).toThrow(expect.objectContaining({ code: 'not_ytd' }));
    const notRpf = join(dir, 'garbage.rpf');
    writeFileSync(notRpf, 'garbage garbage garbage garbage');
    expect(() => br(['rpf-list', '--in', notRpf])).toThrow(BridgeError);
    const xmlNoDds = join(dir, 'nodds');
    mkdirSync(xmlNoDds);
    writeFileSync(join(xmlNoDds, 'x.ytd.xml'), DONOR_XML);
    expect(() => br(['xml2ytd', '--in', join(xmlNoDds, 'x.ytd.xml'), '--out', join(dir, 'x.ytd')])).toThrow(expect.objectContaining({ code: 'missing_texture' }));
  });

  it('builds gen9 dictionaries when asked', () => {
    const src = join(dir, 'donor-src');
    const r = br(['xml2ytd', '--in', join(src, 'w_test_rifle.ytd.xml'), '--out', join(dir, 'g9.ytd'), '--gen', 'gen9']);
    expect(r.resourceVersion).toBe(5);
    expect((r.roundTrip as { ok: boolean }).ok).toBe(true);
  });
});
