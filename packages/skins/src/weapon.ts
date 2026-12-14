/**
 * Weapon packs: replace a weapon's model (and its attachments' models) with the user's own `.ydr` files.
 *
 * What a weapon and its attachments ARE comes from the user's own game, read by the bridge's `game-weapons` command
 * (weapons*.meta, weaponcomponents*.meta, and which .ydr/.ytd files exist). Nothing here hard-codes a weapon list.
 *
 * The plan names every file exactly as the game asset it replaces (FiveM replaces the asset whose name equals the
 * file's base name) and runs every check that can be made offline. Checks never silently fix anything: they are
 * notes, and the ones that would make a broken pack are `error`s that block the build.
 */
import { z } from 'zod';
import type { SkinNote } from './notes';
import type { PackMetadata } from './assembly';
import {
  MAX_STREAM_FILE_BYTES,
  SkinPackError,
  buildModPack,
  type BuiltModPack,
  YDR_RESOURCE_VERSION,
  YTD_RESOURCE_VERSION,
  type GameGen,
  type SkinDictionary,
} from './pack';

/* ------------------------------------------------------------------ catalog (from the bridge) */

const ModelFilesSchema = z.object({ ydr: z.boolean(), hiYdr: z.boolean(), ytd: z.boolean(), hiYtd: z.boolean() });

const NAME = z.string().max(128);
const MODEL = z.string().max(128).regex(/^[a-z0-9_]*$/, 'model names are lower-case letters, digits and "_"');

export const WeaponCatalogSchema = z.object({
  format: z.literal('vfxforge-weapon-catalog'),
  formatVersion: z.literal(1),
  generator: z.string().max(200),
  codewalkerCore: z.string().max(100),
  game: z.string().max(1024),
  gen: z.enum(['legacy', 'gen9']),
  executable: z.string().max(260).nullable(),
  scannedArchives: z.number().int().nonnegative(),
  metaFiles: z.array(z.object({ path: z.string().max(1024), kind: z.string().max(32), weapons: z.number().int(), components: z.number().int() })).max(10_000),
  weapons: z
    .array(
      z.object({
        name: NAME,
        model: MODEL,
        source: z.string().max(1024),
        files: ModelFilesSchema.nullable(),
        modelResource: z.string().max(64).nullable(),
        bones: z.array(z.string().max(200)).max(4096).nullable(),
        bonesError: z.string().max(400).nullable(),
        attachPoints: z.array(z.object({ bone: z.string().max(128), components: z.array(NAME).max(512) })).max(256),
      }),
    )
    .max(5000),
  components: z
    .array(z.object({ name: NAME, model: MODEL, type: z.string().max(128), source: z.string().max(1024), files: ModelFilesSchema.nullable() }))
    .max(20_000),
  warnings: z.array(z.string().max(2000)).max(1000),
  archiveErrors: z.array(z.string().max(2000)).max(1000),
});

export type WeaponCatalog = z.infer<typeof WeaponCatalogSchema>;
export type CatalogWeapon = WeaponCatalog['weapons'][number];
export type CatalogComponent = WeaponCatalog['components'][number];
export type ModelFiles = z.infer<typeof ModelFilesSchema>;

/** The catalog is a file on disk written by another program: it is validated, never trusted. */
export function parseWeaponCatalog(json: unknown): WeaponCatalog {
  const r = WeaponCatalogSchema.safeParse(json);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new Error(`The weapon list is not valid (${first ? `${first.path.join('.')}: ${first.message}` : 'unknown problem'}). Scan the game again.`);
  }
  return r.data;
}

/** Weapons that have a model file in the game, i.e. ones a pack can replace. */
export function replaceableWeapons(catalog: WeaponCatalog): CatalogWeapon[] {
  return catalog.weapons.filter((w) => w.model.length > 0 && w.files?.ydr);
}

