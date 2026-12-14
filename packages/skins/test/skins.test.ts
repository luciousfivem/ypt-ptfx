import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { RPF_ENCRYPTION_NG, readRpf7, readRpfFileByPath, writeRpf7, writeU32 } from '@vfxforge/rpf';
import { encodeDds, encodePng, validateDds } from '@vfxforge/media';
import { parseXml } from '@vfxforge/ypt';
import {
  GUID_PATTERN,
  SkinPackError,
  buildAssemblyXml,
  buildModPack,
  buildModPackReadme,
  buildStreamResource,
  formatFor,
  packGuid,
  planTextureReplacements,
  readDonorYtdXml,
  simulateFiveMModLoader,
  validateMetadata,
  validatePackInput,
  verifyModPack,
  type ReplacementSource,
} from '../src';
import { DONOR_XML, META, assembly, fakeYdr, fakeYtd, gradient, packInput, rawPack } from './helpers';

describe('assembly.xml', () => {
  it('derives a stable, well-formed GUID per pack id', () => {
    const g = packGuid('gold_pistol');
    expect(g).toMatch(GUID_PATTERN);
    expect(packGuid('gold_pistol')).toBe(g);
    expect(packGuid('gold_pistol2')).not.toBe(g);
    expect(g[15]).toBe('5'); // version nibble
    expect('89AB').toContain(g[20]!); // variant
  });

  it('writes every element FiveM dereferences, with text escaped', () => {
    const xml = buildAssemblyXml({
      guid: packGuid('x'),
      metadata: { ...META, name: 'Gold <script>"&\'', description: 'line one\nline\ttwo' },
      adds: [{ source: 'w_pi_pistol.ytd', target: 'w_pi_pistol.ytd' }],
    });
    const doc = parseXml(xml);
    expect(doc.name).toBe('package');
    expect(doc.attrs.target).toBe('Five');
    const md = doc.children.find((c) => c.name === 'metadata')!;
    expect(md.children.find((c) => c.name === 'name')!.text).toBe('Gold <script>"&\'');
    expect(md.children.find((c) => c.name === 'description')!.text).toBe('line one line two');
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('<archive path="x64v.rpf">');
    expect(xml).toContain('<archive path="models\\cdimages\\weapons.rpf">');
  });

  it('refuses metadata FiveM would crash on and other unloadable packs', () => {
    expect(validateMetadata({ ...META, name: '   ' })).toHaveLength(1);
    expect(validateMetadata({ ...META, author: '\u0000\u0001' })).toHaveLength(1);
    expect(validateMetadata({ ...META, versionMajor: 1.5 })).toHaveLength(1);
    expect(validateMetadata({ ...META, description: 'x'.repeat(1001) })).toHaveLength(1);
    const base = { guid: packGuid('x'), metadata: META, adds: [{ source: 'a.ytd', target: 'a.ytd' }] };
    expect(() => buildAssemblyXml({ ...base, guid: 'not-a-guid' })).toThrow(/GUID/);
    expect(() => buildAssemblyXml({ ...base, archiveRoots: ['x64v.rpf'] })).toThrow(/two archive roots/);
    expect(() => buildAssemblyXml({ ...base, adds: [] })).toThrow(/no files/);
    expect(() => buildAssemblyXml({ ...base, adds: [{ source: 'a.ytd', target: 'x/a.ytd' }] })).toThrow(/path separator/);
  });
});

