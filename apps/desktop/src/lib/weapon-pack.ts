/**
 * Weapon pack screen logic that does not touch React or the platform: turning what the user picked into a
 * `WeaponPackSelection`, the pack details checks, and the build-then-check-with-CodeWalker sequence.
 */
import { sha256Hex } from '@vfxforge/media';
import {
  PACK_ID,
  buildModPackReadme,
  buildWeaponPack,
  codewalkerListingProblems,
  validateMetadata,
  verifyModPack,
  weaponAttachments,
  type BuiltModPack,
  type CatalogWeapon,
  type DrawableInfo,
  type ModelChoice,
  type PackMetadata,
  type PickedFile,
  type TextureDictionaryInfo,
  type WeaponCatalog,
  type WeaponPackPlan,
  type WeaponPackSelection,
} from '@vfxforge/skins';

/** What the user picked for one model (the weapon itself or one attachment). Every part is optional while editing. */
export interface Slot {
  model?: PickedFile<DrawableInfo>;
  hiModel?: PickedFile<DrawableInfo>;
  textures?: PickedFile<TextureDictionaryInfo>;
}
export type SlotPart = keyof Slot;

export const isEmptySlot = (s: Slot | undefined) => !s || (!s.model && !s.hiModel && !s.textures);

export interface PackDetails {
  id: string;
  name: string;
  author: string;
  description: string;
  versionMajor: number;
  versionMinor: number;
}

/**
 * The selection the planner takes, or null when the weapon model is not chosen yet. `incomplete` lists slots that
 * have extras (high-detail model, textures) but no model: those extras would be silently unused, so they block.
 */
export function selectionFor(weapon: string, main: Slot, attachments: Readonly<Record<string, Slot>>): { selection: WeaponPackSelection | null; incomplete: string[] } {
  const incomplete: string[] = [];
  const choice = (label: string, s: Slot): ModelChoice | null => {
    if (!s.model) {
      if (!isEmptySlot(s)) incomplete.push(`${label}: choose a model (.ydr); the high-detail model and textures are only used with it.`);
      return null;
    }
    return { model: s.model, ...(s.hiModel ? { hiModel: s.hiModel } : {}), ...(s.textures ? { textures: s.textures } : {}) };
  };
  const mainChoice = choice('Weapon', main);
  const chosen = new Map<string, ModelChoice>();
  for (const [component, slot] of Object.entries(attachments)) {
    const c = choice(component, slot);
    if (c) chosen.set(component, c);
  }
  return { selection: mainChoice ? { weapon, main: mainChoice, attachments: chosen } : null, incomplete };
}

/** Keeps the attachment choices that also belong to `weapon`; the rest cannot be part of its pack. */
export function retainAttachments(catalog: WeaponCatalog, weapon: CatalogWeapon, attachments: Readonly<Record<string, Slot>>): { kept: Record<string, Slot>; dropped: string[] } {
  const allowed = new Set(weaponAttachments(catalog, weapon).replaceable.map((a) => a.component.name));
  const kept: Record<string, Slot> = {};
  const dropped: string[] = [];
  for (const [name, slot] of Object.entries(attachments)) {
    if (isEmptySlot(slot)) continue;
    if (allowed.has(name)) kept[name] = slot;
    else dropped.push(name);
  }
  return { kept, dropped };
}

/** A pack id that satisfies PACK_ID, derived from the weapon's model (`w_pi_pistol` -> `w_pi_pistol_custom`). */
export function suggestPackId(model: string): string {
  const base = model.toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z0-9]+/, '');
  const id = `${base || 'weapon'}_custom`.slice(0, 48);
  return PACK_ID.test(id) ? id : 'weapon_custom';
}

/** Field-level problems with the pack details, keyed by field; empty when they can be built. */
export function detailProblems(d: PackDetails): Partial<Record<keyof PackDetails, string>> {
  const out: Partial<Record<keyof PackDetails, string>> = {};
  if (!PACK_ID.test(d.id)) out.id = 'Lower-case letters, digits, "_" and "-", starting with a letter or digit (at most 48).';
  for (const message of validateMetadata(metadataOf(d))) {
    if (message.startsWith('Pack name')) out.name ??= message;
    else if (message.startsWith('Author')) out.author ??= message;
    else if (message.startsWith('Description')) out.description ??= message;
    else out.versionMajor ??= message;
  }
  return out;
}

export const metadataOf = (d: PackDetails): PackMetadata => ({ name: d.name, author: d.author, description: d.description, versionMajor: d.versionMajor, versionMinor: d.versionMinor });

/** Component type from weaponcomponents.meta -> readable kind: CWeaponComponentSuppressorInfo -> "Suppressor". */
export function componentKind(type: string): string {
  const core = type.replace(/^CWeaponComponent/, '').replace(/Info$/, '');
  if (!core) return 'Component';
  return core.replace(/([a-z])([A-Z])/g, '$1 $2');
}

export function filterWeapons(weapons: readonly CatalogWeapon[], query: string, label: (w: CatalogWeapon) => string): CatalogWeapon[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...weapons];
  return weapons.filter((w) => label(w).toLowerCase().includes(q) || w.name.toLowerCase().includes(q) || w.model.includes(q));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function describeDrawable(info: DrawableInfo): string {
  const parts = [info.hasSkeleton ? plural(info.bones.length, 'bone') : 'no skeleton'];
  if (info.lods.length) parts.push(info.lods.join(', '));
  parts.push(plural(info.embeddedTextures.length, 'embedded texture'));
  return parts.join(' · ');
}

export function describeDictionary(info: TextureDictionaryInfo): string {
  return plural(info.textures.length, 'texture');
}

export const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(2)} MB`);

export interface BuiltWeaponPack {
  pack: BuiltModPack;
  readme: string;
}

/**
 * Builds the pack, re-reads it the way FiveM's loader would, then has CodeWalker read it (`readPack`). Throws with
 * every problem found; a pack is only returned when all three agree.
 */
export async function buildAndCheck(plan: WeaponPackPlan, details: PackDetails, readPack: (bytes: Uint8Array) => Promise<unknown>, onStage?: (stage: 'building' | 'codewalker') => void): Promise<BuiltWeaponPack> {
  onStage?.('building');
  const pack = buildWeaponPack(plan, details.id, metadataOf(details));
  const local = verifyModPack(pack.bytes, { fileName: pack.fileName, gen: plan.gen });
  if (!local.ok) throw new Error(`The built pack failed its own check: ${local.problems.join('; ')}`);
  onStage?.('codewalker');
  const reply = await readPack(pack.bytes);
  const problems = codewalkerListingProblems(reply, pack, await sha256Hex(new TextEncoder().encode(pack.assemblyXml)));
  if (problems.length > 0) throw new Error(`CodeWalker's check of the built pack failed: ${problems.join('; ')}`);
  const readme = buildModPackReadme({ id: details.id, metadata: metadataOf(details), dictionaries: plan.files, gen: plan.gen }, pack.notes);
  return { pack, readme };
}