/** Readable label: WEAPON_COMBATPISTOL -> "Combat Pistol"-ish without game text tables ("Combatpistol"). */
export function weaponLabel(name: string): string {
  const base = name.replace(/^WEAPON_/, '').toLowerCase().replace(/_/g, ' ');
  return base.replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\bMk(\d)\b/gi, 'Mk $1');
}

export interface WeaponAttachment {
  component: CatalogComponent;
  /** The weapon's attach bone for this component (from weapons.meta). */
  bone: string;
}

/** The weapon's attachments that have a model of their own in the game (only those can be replaced). */
export function weaponAttachments(catalog: WeaponCatalog, weapon: CatalogWeapon): { replaceable: WeaponAttachment[]; withoutModel: string[]; unknown: string[] } {
  const byName = new Map(catalog.components.map((c) => [c.name, c]));
  const replaceable: WeaponAttachment[] = [];
  const withoutModel: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const point of weapon.attachPoints) {
    for (const name of point.components) {
      if (seen.has(name)) continue;
      seen.add(name);
      const c = byName.get(name);
      if (!c) unknown.push(name);
      else if (!c.model || !c.files?.ydr) withoutModel.push(name);
      else replaceable.push({ component: c, bone: point.bone });
    }
  }
  return { replaceable, withoutModel, unknown };
}

/* ------------------------------------------------------------------ what the bridge says about a file */

export const DrawableInfoSchema = z.object({
  name: z.string().max(400),
  bytes: z.number().int().nonnegative(),
  gen: z.enum(['legacy', 'gen9']),
  resourceVersion: z.number().int(),
  hasSkeleton: z.boolean(),
  bones: z.array(z.object({ name: z.string().max(400), tag: z.number().int(), parent: z.number().int() })).max(4096),
  lods: z.array(z.string().max(16)).max(8),
  referencedTextures: z.array(z.string().max(400)).max(4096),
  embeddedTextures: z.array(z.object({ name: z.string().max(400), width: z.number().int(), height: z.number().int(), format: z.string().max(64) })).max(4096),
  warnings: z.array(z.string().max(2000)).max(1000),
});
export type DrawableInfo = z.infer<typeof DrawableInfoSchema>;

export const TextureDictionaryInfoSchema = z.object({
  bytes: z.number().int().nonnegative(),
  gen: z.enum(['legacy', 'gen9']),
  resourceVersion: z.number().int(),
  textures: z.array(z.object({ name: z.string().max(400), width: z.number().int(), height: z.number().int(), mipLevels: z.number().int(), format: z.string().max(64) })).max(4096),
});
export type TextureDictionaryInfo = z.infer<typeof TextureDictionaryInfoSchema>;

/** A file the user picked, with what the bridge read from it. */
export interface PickedFile<I> {
  /** The user's own file name (only for messages). */
  name: string;
  bytes: Uint8Array;
  info: I;
}

export interface ModelChoice {
  model: PickedFile<DrawableInfo>;
  /** Optional separate high-detail model; when absent the same model is used for `<target>_hi.ydr`. */
  hiModel?: PickedFile<DrawableInfo>;
  /** Optional texture dictionary for the model (written as `<target>.ytd`). */
  textures?: PickedFile<TextureDictionaryInfo>;
}

export interface WeaponPackSelection {
  /** e.g. `WEAPON_PISTOL`. */
  weapon: string;
  main: ModelChoice;
  /** Component name (e.g. `COMPONENT_AT_PI_SUPP_02`) -> replacement. */
  attachments: ReadonlyMap<string, ModelChoice>;
}

export interface PlannedFile {
  /** Name in the pack and the game asset it replaces, e.g. `w_pi_pistol_hi.ydr`. */
  target: string;
  /** The user's file it comes from. */
  from: string;
  /** What it is, for display: "weapon model", "weapon model (high detail)", "COMPONENT_… model", "… textures". */
  role: string;
}

export interface WeaponPackPlan {
  weapon: CatalogWeapon;
  gen: GameGen;
  files: SkinDictionary[];
  planned: PlannedFile[];
  notes: SkinNote[];
  /** Errors: when non-empty the pack must not be built. */
  blocking: string[];
}

