/**
 * Weapon packs from the command line: the same planner, build and CodeWalker check as the desktop Weapon Pack screen,
 * driven by a small JSON project file instead of pickers.
 *
 *   skins game    <gta-folder> [--out weapons.json]   scan the game (weapons, attachments, model files, bones)
 *   skins weapons <weapons.json> [WEAPON_NAME]         list the weapons, or one weapon's attachments and target files
 *   skins init-weapon [weapon.json]                    write a project template
 *   skins weapon  <weapon.json> [--out <folder>]       build <id>.rpf
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { formatNote, type SkinNote } from '../notes';
import { buildModPackReadme, verifyModPack } from '../pack';
import {
  buildWeaponPack,
  parseWeaponCatalog,
  planWeaponPack,
  type DrawableInfo,
  type ModelChoice,
  type PickedFile,
  type TextureDictionaryInfo,
  type WeaponCatalog,
  type WeaponPackPlan,
} from '../weapon';
import { bridgeVersion, type BridgeConfig } from './bridge';
import { atomicWrite, checkWithCodeWalker, readCapped } from './pipeline';
import { drawableInfo, textureDictionaryInfo } from './weapon';

const ModelFiles = z
  .object({
    /** Your model (.ydr): replaces the game model. */
    model: z.string().min(1),
    /** Optional separate close-up model (.ydr) for `<model>_hi.ydr`; without it `model` is used there too. */
    hiModel: z.string().min(1).optional(),
    /** Optional texture dictionary (.ytd) for textures the model does not embed. */
    textures: z.string().min(1).optional(),
  })
  .strict();

export const WeaponProjectSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    author: z.string(),
    description: z.string(),
    version: z.string().regex(/^\d{1,4}\.\d{1,4}$/, 'version must look like 1.0').default('1.0'),
    /** The weapon list written by `skins game`. */
    catalog: z.string().min(1),
    /** The weapon to replace, e.g. WEAPON_PISTOL (see `skins weapons`). */
    weapon: z.string().min(1),
    main: ModelFiles,
    /** Component name (e.g. COMPONENT_AT_PI_SUPP_02) -> its replacement. */
    attachments: z.record(z.string(), ModelFiles).default({}),
  })
  .strict();
export type WeaponProject = z.infer<typeof WeaponProjectSchema>;

export function weaponProjectTemplate(): WeaponProject {
  return {
    id: 'my_pistol',
    name: 'My Pistol',
    author: 'Your name',
    description: 'A new model for the pistol.',
    version: '1.0',
    catalog: 'weapons.json',
    weapon: 'WEAPON_PISTOL',
    main: { model: 'models/my_pistol.ydr' },
    attachments: {},
  };
}

export function loadWeaponProject(file: string): WeaponProject {
  let raw: unknown;
  try {
    raw = JSON.parse(readCapped(file).toString('utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = WeaponProjectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${file} is not a valid weapon project:\n${parsed.error.issues.map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')}`);
  }
  return parsed.data;
}

export function loadCatalog(file: string): WeaponCatalog {
  let raw: unknown;
  try {
    raw = JSON.parse(readCapped(file).toString('utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  return parseWeaponCatalog(raw);
}

export interface WeaponBuildReport {
  status: 'complete';
  pack: { file: string; bytes: number; guid: string };
  weapon: string;
  gen: 'legacy' | 'gen9';
  planned: WeaponPackPlan['planned'];
  codewalker: { bridge: string; core: string; archiveEntries: number };
  notes: SkinNote[];
}

/**
 * Plans and builds the pack; every file is copied to a private folder first and CodeWalker describes that copy, so
 * what was checked is exactly what is packed. Nothing is written to `outDir` unless every check passes.
 */
export function buildWeaponProject(projectFile: string, opts: { outDir: string; bridge: BridgeConfig; log?: (line: string) => void }): WeaponBuildReport {
  const log = opts.log ?? (() => {});
  const project = loadWeaponProject(projectFile);
  const at = (p: string) => resolve(dirname(resolve(projectFile)), p);
  const catalog = loadCatalog(at(project.catalog));
  const [versionMajor, versionMinor] = project.version.split('.').map((n) => Number.parseInt(n, 10)) as [number, number];
  const metadata = { name: project.name, author: project.author, description: project.description, versionMajor, versionMinor };
  const info = bridgeVersion(opts.bridge);

  const work = mkdtempSync(join(tmpdir(), 'vfxforge-weapon-'));
  try {
    let n = 0;
    const copy = (file: string, ext: '.ydr' | '.ytd') => {
      const src = at(file);
      if (!src.toLowerCase().endsWith(ext)) throw new Error(`${file}: expected a ${ext} file.`);
      const dst = join(work, `${++n}${ext}`);
      copyFileSync(src, dst);
      return { name: basename(src), dst };
    };
    const model = (file: string): PickedFile<DrawableInfo> => {
      const { name, dst } = copy(file, '.ydr');
      log(`Reading ${file}`);
      return { name, bytes: new Uint8Array(readCapped(dst)), info: drawableInfo(opts.bridge, dst) };
    };
    const textures = (file: string): PickedFile<TextureDictionaryInfo> => {
      const { name, dst } = copy(file, '.ytd');
      log(`Reading ${file}`);
      return { name, bytes: new Uint8Array(readCapped(dst)), info: textureDictionaryInfo(opts.bridge, dst) };
    };
    const choice = (m: z.infer<typeof ModelFiles>): ModelChoice => ({
      model: model(m.model),
      ...(m.hiModel ? { hiModel: model(m.hiModel) } : {}),
      ...(m.textures ? { textures: textures(m.textures) } : {}),
    });

    const plan = planWeaponPack(catalog, {
      weapon: project.weapon,
      main: choice(project.main),
      attachments: new Map(Object.entries(project.attachments).map(([component, m]) => [component, choice(m)])),
    });
    for (const p of plan.planned) log(`${p.target.padEnd(32)} <- ${p.from} (${p.role})`);
    for (const note of plan.notes) log(formatNote(note));

    log('Packing the mod archive');
    const pack = buildWeaponPack(plan, project.id, metadata); // refuses while the plan has errors
    const local = verifyModPack(pack.bytes, { fileName: pack.fileName, gen: plan.gen });
    if (!local.ok) throw new Error(`The built pack failed its own check: ${local.problems.join('; ')}`);

    log('Checking the archive with CodeWalker');
    const rpfPath = join(work, pack.fileName);
    writeFileSync(rpfPath, pack.bytes);
    const cw = checkWithCodeWalker(opts.bridge, rpfPath, pack);

    mkdirSync(opts.outDir, { recursive: true });
    atomicWrite(join(opts.outDir, pack.fileName), pack.bytes);
    atomicWrite(join(opts.outDir, 'README.txt'), buildModPackReadme({ id: project.id, metadata, dictionaries: plan.files, gen: plan.gen }, pack.notes));
    const report: WeaponBuildReport = {
      status: 'complete',
      pack: { file: pack.fileName, bytes: pack.bytes.length, guid: pack.guid },
      weapon: plan.weapon.name,
      gen: plan.gen,
      planned: plan.planned,
      codewalker: { bridge: info.version, core: info.codewalkerCore, archiveEntries: cw.archiveEntries },
      notes: pack.notes,
    };
    atomicWrite(join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    for (const note of pack.notes.slice(plan.notes.length)) log(formatNote(note));
    return report;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