describe('FiveM loader simulation', () => {
  it('loads a well-formed pack and registers the dictionary by its base name', () => {
    const sim = simulateFiveMModLoader(rawPack(assembly()), { fileName: 'p.rpf' });
    expect(sim.errors).toEqual([]);
    expect(sim.fatal).toEqual([]);
    expect(sim.packageLoaded).toBe(true);
    expect(sim.guid).toBe('{11111111-2222-5333-8444-555555555555}');
    expect(sim.metadata).toEqual({ name: 'N', version: '1.2', author: 'A', description: 'D' });
    expect(sim.streamingOverrides).toEqual([
      expect.objectContaining({ asset: 'w_pi_pistol', fileName: 'w_pi_pistol.ytd', file: 'content/w_pi_pistol.ytd', present: true }),
    ]);
  });

  it('honours sv_pureLevel: level 1 needs a Cfx.re signature, level 2 loads nothing', () => {
    const pack = rawPack(assembly());
    expect(simulateFiveMModLoader(pack, { pureLevel: 1 }).errors.join()).toMatch(/signed by Cfx\.re/);
    expect(simulateFiveMModLoader(pack, { pureLevel: 1 }).mounted).toBe(false);
    expect(simulateFiveMModLoader(pack, { pureLevel: 2 }).errors.join()).toMatch(/does not load anything/);
  });

  it('only picks up *.rpf files and unencrypted archives', () => {
    expect(simulateFiveMModLoader(rawPack(assembly()), { fileName: 'p.RPF' }).errors.join()).toMatch(/\.rpf/);
    const enc = rawPack(assembly());
    writeU32(enc, 12, RPF_ENCRYPTION_NG);
    expect(simulateFiveMModLoader(enc).errors.join()).toMatch(/encrypted|Encryption/);
    expect(simulateFiveMModLoader(new TextEncoder().encode('not an archive')).mounted).toBe(false);
  });

  it('treats an archive without assembly.xml as an empty package', () => {
    const sim = simulateFiveMModLoader(rawPack(null));
    expect(sim.mounted).toBe(true);
    expect(sim.packageLoaded).toBe(false);
    expect(sim.errors.join()).toMatch(/No assembly\.xml/);
  });

  it.each([
    ['missing <metadata>', assembly({ metadata: '' }), /<metadata> is missing/],
    ['empty <name>', assembly({ metadata: '<metadata><name></name><version><major>1</major><minor>0</minor></version><author><displayName>A</displayName></author><description>D</description></metadata>' }), /name is empty/],
    ['missing <minor>', assembly({ metadata: '<metadata><name>N</name><version><major>1</major></version><author><displayName>A</displayName></author><description>D</description></metadata>' }), /version\/minor is missing/],
    ['missing id', assembly({ id: null }), /no id attribute/],
    ['missing <content>', assembly({ content: '' }), /<content> is missing/],
    ['archive without path', assembly({ content: '<content><archive><add source="a.ytd">a.ytd</add></archive></content>' }), /without a path/],
    ['add without source', assembly({ content: '<content><archive path="a"><archive path="b"><add>a.ytd</add></archive></archive></content>' }), /source attribute/],
  ])('reports %s as fatal (FiveM dereferences null there)', (_label, xml, pattern) => {
    const sim = simulateFiveMModLoader(rawPack(xml));
    expect(sim.packageLoaded).toBe(false);
    expect(sim.fatal.join('\n')).toMatch(pattern);
  });

  it('ignores packages for other games or with no content, and flags a non-GUID id', () => {
    expect(simulateFiveMModLoader(rawPack(assembly({ target: 'five' }))).errors.join()).toMatch(/target="Five"/);
    expect(simulateFiveMModLoader(rawPack(assembly({ content: '<content></content>' }))).errors.join()).toMatch(/no <add>/);
    const sim = simulateFiveMModLoader(rawPack(assembly({ id: 'gold' })));
    expect(sim.packageLoaded).toBe(true);
    expect(sim.guid).toBe('{00000000-0000-0000-0000-000000000000}');
    expect(sim.warnings.join()).toMatch(/all-zero GUID/);
  });

  it('needs two archive levels for a streaming replacement', () => {
    const one = assembly({ content: '<content><archive path="x64v.rpf"><add source="w_pi_pistol.ytd">w_pi_pistol.ytd</add></archive></content>' });
    const sim = simulateFiveMModLoader(rawPack(one));
    expect(sim.streamingOverrides).toEqual([]);
    expect(sim.ignored[0]!.reason).toMatch(/two or more/);
    const none = assembly({ content: '<content><add source="dlc.rpf">dlc.rpf</add></content>' });
    expect(simulateFiveMModLoader(rawPack(none)).ignored[0]!.reason).toMatch(/DLC/);
  });

  it('uses the source file name, not the target, as the asset name', () => {
    const xml = assembly({ content: '<content><archive path="a"><archive path="b"><add source="w_pi_pistol.ytd">w_pi_combatpistol.ytd</add></archive></archive></content>' });
    const sim = simulateFiveMModLoader(rawPack(xml));
    expect(sim.streamingOverrides[0]!.asset).toBe('w_pi_pistol');
    expect(sim.warnings.join()).toMatch(/base name/);
  });

  it('reports a registered file that is missing from content/', () => {
    const sim = simulateFiveMModLoader(rawPack(assembly(), { 'content/other.ytd': fakeYtd() }));
    expect(sim.streamingOverrides[0]!.present).toBe(false);
  });

  it('maps update.rpf / common.rpf file overrides and skips blocked files', () => {
    const xml = assembly({
      content:
        '<content><archive path="update\\update.rpf">' +
        '<add source="a.meta">x64/data/a.meta</add>' +
        '<add source="b.xml">common/data/gameconfig.xml</add>' +
        '<add source="c.xml">dlc_patch/x/c.xml</add>' +
        '</archive><archive path="x64a.rpf"><add source="d.dat">data/d.dat</add></archive>' +
        '<archive path="common.rpf"><add source="e.xml">data/e.xml</add></archive></content>',
    });
    const sim = simulateFiveMModLoader(rawPack(xml));
    expect(sim.fileOverrides).toEqual([
      { gamePath: 'platform/data/a.meta', source: 'a.meta' },
      { gamePath: 'common/data/e.xml', source: 'e.xml' },
    ]);
    // FiveM's x64N.rpf branch tests `length == 8 && find(".rpf") == 3`, which no real "x64?.rpf" name satisfies
    // (".rpf" is at index 4), so such entries are not mapped. The simulation reproduces that faithfully.
    expect(sim.ignored.map((i) => i.target)).toEqual(['common/data/gameconfig.xml', 'dlc_patch/x/c.xml', 'data/d.dat']);
  });
});