/**
 * Weapon files FiveM ignores when the game build is older than 2545 (`g_blockedNames2372` in
 * gta-streaming-five/src/LoadStreamingFile.cpp, commit 385332334a38; only the weapon entries are copied here).
 */
const NEEDS_BUILD_2545 = new Set([
  'w_am_jerrycan_sf.ydr', 'w_am_jerrycan_sf.ytd', 'w_ar_heavyrifleh.ydr', 'w_ar_heavyrifleh.ytd', 'w_ar_heavyrifleh_hi.ydr',
  'w_ar_heavyrifleh_sight.ydr', 'w_ar_heavyrifleh_sight.ytd', 'w_ar_heavyrifleh_sight_hi.ydr', 'w_at_hrh_camo1.ydr',
  'w_at_hrh_camo1.ytd', 'w_lr_compactml.ydr', 'w_lr_compactml.ytd', 'w_lr_compactml_hi.ydr', 'w_lr_compactml_mag1.ydr',
  'w_lr_compactml_mag1.ytd', 'w_lr_ml_40mm.ydr', 'w_lr_ml_40mm.ytd', 'w_pi_appistol_sts.ydr', 'w_pi_appistol_sts.ytd',
  'w_pi_appistol_sts_hi.ydr', 'w_pi_appistol_sts_mag1.ydr', 'w_pi_appistol_sts_mag1.ytd', 'w_pi_appistol_sts_mag2.ydr',
  'w_pi_appistol_sts_mag2.ytd', 'w_sb_microsmg_las.ydr', 'w_sb_microsmg_las.ytd', 'w_sb_microsmg_las_hi.ydr',
  'w_sb_microsmg_las_mag1.ydr', 'w_sb_microsmg_las_mag2.ydr', 'w_sg_pumpshotgun_chs.ydr', 'w_sg_pumpshotgun_chs.ytd',
  'w_sg_pumpshotgun_chs_hi.ydr',
]);

const lower = (s: string) => s.toLowerCase();

