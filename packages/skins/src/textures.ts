/**
 * Texture replacement planning for one texture dictionary (.ytd).
 *
 * Input is CodeWalker's XML for the donor dictionary (produced by the bridge's `ytd2xml`, with one .dds per texture
 * beside it). The plan rewrites only the textures you replace; every other texture keeps the DDS CodeWalker exported,
 * so `xml2ytd` rebuilds the dictionary with the same names, usages and flags.
 */
import { decodePng, encodeDds, resizeImage, validateDds, type DdsPixelFormat, type RgbaImage } from '@vfxforge/media';
import { parseXml, serializeTree, type XNode } from '@vfxforge/ypt';
import type { SkinNote } from './notes';

export interface DonorTexture {
  name: string;
  width: number;
  height: number;
  mipLevels: number;
  /** CodeWalker's TextureFormat name, e.g. D3DFMT_DXT5. */
  format: string;
  usage: string;
  /** DDS file name next to the XML. */
  fileName: string;
}

export interface DonorDictionary {
  root: XNode;
  textures: DonorTexture[];
}

/** File names this toolkit will read or write next to a dictionary XML. Untrusted XML cannot point elsewhere. */
export const SAFE_DDS_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.+\- ]{0,127}\.dds$/;

export function readDonorYtdXml(xml: string): DonorDictionary {
  const root = parseXml(xml);
  if (root.name !== 'TextureDictionary') throw new Error(`Expected a <TextureDictionary> root, found <${root.name}>.`);
  const textures: DonorTexture[] = [];
  const seen = new Set<string>();
  for (const item of root.children.filter((c) => c.name === 'Item')) {
    const get = (n: string) => item.children.find((c) => c.name === n);
    const num = (n: string) => Number(get(n)?.attrs.value ?? NaN);
    const name = get('Name')?.text ?? '';
    const fileName = get('FileName')?.text ?? '';
    if (name === '') throw new Error('A texture in the dictionary has no <Name>.');
    if (!SAFE_DDS_FILE.test(fileName) || fileName.includes('..')) {
      throw new Error(`Texture "${name}" refers to the file "${fileName}", which is not an allowed DDS file name.`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`The dictionary contains "${name}" twice.`);
    seen.add(key);
    const t: DonorTexture = {
      name,
      width: num('Width'),
      height: num('Height'),
      mipLevels: num('MipLevels'),
      format: get('Format')?.text ?? '',
      usage: get('Usage')?.text ?? '',
      fileName,
    };
    if (![t.width, t.height, t.mipLevels].every((v) => Number.isInteger(v) && v > 0)) {
      throw new Error(`Texture "${name}" has an invalid size or mip count.`);
    }
    textures.push(t);
  }
  if (textures.length === 0) throw new Error('The dictionary contains no textures.');
  return { root, textures };
}

export type ReplacementSource =
  | { kind: 'png'; bytes: Uint8Array; label?: string }
  | { kind: 'image'; image: RgbaImage; label?: string }
  | { kind: 'dds'; bytes: Uint8Array; label?: string };

export interface ReplacementOptions {
  /** 'match' (default) resizes the art to the original texture's size; 'keep' uses the art's own size. */
  resize?: 'match' | 'keep';
  /** Output format; 'auto' (default) keeps the original's family where it can (see formatFor). */
  format?: DdsPixelFormat | 'auto';
}

export interface TexturePlan {
  /** The dictionary XML to hand to `xml2ytd`. */
  xml: string;
  /** DDS files to write next to the XML (replaced textures only). */
  files: Map<string, Uint8Array>;
  replaced: Array<{ name: string; width: number; height: number; mipLevels: number; format: DdsPixelFormat | 'dds'; from: string }>;
  notes: SkinNote[];
}

const FORMAT_NAME: Record<DdsPixelFormat, string> = { BC1: 'D3DFMT_DXT1', BC3: 'D3DFMT_DXT5', BGRA8: 'D3DFMT_A8R8G8B8' };

/**
 * Chooses the DDS format for a replacement of a texture stored as `original`.
 * Only BC1 (DXT1), BC3 (DXT5) and BGRA8 (A8R8G8B8) can be encoded here.
 */
export function formatFor(original: string, image: RgbaImage): { format: DdsPixelFormat; changed: boolean; note?: string } {
  const translucent = hasPartialAlpha(image);
  switch (original) {
    case 'D3DFMT_DXT1':
      return translucent
        ? { format: 'BC3', changed: true, note: 'the art has soft transparency, which DXT1 cannot store, so it is written as DXT5' }
        : { format: 'BC1', changed: false };
    case 'D3DFMT_DXT3':
      return { format: 'BC3', changed: true, note: 'DXT3 is written as DXT5 (same block size, smoother alpha)' };
    case 'D3DFMT_DXT5':
      return { format: 'BC3', changed: false };
    case 'D3DFMT_A8R8G8B8':
      return { format: 'BGRA8', changed: false };
    case 'D3DFMT_X8R8G8B8':
    case 'D3DFMT_A8B8G8R8':
      return { format: 'BGRA8', changed: true, note: `${original} is written as A8R8G8B8 (same pixels, different channel layout)` };
    default:
      return {
        format: 'BC3',
        changed: true,
        note:
          `${original || 'this format'} cannot be encoded here, so the replacement is written as DXT5. ` +
          'For colour (diffuse) maps that is harmless; for normal or packed maps (ATI1/ATI2/BC5/BC7) the shader may read the channels differently — provide a DDS in the original format instead if the result looks wrong',
      };
  }
}

function hasPartialAlpha(img: RgbaImage): boolean {
  for (let i = 3; i < img.data.length; i += 4) {
    const a = img.data[i]!;
    if (a !== 255 && a !== 0) return true;
  }
  return false;
}

function hasAnyTransparency(img: RgbaImage): boolean {
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i] !== 255) return true;
  return false;
}

