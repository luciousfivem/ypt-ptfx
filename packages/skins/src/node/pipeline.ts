/**
 * The skin toolkit's Node pipeline: inspect a donor dictionary, build a pack from a project file, verify a pack.
 *
 * Like the particle exporter, a build is all-or-nothing: every texture is converted and read back by CodeWalker,
 * the pack passes the FiveM loader simulation and (with the bridge) CodeWalker's own RPF reader, and only then are
 * files written to the output folder. A failure writes nothing there.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { decodeDds, encodePng, hasPngSignature } from '@vfxforge/media';
import {
  DICTIONARY_FILE,
  buildModPack,
  buildModPackReadme,
  buildStreamResource,
  formatNote,
  planTextureReplacements,
  readDonorYtdXml,
  verifyModPack,
  type BuiltModPack,
  type DonorTexture,
  type GameGen,
  type ReplacementSource,
  type SkinDictionary,
  type SkinNote,
  type SkinPackInput,
} from '../index';
import { BridgeError, bridgeVersion, runBridge, type BridgeConfig } from './bridge';

const MAX_INPUT_BYTES = 256 * 1024 * 1024;

/* ------------------------------------------------------------------ project file */

const DonorEntry = z
  .object({
    /** The original .ytd, extracted from your game files with CodeWalker or OpenIV. */
    donor: z.string().min(1),
    /** Name of the dictionary in the pack; defaults to the donor's file name. */
    output: z.string().optional(),
    /** texture name -> PNG or DDS file. */
    textures: z.record(z.string(), z.string().min(1)),
    resize: z.enum(['match', 'keep']).default('match'),
    format: z.enum(['auto', 'BC1', 'BC3', 'BGRA8']).default('auto'),
  })
  .strict();

const PrebuiltEntry = z
  .object({
    /** A finished .ytd (made in OpenIV, CodeWalker, …), packed as it is. */
    ytd: z.string().min(1),
    output: z.string().optional(),
  })
  .strict();

export const SkinProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    author: z.string(),
    description: z.string(),
    version: z.string().regex(/^\d{1,4}\.\d{1,4}$/, 'version must look like 1.0').default('1.0'),
    gen: z.enum(['legacy', 'gen9']).default('legacy'),
    dictionaries: z.array(z.union([DonorEntry, PrebuiltEntry])).min(1),
    /** Also write a server resource (everyone on the server sees it). */
    resource: z.boolean().default(false),
  })
  .strict();

export type SkinProject = z.infer<typeof SkinProjectSchema>;

export function loadProject(file: string): SkinProject {
  let raw: unknown;
  try {
    raw = JSON.parse(readCapped(file).toString('utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = SkinProjectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${file} is not a valid skin project:\n${parsed.error.issues.map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')}`);
  }
  return parsed.data;
}

export function projectTemplate(): SkinProject {
  return {
    id: 'my_pistol_skin',
    name: 'My Pistol Skin',
    author: 'Your name',
    description: 'A custom finish for the pistol.',
    version: '1.0',
    gen: 'legacy',
    dictionaries: [{ donor: 'donors/w_pi_pistol.ytd', textures: { w_pi_pistol: 'art/w_pi_pistol.png' }, resize: 'match', format: 'auto' }],
    resource: false,
  };
}

/* ------------------------------------------------------------------ helpers */

function readCapped(file: string): Buffer {
  const size = statSync(file).size;
  if (size > MAX_INPUT_BYTES) throw new Error(`${file} is larger than ${MAX_INPUT_BYTES / 1024 / 1024} MiB.`);
  return readFileSync(file);
}

function atomicWrite(path: string, data: Uint8Array | string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

interface BridgeTexture {
  name: string;
  width: number;
  height: number;
  mipLevels: number;
  format: string;
  usage: string;
  dataBytes: number;
}

/* ------------------------------------------------------------------ inspect */

export interface InspectResult {
  folder: string;
  xml: string;
  gen: GameGen;
  textures: Array<BridgeTexture & { dds: string; png: string | null; note?: string }>;
}

/**
 * Extracts a donor dictionary into `outDir`: CodeWalker XML, one DDS per texture, and a PNG of each texture's top
 * mip level (when its format can be decoded here) to paint over.
 */
export function inspectDictionary(bridge: BridgeConfig, ytdFile: string, outDir: string): InspectResult {
  readCapped(ytdFile);
  mkdirSync(outDir, { recursive: true });
  if (readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty; choose an empty or new folder.`);
  const stem = basename(ytdFile).replace(/\.ytd$/i, '');
  const xmlPath = join(outDir, `${stem}.ytd.xml`);
  const reply = runBridge(bridge, ['ytd2xml', '--in', resolve(ytdFile), '--out', resolve(xmlPath)]);
  const textures = (reply.textures as BridgeTexture[]).map((t) => {
    const dds = join(outDir, `${t.name}.dds`);
    try {
      const { levels } = decodeDds(new Uint8Array(readFileSync(dds)));
      const png = join(outDir, `${t.name}.png`);
      writeFileSync(png, encodePng(levels[0]!));
      return { ...t, dds, png };
    } catch (e) {
      return { ...t, dds, png: null, note: `no PNG preview (${(e as Error).message.split('\n')[0]}); open the .dds in an image editor` };
    }
  });
  return { folder: outDir, xml: xmlPath, gen: reply.gen === 'gen9' ? 'gen9' : 'legacy', textures };
}