export function planWeaponPack(catalog: WeaponCatalog, selection: WeaponPackSelection): WeaponPackPlan {
  const gen: GameGen = catalog.gen;
  const notes: SkinNote[] = [];
  const blocking: string[] = [];
  const files: SkinDictionary[] = [];
  const planned: PlannedFile[] = [];
  const err = (subject: string, message: string) => {
    blocking.push(`${subject}: ${message}`);
    notes.push({ level: 'error', confidence: 'verified', subject, message });
  };

  const weapon = catalog.weapons.find((w) => w.name === selection.weapon);
  if (!weapon) throw new Error(`${selection.weapon} is not in the weapon list of this game.`);
  if (!weapon.model || !weapon.files?.ydr) throw new Error(`${selection.weapon} has no model file in this game, so there is nothing to replace.`);

  const targets = new Map<string, string>(); // target file -> user file, to catch two choices writing one asset
  const add = (target: string, picked: PickedFile<unknown>, role: string) => {
    const prev = targets.get(target);
    if (prev !== undefined) {
      if (prev !== picked.name) err(target, `two of your choices would both replace this file (${prev} and ${picked.name})`);
      return;
    }
    targets.set(target, picked.name);
    files.push({ fileName: target, bytes: picked.bytes });
    planned.push({ target, from: picked.name, role });
    if (picked.bytes.length > MAX_STREAM_FILE_BYTES) {
      err(target, `${picked.name} is ${(picked.bytes.length / (1024 * 1024)).toFixed(1)} MiB; a file in a FiveM mod pack must be under 16 MiB (FiveM reads mod archive entries with a 24-bit size)`);
    }
    if (NEEDS_BUILD_2545.has(target)) {
      notes.push({ level: 'info', confidence: 'verified', subject: target, message: 'FiveM ignores this file on game builds older than 2545 (it is new in that build)' });
    }
  };

  const checkModel = (subject: string, picked: PickedFile<DrawableInfo>) => {
    const v = picked.info.resourceVersion;
    if (!YDR_RESOURCE_VERSION[gen].includes(v)) {
      err(subject, `${picked.name} is a ${picked.info.gen} drawable (RSC7 v${v}) but your game is ${gen === 'gen9' ? 'GTA V Enhanced (gen9)' : 'GTA V Legacy'}; convert it first`);
    }
    for (const w of picked.info.warnings) notes.push({ level: 'warning', confidence: 'verified', subject, message: `CodeWalker: ${w}` });
  };

  const checkTextures = (subject: string, choice: ModelChoice) => {
    const t = choice.textures;
    if (t && t.info.resourceVersion !== YTD_RESOURCE_VERSION[gen]) {
      err(subject, `${t.name} is a ${t.info.gen} texture dictionary (RSC7 v${t.info.resourceVersion}) but your game needs v${YTD_RESOURCE_VERSION[gen]}`);
    }
    const available = new Set<string>([
      ...choice.model.info.embeddedTextures.map((x) => lower(x.name)),
      ...(t?.info.textures.map((x) => lower(x.name)) ?? []),
    ]);
    const missing = choice.model.info.referencedTextures.filter((n) => !available.has(lower(n)));
    if (missing.length > 0) {
      notes.push({
        level: 'warning',
        confidence: 'unverified',
        subject,
        message: `the model uses textures that are neither inside it nor in ${t ? t.name : 'a texture dictionary you added'}: ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ` (+${missing.length - 12} more)` : ''}. Unless the game has textures with these names in a dictionary it loads for this model, they will be missing in game`,
      });
    }
    if (t) {
      const used = new Set(choice.model.info.referencedTextures.map(lower));
      const unused = t.info.textures.filter((x) => !used.has(lower(x.name))).map((x) => x.name);
      if (unused.length > 0 && used.size > 0) {
        notes.push({ level: 'info', confidence: 'verified', subject, message: `${t.name} has textures the model does not use: ${unused.slice(0, 8).join(', ')}${unused.length > 8 ? ' …' : ''}` });
      }
    }
  };

  /** Writes a model choice over `model` (+ `_hi`, `.ytd`, `+hi.ytd` where the game has them). */
  const place = (model: string, gameFiles: ModelFiles, choice: ModelChoice, role: string) => {
    checkModel(`${model}.ydr`, choice.model);
    add(`${model}.ydr`, choice.model, role);
    if (gameFiles.hiYdr) {
      const hi = choice.hiModel ?? choice.model;
      if (choice.hiModel) checkModel(`${model}_hi.ydr`, choice.hiModel);
      add(`${model}_hi.ydr`, hi, `${role} (high detail)`);
      if (!choice.hiModel) {
        notes.push({ level: 'info', confidence: 'inferred', subject: `${model}_hi.ydr`, message: `the game also has a high-detail model (${model}_hi.ydr, drawn up close and in first person); your model replaces it too` });
      }
    } else if (choice.hiModel) {
      notes.push({ level: 'warning', confidence: 'verified', subject: `${model}_hi.ydr`, message: `your game has no ${model}_hi.ydr, so the separate high-detail model you picked is not used` });
    }
    if (choice.textures) {
      add(`${model}.ytd`, choice.textures, `${role} textures`);
      if (!gameFiles.ytd) {
        notes.push({ level: 'warning', confidence: 'inferred', subject: `${model}.ytd`, message: `your game has no ${model}.ytd; the dictionary is added under that name, but whether the game loads it for this model is not known. Embedding the textures in the .ydr avoids the question` });
      }
      if (gameFiles.hiYtd) add(`${model}+hi.ytd`, choice.textures, `${role} textures (high detail)`);
    }
    checkTextures(`${model}.ydr`, choice);
  };

  // ---- the weapon itself
  place(weapon.model, weapon.files, selection.main, 'weapon model');

  const main = selection.main.model.info;
  const boneNames = new Set(main.bones.map((b) => lower(b.name)));
  if (!main.hasSkeleton || main.bones.length === 0) {
    notes.push({
      level: 'warning',
      confidence: 'inferred',
      subject: `${weapon.model}.ydr`,
      message: 'your model has no skeleton: the game attaches magazines, suppressors, lights and scopes to named bones, so none of them can be placed on it',
    });
  } else {
    const all = weaponAttachments(catalog, weapon);
    for (const point of weapon.attachPoints) {
      if (!point.bone || boneNames.has(lower(point.bone))) continue;
      const affected = point.components.filter((c) => all.replaceable.some((a) => a.component.name === c) || all.withoutModel.includes(c));
      notes.push({
        level: 'warning',
        confidence: 'inferred',
        subject: `${weapon.model}.ydr`,
        message: `your model has no bone "${point.bone}", which ${weapon.name} attaches ${affected.length ? affected.join(', ') : 'its components'} to; they will not sit on your model`,
      });
    }
    if (weapon.bones && weapon.bones.length > 0) {
      const attach = new Set(weapon.attachPoints.map((p) => lower(p.bone)));
      const missing = weapon.bones.filter((b) => b && !boneNames.has(lower(b)) && !attach.has(lower(b)));
      if (missing.length > 0) {
        notes.push({
          level: 'info',
          confidence: 'inferred',
          subject: `${weapon.model}.ydr`,
          message: `the original model has bones yours does not: ${missing.slice(0, 16).join(', ')}${missing.length > 16 ? ' …' : ''}. Effects or animations that use them may be misplaced`,
        });
      }
    } else if (weapon.bonesError) {
      notes.push({ level: 'info', confidence: 'verified', subject: `${weapon.model}.ydr`, message: `the original model's bones could not be read (${weapon.bonesError}), so they were not compared` });
    }
  }

  // ---- attachments
  const attachable = weaponAttachments(catalog, weapon);
  const byComponent = new Map(attachable.replaceable.map((a) => [a.component.name, a]));
  for (const [componentName, choice] of selection.attachments) {
    const a = byComponent.get(componentName);
    if (!a) {
      err(componentName, attachable.withoutModel.includes(componentName)
        ? `this attachment has no model of its own in the game, so there is nothing to replace`
        : `${weapon.name} has no such attachment in this game`);
      continue;
    }
    place(a.component.model, a.component.files!, choice, `${componentName} model`);
  }

  // ---- shared models: replacing a file changes every weapon that uses it
  const sharedBy = (model: string, except: string) => {
    const comps = new Set(catalog.components.filter((c) => c.model === model).map((c) => c.name));
    return catalog.weapons
      .filter((w) => w.name !== except && (w.model === model || w.attachPoints.some((p) => p.components.some((c) => comps.has(c)))))
      .map((w) => w.name);
  };
  for (const model of new Set([weapon.model, ...[...selection.attachments.keys()].map((c) => byComponent.get(c)?.component.model).filter((m): m is string => !!m)])) {
    const others = sharedBy(model, weapon.name);
    if (others.length > 0) {
      notes.push({
        level: 'warning',
        confidence: 'verified',
        subject: `${model}.ydr`,
        message: `this model is also used by ${others.slice(0, 8).join(', ')}${others.length > 8 ? ` and ${others.length - 8} more` : ''} in your game; they will show your replacement too`,
      });
    }
  }

  if (gen === 'gen9') {
    notes.push({ level: 'warning', confidence: 'unverified', subject: 'pack', message: 'GTA V Enhanced (gen9): whether FiveM loads mod packs for it has not been tested' });
  }
  return { weapon, gen, files, planned, notes, blocking };
}

/** Builds the mod pack for a plan; refuses while the plan has errors. */
export function buildWeaponPack(plan: WeaponPackPlan, id: string, metadata: PackMetadata): BuiltModPack {
  if (plan.blocking.length > 0) throw new SkinPackError(plan.blocking);
  const pack = buildModPack({ id, metadata, dictionaries: plan.files, gen: plan.gen });
  return { ...pack, notes: [...plan.notes, ...pack.notes] };
}