const isPow2 = (n: number) => (n & (n - 1)) === 0;

export function planTextureReplacements(
  donor: DonorDictionary,
  replacements: ReadonlyMap<string, ReplacementSource>,
  opts: ReplacementOptions = {},
): TexturePlan {
  const notes: SkinNote[] = [];
  const files = new Map<string, Uint8Array>();
  const replaced: TexturePlan['replaced'] = [];
  const byName = new Map(donor.textures.map((t) => [t.name.toLowerCase(), t]));
  const root = structuredClone(donor.root);

  if (replacements.size === 0) throw new Error('No textures to replace were given.');
  for (const [requested, source] of replacements) {
    const tex = byName.get(requested.toLowerCase());
    if (!tex) {
      throw new Error(
        `The dictionary has no texture "${requested}". It contains: ${donor.textures.map((t) => t.name).join(', ')}. ` +
          '(If the texture you see in game is not listed, it is probably embedded in the weapon model (.ydr) instead.)',
      );
    }
    const from = source.label ?? source.kind;
    let dds: Uint8Array;
    let outFormat: DdsPixelFormat | 'dds';
    let w: number;
    let h: number;
    let mips: number;

    if (source.kind === 'dds') {
      const v = validateDds(source.bytes);
      if (v.valid && v.info) {
        ({ width: w, height: h, mipLevels: mips } = v.info);
        outFormat = v.info.format;
        if (FORMAT_NAME[v.info.format] !== tex.format) {
          notes.push(note('warning', 'inferred', tex.name, `your DDS is ${FORMAT_NAME[v.info.format]}; the original texture is ${tex.format}`));
        }
      } else {
        // Formats this toolkit cannot decode (BC5/BC7, DX10 headers...) are passed to CodeWalker untouched;
        // its reader is the judge and the xml2ytd round-trip proves whether it understood the file.
        if (source.bytes.length < 128 || String.fromCharCode(...source.bytes.subarray(0, 4)) !== 'DDS ') {
          throw new Error(`The replacement for "${tex.name}" (${from}) is not a DDS file.`);
        }
        w = tex.width;
        h = tex.height;
        mips = tex.mipLevels;
        outFormat = 'dds';
        notes.push(
          note('info', 'unverified', tex.name, `your DDS could not be checked here (${v.errors[0] ?? 'unknown format'}); CodeWalker will read it as is`),
        );
      }
      dds = source.bytes;
      if (w !== tex.width || h !== tex.height) {
        notes.push(note('info', 'verified', tex.name, `your DDS is ${w}x${h}; the original is ${tex.width}x${tex.height} (UVs are relative, so it still maps)`));
      }
    } else {
      let image = source.kind === 'png' ? decodePng(source.bytes) : source.image;
      if ((opts.resize ?? 'match') === 'match' && (image.width !== tex.width || image.height !== tex.height)) {
        const aspectIn = image.width / image.height;
        const aspectOut = tex.width / tex.height;
        if (Math.abs(aspectIn - aspectOut) / aspectOut > 0.01) {
          notes.push(
            note(
              'warning',
              'verified',
              tex.name,
              `your art is ${image.width}x${image.height} but the texture is ${tex.width}x${tex.height}; it was stretched to fit — paint over the exported template to keep the UV layout`,
            ),
          );
        }
        image = resizeImage(image, tex.width, tex.height);
      }
      w = image.width;
      h = image.height;
      if (w > 8192 || h > 8192) throw new Error(`"${tex.name}": ${w}x${h} is larger than 8192x8192.`);
      const auto = formatFor(tex.format, image);
      const format = opts.format && opts.format !== 'auto' ? opts.format : auto.format;
      if (opts.format && opts.format !== 'auto' && FORMAT_NAME[format] !== tex.format) {
        notes.push(note('warning', 'inferred', tex.name, `written as ${FORMAT_NAME[format]} as requested; the original is ${tex.format}`));
      } else if (auto.changed && auto.note) {
        notes.push(note('warning', 'inferred', tex.name, auto.note));
      }
      if (format === 'BC1' && hasAnyTransparency(image)) {
        notes.push(note('info', 'verified', tex.name, 'fully transparent pixels are kept as DXT1 1-bit alpha'));
      }
      const wantMips = tex.mipLevels > 1;
      dds = encodeDds(image, { format, mipmaps: wantMips });
      const info = validateDds(dds).info;
      mips = info?.mipLevels ?? 1;
      outFormat = format;
      if (format !== 'BGRA8' && (w % 4 !== 0 || h % 4 !== 0)) {
        notes.push(note('warning', 'inferred', tex.name, `${w}x${h} is not a multiple of 4; block-compressed textures normally are`));
      }
    }
    if (!isPow2(w) || !isPow2(h)) {
      notes.push(note('warning', 'inferred', tex.name, `${w}x${h} is not a power of two; GTA's own textures always are`));
    }

    files.set(tex.fileName, dds);
    replaced.push({ name: tex.name, width: w, height: h, mipLevels: mips, format: outFormat, from });

    // Keep the XML consistent with the DDS (CodeWalker takes these values from the DDS anyway).
    const item = root.children.filter((c) => c.name === 'Item').find((i) => i.children.find((c) => c.name === 'Name')?.text === tex.name)!;
    const set = (n: string, value: string, asAttr: boolean) => {
      const el = item.children.find((c) => c.name === n);
      if (!el) return;
      if (asAttr) el.attrs.value = value;
      else el.text = value;
    };
    set('Width', String(w), true);
    set('Height', String(h), true);
    set('MipLevels', String(mips), true);
    if (outFormat !== 'dds') set('Format', FORMAT_NAME[outFormat], false);
  }

  return { xml: serializeTree(root), files, replaced, notes };
}

function note(level: SkinNote['level'], confidence: SkinNote['confidence'], subject: string, message: string): SkinNote {
  return { level, confidence, subject, message };
}