/* ------------------------------------------------------------------ build */

export interface DictionaryReport {
  file: string;
  source: 'donor' | 'prebuilt';
  from: string;
  replaced: Array<{ name: string; width: number; height: number; mipLevels: number; format: string; from: string }>;
  textures: BridgeTexture[];
  codewalkerRoundTrip: { ok: boolean; notes: string[] } | null;
}

export interface BuildReport {
  status: 'complete';
  pack: { file: string; bytes: number; sha256: string; guid: string };
  resource: { file: string; bytes: number } | null;
  gen: GameGen;
  dictionaries: DictionaryReport[];
  fivemSimulation: { packageLoaded: boolean; streamingOverrides: string[]; warnings: string[] };
  codewalker: { checked: boolean; bridge?: string; core?: string; archiveEntries?: number; reason?: string };
  notes: SkinNote[];
}

export interface BuildOptions {
  outDir: string;
  /** Needed for donor dictionaries; optional for prebuilt-only packs (then CodeWalker's archive check is skipped). */
  bridge: BridgeConfig | null;
  bridgeMissingReason?: string;
  log?: (line: string) => void;
}

export function buildSkinProject(projectFile: string, opts: BuildOptions): BuildReport {
  const log = opts.log ?? (() => {});
  const project = loadProject(projectFile);
  const base = dirname(resolve(projectFile));
  const at = (p: string) => resolve(base, p);
  const [vMajor, vMinor] = project.version.split('.').map((n) => Number.parseInt(n, 10)) as [number, number];
  const needsBridge = project.dictionaries.some((d) => 'donor' in d);
  if (needsBridge && !opts.bridge) {
    throw new Error(`Replacing textures needs the CodeWalker bridge. ${opts.bridgeMissingReason ?? ''}`.trim());
  }
  const bridgeInfo = opts.bridge ? bridgeVersion(opts.bridge) : null;

  const work = mkdtempSync(join(tmpdir(), 'vfxforge-skin-'));
  try {
    const dictionaries: SkinDictionary[] = [];
    const reports: DictionaryReport[] = [];
    const notes: SkinNote[] = [];

    project.dictionaries.forEach((entry, i) => {
      const sourcePath = at('donor' in entry ? entry.donor : entry.ytd);
      const fileName = (entry.output ?? basename(sourcePath)).toLowerCase();
      if (!DICTIONARY_FILE.test(fileName)) {
        throw new Error(`"${fileName}" is not a GTA texture dictionary name (lower-case, ending in .ytd). Set "output" to the asset you are replacing.`);
      }
      if ('ytd' in entry) {
        log(`Packing ${fileName} (prebuilt)`);
        dictionaries.push({ fileName, bytes: new Uint8Array(readCapped(sourcePath)) });
        reports.push({ file: fileName, source: 'prebuilt', from: entry.ytd, replaced: [], textures: [], codewalkerRoundTrip: null });
        return;
      }

      log(`Reading ${basename(sourcePath)} with CodeWalker`);
      const dir = join(work, `d${i}`);
      mkdirSync(dir);
      const donorCopy = join(dir, 'donor.ytd');
      writeFileSync(donorCopy, readCapped(sourcePath));
      const xmlPath = join(dir, 'dictionary.ytd.xml');
      const extracted = runBridge(opts.bridge!, ['ytd2xml', '--in', donorCopy, '--out', xmlPath]);
      if (extracted.gen !== project.gen) {
        throw new Error(`${entry.donor} is a ${String(extracted.gen)} dictionary but the project targets ${project.gen}.`);
      }
      const donor = readDonorYtdXml(readFileSync(xmlPath, 'utf8'));

      const replacements = new Map<string, ReplacementSource>();
      for (const [texture, artFile] of Object.entries(entry.textures)) {
        const bytes = new Uint8Array(readCapped(at(artFile)));
        if (hasPngSignature(bytes)) replacements.set(texture, { kind: 'png', bytes, label: artFile });
        else if (bytes.length >= 4 && String.fromCharCode(...bytes.subarray(0, 4)) === 'DDS ') replacements.set(texture, { kind: 'dds', bytes, label: artFile });
        else throw new Error(`${artFile} is neither a PNG nor a DDS file (checked by content, not by name).`);
      }
      const plan = planTextureReplacements(donor, replacements, { resize: entry.resize, format: entry.format });
      notes.push(...plan.notes.map((n) => ({ ...n, subject: `${fileName} / ${n.subject}` })));
      for (const [name, bytes] of plan.files) writeFileSync(join(dir, name), bytes);
      writeFileSync(xmlPath, plan.xml);

      log(`Building ${fileName} with CodeWalker (${plan.replaced.map((r) => r.name).join(', ')})`);
      const outYtd = join(dir, 'out.ytd');
      const built = runBridge(opts.bridge!, ['xml2ytd', '--in', xmlPath, '--out', outYtd, '--gen', project.gen]);
      const rt = built.roundTrip as { ok: boolean; mismatches: string[]; notes?: string[] };
      if (!rt.ok) throw new Error(`CodeWalker could not read ${fileName} back identically: ${rt.mismatches.join('; ')}`);
      const textures = built.textures as BridgeTexture[];
      checkBuiltTextures(fileName, donor.textures, plan.replaced, textures);

      dictionaries.push({ fileName, bytes: new Uint8Array(readFileSync(outYtd)) });
      reports.push({
        file: fileName,
        source: 'donor',
        from: entry.donor,
        replaced: plan.replaced.map((r) => ({ ...r, format: String(r.format) })),
        textures,
        codewalkerRoundTrip: { ok: true, notes: rt.notes ?? [] },
      });
    });

    const input: SkinPackInput = {
      id: project.id,
      metadata: { name: project.name, author: project.author, description: project.description, versionMajor: vMajor, versionMinor: vMinor },
      dictionaries,
      gen: project.gen,
    };
    log('Packing the mod archive');
    const pack: BuiltModPack = buildModPack(input);
    notes.push(...pack.notes);

    let codewalker: BuildReport['codewalker'] = { checked: false, reason: opts.bridgeMissingReason ?? 'bridge not available' };
    if (opts.bridge) {
      log('Checking the archive with CodeWalker');
      const rpfPath = join(work, pack.fileName);
      writeFileSync(rpfPath, pack.bytes);
      codewalker = { checked: true, bridge: bridgeInfo!.version, core: bridgeInfo!.codewalkerCore, ...checkWithCodeWalker(opts.bridge, rpfPath, pack) };
    }

    const resource = project.resource ? buildStreamResource(input) : null;

    // Everything passed: write the outputs.
    mkdirSync(opts.outDir, { recursive: true });
    atomicWrite(join(opts.outDir, pack.fileName), pack.bytes);
    atomicWrite(join(opts.outDir, 'README.txt'), buildModPackReadme(input, pack.notes));
    let resourceInfo: BuildReport['resource'] = null;
    if (resource) {
      const zipName = `${project.id}-server-resource.zip`;
      atomicWrite(join(opts.outDir, zipName), resource.zip);
      resourceInfo = { file: zipName, bytes: resource.zip.length };
    }
    const report: BuildReport = {
      status: 'complete',
      pack: { file: pack.fileName, bytes: pack.bytes.length, sha256: sha256(pack.bytes), guid: pack.guid },
      resource: resourceInfo,
      gen: project.gen,
      dictionaries: reports,
      fivemSimulation: {
        packageLoaded: pack.simulation.packageLoaded,
        streamingOverrides: pack.simulation.streamingOverrides.map((o) => o.asset),
        warnings: pack.simulation.warnings,
      },
      codewalker,
      notes,
    };
    atomicWrite(join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    for (const n of notes) log(formatNote(n));
    return report;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function checkBuiltTextures(
  file: string,
  donor: readonly DonorTexture[],
  replaced: ReadonlyArray<{ name: string; width: number; height: number }>,
  built: readonly BridgeTexture[],
): void {
  const byName = new Map(built.map((t) => [t.name, t]));
  for (const d of donor) {
    if (!byName.has(d.name)) throw new Error(`${file}: texture "${d.name}" is missing from the rebuilt dictionary.`);
  }
  if (built.length !== donor.length) throw new Error(`${file}: the rebuilt dictionary has ${built.length} textures, the original ${donor.length}.`);
  for (const r of replaced) {
    const t = byName.get(r.name)!;
    if (t.width !== r.width || t.height !== r.height) {
      throw new Error(`${file}: "${r.name}" came back as ${t.width}x${t.height}, expected ${r.width}x${r.height}.`);
    }
  }
}

interface RpfListReply {
  ok: boolean;
  encryption: string;
  entryCount: number;
  entries: Array<{ path: string; kind: string; sha256?: string | null; systemFlags?: number; graphicsFlags?: number }>;
  ytds: Array<{ path: string; ok: boolean; error?: string; textures: BridgeTexture[] }>;
  errors: string[];
}

/** CodeWalker's RPF reader is the independent check of this package's RPF writer. */
function checkWithCodeWalker(bridge: BridgeConfig, rpfPath: string, pack: BuiltModPack): { archiveEntries: number } {
  const reply = runBridge(bridge, ['rpf-list', '--in', rpfPath]) as unknown as RpfListReply;
  const problems: string[] = [...(reply.errors ?? [])];
  if (reply.encryption !== 'OPEN') problems.push(`CodeWalker sees encryption ${reply.encryption}, expected OPEN`);
  const assembly = reply.entries.find((e) => e.path === 'assembly.xml');
  if (!assembly) problems.push('CodeWalker does not see assembly.xml');
  else if (assembly.sha256 !== sha256(new TextEncoder().encode(pack.assemblyXml))) problems.push('CodeWalker extracted a different assembly.xml');
  for (const o of pack.simulation.streamingOverrides) {
    const y = reply.ytds.find((x) => x.path === o.file);
    if (!y) problems.push(`CodeWalker does not see ${o.file}`);
    else if (!y.ok) problems.push(`CodeWalker could not load ${o.file}: ${y.error ?? 'no textures'}`);
  }
  if (problems.length > 0) throw new BridgeError('rpf_check_failed', `CodeWalker's check of the archive failed: ${problems.join('; ')}`);
  return { archiveEntries: reply.entryCount };
}

/* ------------------------------------------------------------------ verify */

export function verifyPackFile(file: string, opts: { pureLevel?: 0 | 1 | 2; gen?: GameGen; bridge?: BridgeConfig | null } = {}) {
  const bytes = new Uint8Array(readCapped(file));
  const result = verifyModPack(bytes, { pureLevel: opts.pureLevel ?? 0, fileName: basename(file), gen: opts.gen ?? 'legacy' });
  let codewalker: RpfListReply | null = null;
  if (opts.bridge) codewalker = runBridge(opts.bridge, ['rpf-list', '--in', resolve(file)]) as unknown as RpfListReply;
  const codewalkerProblems = codewalker
    ? [...codewalker.errors, ...codewalker.ytds.filter((y) => !y.ok).map((y) => `${y.path}: ${y.error ?? 'not loadable'}`)]
    : [];
  return { ...result, ok: result.ok && codewalkerProblems.length === 0, codewalker, codewalkerProblems };
}