describe('texture replacement planning', () => {
  const donor = () => readDonorYtdXml(DONOR_XML);
  const png = (w: number, h: number): ReplacementSource => ({ kind: 'png', bytes: encodePng(gradient(w, h)), label: 'art.png' });

  it('reads the donor dictionary', () => {
    expect(donor().textures.map((t) => [t.name, t.width, t.format])).toEqual([
      ['w_pi_pistol', 64, 'D3DFMT_DXT1'],
      ['w_pi_pistol_n', 32, 'D3DFMT_ATI2'],
      ['w_pi_pistol_s', 32, 'D3DFMT_A8R8G8B8'],
    ]);
  });

  it('refuses unsafe file names and duplicate textures in untrusted XML', () => {
    expect(() => readDonorYtdXml(DONOR_XML.replace('<FileName>w_pi_pistol.dds', '<FileName>../../evil.dds'))).toThrow(/not an allowed DDS file name/);
    expect(() => readDonorYtdXml(DONOR_XML.replace('<FileName>w_pi_pistol.dds', '<FileName>C:\\x.dds'))).toThrow(/not an allowed/);
    expect(() => readDonorYtdXml(DONOR_XML.replace('<Name>w_pi_pistol_s</Name>', '<Name>W_PI_PISTOL</Name>'))).toThrow(/twice/);
    expect(() => readDonorYtdXml('<Foo/>')).toThrow(/TextureDictionary/);
  });

  it('replaces only the named texture, resizing to the original and keeping DXT1', () => {
    const plan = planTextureReplacements(donor(), new Map([['w_pi_pistol', png(128, 128)]]));
    expect([...plan.files.keys()]).toEqual(['w_pi_pistol.dds']);
    const info = validateDds(plan.files.get('w_pi_pistol.dds')!).info!;
    expect(info).toMatchObject({ width: 64, height: 64, mipLevels: 7, format: 'BC1' });
    expect(plan.replaced).toEqual([expect.objectContaining({ name: 'w_pi_pistol', width: 64, height: 64, format: 'BC1', from: 'art.png' })]);
    expect(plan.notes.filter((n) => n.level === 'warning')).toEqual([]);
    const out = readDonorYtdXml(plan.xml);
    expect(out.textures).toEqual(donor().textures); // same names, sizes, formats, files
  });

  it('warns when the art has a different aspect ratio', () => {
    const plan = planTextureReplacements(donor(), new Map([['w_pi_pistol', png(128, 64)]]));
    expect(plan.notes.map((n) => n.message).join()).toMatch(/stretched/);
  });

  it('keeps the art size with resize "keep" and updates the XML', () => {
    const plan = planTextureReplacements(donor(), new Map([['w_pi_pistol', png(128, 128)]]), { resize: 'keep' });
    const t = readDonorYtdXml(plan.xml).textures[0]!;
    expect([t.width, t.height, t.mipLevels]).toEqual([128, 128, 8]);
  });

  it('chooses formats: soft alpha forces DXT5; unknown formats fall back to DXT5 with a warning', () => {
    expect(formatFor('D3DFMT_DXT1', gradient(8, 8)).format).toBe('BC1');
    expect(formatFor('D3DFMT_DXT1', gradient(8, 8, () => 128))).toMatchObject({ format: 'BC3', changed: true });
    expect(formatFor('D3DFMT_DXT1', gradient(8, 8, (x) => (x < 4 ? 0 : 255)))).toMatchObject({ format: 'BC1', changed: false });
    expect(formatFor('D3DFMT_A8R8G8B8', gradient(8, 8)).format).toBe('BGRA8');
    const plan = planTextureReplacements(donor(), new Map([['w_pi_pistol_n', png(32, 32)]]));
    expect(readDonorYtdXml(plan.xml).textures[1]!.format).toBe('D3DFMT_DXT5');
    expect(plan.notes.find((n) => n.level === 'warning')!.message).toMatch(/normal or packed maps/);
  });

  it('passes a user DDS through and reports a format difference', () => {
    const dds = encodeDds(gradient(64, 64), { format: 'BC3', mipmaps: true });
    const plan = planTextureReplacements(donor(), new Map([['w_pi_pistol', { kind: 'dds', bytes: dds } as ReplacementSource]]));
    expect(plan.files.get('w_pi_pistol.dds')).toBe(dds);
    expect(plan.notes.map((n) => n.message).join()).toMatch(/DXT5; the original texture is D3DFMT_DXT1/);
    const unknown = new Uint8Array(200);
    unknown.set(new TextEncoder().encode('DDS '));
    const plan2 = planTextureReplacements(donor(), new Map([['w_pi_pistol', { kind: 'dds', bytes: unknown } as ReplacementSource]]));
    expect(plan2.notes[0]!.confidence).toBe('unverified');
    expect(() => planTextureReplacements(donor(), new Map([['w_pi_pistol', { kind: 'dds', bytes: new Uint8Array(300) } as ReplacementSource]]))).toThrow(/not a DDS/);
  });

  it('explains a texture that is not in the dictionary', () => {
    expect(() => planTextureReplacements(donor(), new Map([['w_pi_pistol_mag', png(8, 8)]]))).toThrow(/embedded in the weapon model/);
    expect(() => planTextureReplacements(donor(), new Map())).toThrow(/No textures/);
  });
});

