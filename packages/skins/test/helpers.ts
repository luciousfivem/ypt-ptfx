import { writeU32, writeRpf7, type RpfInputFile } from '@vfxforge/rpf';
import { createImage, type RgbaImage } from '@vfxforge/media';
import type { PackMetadata, SkinPackInput } from '../src';

/** Bytes that pass as a compiled texture dictionary header (RSC7, given version) — not a real dictionary. */
export function fakeYtd(version = 13, payload = 64): Uint8Array {
  const b = new Uint8Array(16 + payload);
  writeU32(b, 0, 0x37435352);
  writeU32(b, 4, version);
  writeU32(b, 8, 0x00000010);
  writeU32(b, 12, 0xd0000020);
  for (let i = 16; i < b.length; i++) b[i] = i & 0xff;
  return b;
}

export const META: PackMetadata = {
  name: 'Gold Pistol',
  author: 'Tester',
  description: 'A gold finish.',
  versionMajor: 1,
  versionMinor: 0,
};

export const packInput = (over: Partial<SkinPackInput> = {}): SkinPackInput => ({
  id: 'gold_pistol',
  metadata: META,
  dictionaries: [{ fileName: 'w_pi_pistol.ytd', bytes: fakeYtd() }],
  ...over,
});

/** A mod-pack archive with an arbitrary assembly.xml, for loader-simulation cases. */
export function rawPack(assemblyXml: string | null, files: Record<string, Uint8Array> = { 'content/w_pi_pistol.ytd': fakeYtd() }): Uint8Array {
  const entries: RpfInputFile[] = Object.entries(files).map(([path, data]) => ({ path, data }));
  if (assemblyXml !== null) entries.push({ path: 'assembly.xml', data: new TextEncoder().encode(assemblyXml) });
  return writeRpf7(entries).bytes;
}

export function assembly(opts: { id?: string | null; target?: string; metadata?: string; content?: string } = {}): string {
  const id = opts.id === undefined ? '{11111111-2222-5333-8444-555555555555}' : opts.id;
  const metadata =
    opts.metadata ??
    `<metadata><name>N</name><version><major>1</major><minor>2</minor></version><author><displayName>A</displayName></author><description>D</description></metadata>`;
  const content =
    opts.content ??
    `<content><archive path="x64v.rpf"><archive path="models\\cdimages\\weapons.rpf"><add source="w_pi_pistol.ytd">w_pi_pistol.ytd</add></archive></archive></content>`;
  return `<?xml version="1.0" encoding="UTF-8"?><package version="2.2"${id === null ? '' : ` id="${id}"`} target="${opts.target ?? 'Five'}">${metadata}${content}</package>`;
}

export function gradient(w: number, h: number, alpha: (x: number, y: number) => number = () => 255): RgbaImage {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      img.data[i] = (x * 255) / Math.max(1, w - 1);
      img.data[i + 1] = (y * 255) / Math.max(1, h - 1);
      img.data[i + 2] = 60;
      img.data[i + 3] = alpha(x, y);
    }
  }
  return img;
}

export const DONOR_XML = `<?xml version="1.0" encoding="UTF-8"?>
<TextureDictionary>
 <Item>
  <Name>w_pi_pistol</Name>
  <Unk32 value="0" />
  <Usage>DIFFUSE</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="64" />
  <Height value="64" />
  <MipLevels value="7" />
  <Format>D3DFMT_DXT1</Format>
  <FileName>w_pi_pistol.dds</FileName>
 </Item>
 <Item>
  <Name>w_pi_pistol_n</Name>
  <Unk32 value="0" />
  <Usage>NORMAL</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="32" />
  <Height value="32" />
  <MipLevels value="6" />
  <Format>D3DFMT_ATI2</Format>
  <FileName>w_pi_pistol_n.dds</FileName>
 </Item>
 <Item>
  <Name>w_pi_pistol_s</Name>
  <Unk32 value="0" />
  <Usage>SPECULAR</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="32" />
  <Height value="32" />
  <MipLevels value="6" />
  <Format>D3DFMT_A8R8G8B8</Format>
  <FileName>w_pi_pistol_s.dds</FileName>
 </Item>
</TextureDictionary>
`;

/** Bytes that pass as a compiled drawable header (RSC7; the version is in the page flags like the game writes it). */
export function fakeYdr(version = 165, payload = 64): Uint8Array {
  const b = new Uint8Array(16 + payload);
  writeU32(b, 0, 0x37435352);
  writeU32(b, 4, version);
  writeU32(b, 8, (((version >> 4) & 0xf) << 28) | 0x10);
  writeU32(b, 12, ((version & 0xf) << 28) | 0x20);
  for (let i = 16; i < b.length; i++) b[i] = (i * 7) & 0xff;
  return b;
}