describe('mod pack', () => {
  it('builds an archive FiveM would load, with the dictionary under content/', () => {
    const pack = buildModPack(packInput());
    expect(pack.fileName).toBe('gold_pistol.rpf');
    const archive = readRpf7(pack.bytes);
    expect([...archive.byPath.keys()].sort()).toEqual(['', 'assembly.xml', 'content', 'content/w_pi_pistol.ytd']);
    expect(archive.byPath.get('content/w_pi_pistol.ytd')!.kind).toBe('resource');
    expect(readRpfFileByPath(archive, 'content/w_pi_pistol.ytd')).toEqual(fakeYtd());
    expect(new TextDecoder().decode(readRpfFileByPath(archive, 'assembly.xml'))).toBe(pack.assemblyXml);
    expect(pack.simulation.streamingOverrides.map((o) => o.asset)).toEqual(['w_pi_pistol']);
    expect(verifyModPack(pack.bytes).ok).toBe(true);
  });

  it('is reproducible', () => {
    expect(buildModPack(packInput()).bytes).toEqual(buildModPack(packInput()).bytes);
  });

  it('notes the open question about the _hi model only for a texture-only pack', () => {
    expect(buildModPack(packInput()).notes.map((n) => n.message).join()).toMatch(/w_pi_pistol_hi\.ydr/);
    const withModel = buildModPack(
      packInput({
        dictionaries: [
          { fileName: 'w_pi_pistol.ytd', bytes: fakeYtd() },
          { fileName: 'w_pi_pistol.ydr', bytes: fakeYdr() },
        ],
      }),
    );
    expect(withModel.notes).toEqual([]);
    expect(withModel.simulation.streamingOverrides.map((o) => o.fileName).sort()).toEqual(['w_pi_pistol.ydr', 'w_pi_pistol.ytd']);
  });

  it('checks drawables like dictionaries: name, RSC7 header, version from the page flags', () => {
    const bad = (fileName: string, bytes: Uint8Array) => validatePackInput(packInput({ dictionaries: [{ fileName, bytes }] })).join('\n');
    expect(bad('w_pi_pistol.ydr', fakeYdr())).toBe('');
    expect(bad('W_PI_PISTOL.ydr', fakeYdr())).toMatch(/lower-case GTA asset name ending in .ydr/);
    expect(bad('w_pi_pistol.ydr', fakeYtd())).toMatch(/RSC7 version 13; a drawable/);
    expect(bad('w_pi_pistol.ydr', fakeYdr(159))).toMatch(/gen9 drawable \(RSC7 v159\) but the pack targets legacy/);
    expect(bad('w_pi_pistol.ydr', new Uint8Array(40))).toMatch(/not a compiled resource/);
  });

  it.each([
    ['a bad pack id', packInput({ id: 'Gold Pistol!' }), /Pack id/],
    ['an upper-case dictionary name', packInput({ dictionaries: [{ fileName: 'W_PI_PISTOL.ytd', bytes: fakeYtd() }] }), /lower-case/],
    ['a non-resource file', packInput({ dictionaries: [{ fileName: 'w_pi_pistol.ytd', bytes: new Uint8Array(100) }] }), /RSC7/],
    ['a drawable named .ytd', packInput({ dictionaries: [{ fileName: 'w_pi_pistol.ytd', bytes: fakeYtd(165) }] }), /version 165/],
    ['a gen9 dictionary in a legacy pack', packInput({ dictionaries: [{ fileName: 'w_pi_pistol.ytd', bytes: fakeYtd(5) }] }), /gen9 texture dictionary/],
    ['a duplicate', packInput({ dictionaries: [{ fileName: 'a.ytd', bytes: fakeYtd() }, { fileName: 'a.ytd', bytes: fakeYtd() }] }), /twice/],
    ['no dictionaries', packInput({ dictionaries: [] }), /at least one/],
    ['empty metadata', packInput({ metadata: { ...META, author: '' } }), /Author/],
  ])('refuses %s', (_label, input, pattern) => {
    expect(() => buildModPack(input)).toThrow(SkinPackError);
    expect(() => buildModPack(input)).toThrow(pattern);
  });

  it('accepts gen9 dictionaries in a gen9 pack, with an unverified warning', () => {
    const pack = buildModPack(packInput({ gen: 'gen9', dictionaries: [{ fileName: 'w_pi_pistol.ytd', bytes: fakeYtd(5) }] }));
    expect(pack.notes.find((n) => n.level === 'warning')!.confidence).toBe('unverified');
  });

  it('verifyModPack flags a dictionary stored as a plain file', () => {
    const plain = new Uint8Array(200);
    const bytes = rawPack(assembly(), { 'content/w_pi_pistol.ytd': plain });
    const v = verifyModPack(bytes);
    expect(v.ok).toBe(false);
    expect(v.problems.join()).toMatch(/plain file/);
    const okBytes = writeRpf7([
      { path: 'assembly.xml', data: new TextEncoder().encode(assembly()) },
      { path: 'content/w_pi_pistol.ytd', data: fakeYtd() },
    ]).bytes;
    expect(verifyModPack(okBytes).ok).toBe(true);
    expect(verifyModPack(okBytes, { pureLevel: 1 }).ok).toBe(false);
  });

  it('writes a README with install steps and the pure-level limit', () => {
    const input = packInput();
    const text = buildModPackReadme(input, buildModPack(input).notes);
    expect(text).toContain('FiveM.app\\mods\\');
    expect(text).toContain('sv_pureLevel 0');
    expect(text).toContain('w_pi_pistol.ytd');
    expect(text).toContain('\r\n');
  });
});

describe('server resource', () => {
  it('puts the dictionaries in stream/ with an escaped manifest', () => {
    const r = buildStreamResource(packInput({ metadata: { ...META, author: "O'Brien\nend" } }));
    const files = unzipSync(r.zip);
    expect(Object.keys(files).sort()).toEqual(['gold_pistol/README.md', 'gold_pistol/fxmanifest.lua', 'gold_pistol/stream/w_pi_pistol.ytd']);
    const manifest = new TextDecoder().decode(files['gold_pistol/fxmanifest.lua']);
    expect(manifest).toContain("fx_version 'cerulean'");
    expect(manifest).toContain("author 'O\\'Brien end'");
    expect(new TextDecoder().decode(files['gold_pistol/README.md'])).toMatch(/Everyone on the server/);
    expect(files['gold_pistol/stream/w_pi_pistol.ytd']).toEqual(fakeYtd());
    expect(buildStreamResource(packInput()).zip).toEqual(buildStreamResource(packInput()).zip);
  });
});
