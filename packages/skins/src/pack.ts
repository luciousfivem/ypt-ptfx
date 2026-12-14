/**
 * Weapon-skin packs: the client-side FiveM mod pack (`<id>.rpf` for the player's `mods` folder) and, optionally,
 * the same dictionaries as a server resource (`stream/`), which every player on the server sees.
 */
import { zipSync } from 'fflate';
import { luaEscape } from '@vfxforge/core';
import { readRpf7, readRpfFileByPath, writeRpf7, readU32, RSC7_MAGIC, RpfError } from '@vfxforge/rpf';
import { WEAPON_ARCHIVE_ROOTS, buildAssemblyXml, cleanText, packGuid, validateMetadata, type PackMetadata } from './assembly';
import { simulateFiveMModLoader, type LoaderSimulation, type PureLevel } from './loader';
import type { SkinNote } from './notes';

export type GameGen = 'legacy' | 'gen9';

/** RSC7 resource versions of a texture dictionary (CodeWalker `YtdFile.GetVersion`). */
export const YTD_RESOURCE_VERSION: Record<GameGen, number> = { legacy: 13, gen9: 5 };

/**
 * RSC7 resource versions of a drawable (CodeWalker `YdrFile.GetVersion`: 165 legacy, 159 gen9; its reader also takes
 * 154 as gen9).
 */
export const YDR_RESOURCE_VERSION: Record<GameGen, readonly number[]> = { legacy: [165], gen9: [159, 154] };

/**
 * Streamed file names: GTA asset names are lower-case. Texture dictionaries may carry a `+hi` suffix (FiveM's own list
 * of game files has e.g. `zeno+hi.ytd`); high-detail weapon models are separate drawables named `<model>_hi.ydr`.
 * FiveM replaces the game asset whose name equals the file's base name, so the name must be exact.
 */
export const DICTIONARY_FILE = /^[a-z0-9_]+(\+[a-z0-9_]+)?\.ytd$/;
export const DRAWABLE_FILE = /^[a-z0-9_]+\.ydr$/;
export const PACK_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/**
 * FiveM's packfile reader keeps an entry's size in a 24-bit field (`vfs-core` `RagePackfile7::Entry::size`, returned
 * as is by `GetLength`) and has no counterpart of CodeWalker's escape for resources of 0xFFFFFF bytes or more, so a
 * file that large cannot be read back whole from a mod pack.
 */
export const MAX_STREAM_FILE_BYTES = 0xffffff - 1;

export interface SkinDictionary {
  /** e.g. `w_pi_pistol.ytd` or `w_pi_pistol.ydr`. */
  fileName: string;
  bytes: Uint8Array;
}

export interface SkinPackInput {
  /** Becomes `<id>.rpf` and the resource folder name; also seeds the pack GUID. */
  id: string;
  metadata: PackMetadata;
  dictionaries: readonly SkinDictionary[];
  gen?: GameGen;
}

export class SkinPackError extends Error {
  constructor(public readonly problems: string[]) {
    super(`The skin pack cannot be built:\n- ${problems.join('\n- ')}`);
    this.name = 'SkinPackError';
  }
}

/** Checks one file to be streamed: a texture dictionary (.ytd) or a drawable (.ydr). */
export function checkStreamFile(d: SkinDictionary, gen: GameGen): string[] {
  return d.fileName.endsWith('.ydr') ? checkDrawable(d, gen) : checkDictionary(d, gen);
}

export function checkDrawable(d: SkinDictionary, gen: GameGen): string[] {
  const problems: string[] = [];
  if (!DRAWABLE_FILE.test(d.fileName)) {
    problems.push(`"${d.fileName}": model names must be a lower-case GTA asset name ending in .ydr (e.g. w_pi_pistol.ydr or w_pi_pistol_hi.ydr).`);
  }
  if (d.bytes.length < 16 || readU32(d.bytes, 0) !== RSC7_MAGIC) {
    problems.push(`"${d.fileName}" is not a compiled resource (no RSC7 header); it is not a .ydr.`);
    return problems;
  }
  const version = resourceFlagsVersion(d.bytes);
  if (!YDR_RESOURCE_VERSION[gen].includes(version)) {
    const other = (Object.keys(YDR_RESOURCE_VERSION) as GameGen[]).find((g) => YDR_RESOURCE_VERSION[g].includes(version));
    problems.push(
      other
        ? `"${d.fileName}" is a ${other} drawable (RSC7 v${version}) but the pack targets ${gen} (v${YDR_RESOURCE_VERSION[gen][0]}).`
        : `"${d.fileName}" has RSC7 version ${version}; a drawable (.ydr) is v165 (legacy) or v159 (gen9).`,
    );
  }
  if (d.bytes.length > MAX_STREAM_FILE_BYTES) problems.push(tooLarge(d));
  return problems;
}

/** The version CodeWalker and FiveM take from the page flags (high nibbles), not the header's version field. */
function resourceFlagsVersion(bytes: Uint8Array): number {
  return ((readU32(bytes, 8) >>> 28) << 4) | (readU32(bytes, 12) >>> 28);
}

function tooLarge(d: SkinDictionary): string {
  return `"${d.fileName}" is ${(d.bytes.length / (1024 * 1024)).toFixed(1)} MiB; a file in a FiveM mod pack must be under 16 MiB (FiveM reads mod archive entries with a 24-bit size). Reduce it (fewer LODs, smaller embedded textures) or ship it as a server resource.`;
}

export function checkDictionary(d: SkinDictionary, gen: GameGen): string[] {
  const problems: string[] = [];
  if (!DICTIONARY_FILE.test(d.fileName)) {
    problems.push(
      `"${d.fileName}": dictionary names must be a lower-case GTA asset name ending in .ytd (e.g. w_pi_pistol.ytd or w_pi_pistol+hi.ytd).`,
    );
  }
  if (d.bytes.length < 16 || readU32(d.bytes, 0) !== RSC7_MAGIC) {
    problems.push(`"${d.fileName}" is not a compiled resource (no RSC7 header); it is not a .ytd.`);
    return problems;
  }
  const version = readU32(d.bytes, 4);
  if (version !== YTD_RESOURCE_VERSION[gen]) {
    const other = (Object.keys(YTD_RESOURCE_VERSION) as GameGen[]).find((g) => YTD_RESOURCE_VERSION[g] === version);
    problems.push(
      other
        ? `"${d.fileName}" is a ${other} texture dictionary (RSC7 v${version}) but the pack targets ${gen} (v${YTD_RESOURCE_VERSION[gen]}).`
        : `"${d.fileName}" has RSC7 version ${version}; a texture dictionary is v13 (legacy) or v5 (gen9).`,
    );
  }
  if (d.bytes.length > MAX_STREAM_FILE_BYTES) problems.push(tooLarge(d));
  return problems;
}

export function validatePackInput(input: SkinPackInput): string[] {
  const gen = input.gen ?? 'legacy';
  const problems: string[] = [];
  if (!PACK_ID.test(input.id)) {
    problems.push(`Pack id "${input.id}" must be 1-48 lower-case letters, digits, "_" or "-", starting with a letter or digit.`);
  }
  problems.push(...validateMetadata(input.metadata));
  if (input.dictionaries.length === 0) problems.push('Add at least one texture dictionary (.ytd) or model (.ydr).');
  const seen = new Set<string>();
  for (const d of input.dictionaries) {
    if (seen.has(d.fileName)) problems.push(`"${d.fileName}" is in the pack twice.`);
    seen.add(d.fileName);
    problems.push(...checkStreamFile(d, gen));
  }
  return problems;
}

function packNotes(input: SkinPackInput): SkinNote[] {
  const notes: SkinNote[] = [];
  const names = new Set(input.dictionaries.map((d) => d.fileName));
  for (const d of input.dictionaries) {
    if (!d.fileName.endsWith('.ytd') || d.fileName.includes('+')) continue;
    const model = d.fileName.slice(0, -4);
    if (names.has(`${model}.ydr`)) continue;
    // Weapons have a separate high-detail drawable, <model>_hi.ydr (FiveM's list of game files, CodeWalker's Weapon.Init).
    notes.push({
      level: 'info',
      confidence: 'unverified',
      subject: d.fileName,
      message: `if this weapon has a high-detail model (${model}_hi.ydr, drawn up close), whether it takes its textures from this dictionary is not known here; check the skin in first person`,
    });
  }
  if ((input.gen ?? 'legacy') === 'gen9') {
    notes.push({
      level: 'warning',
      confidence: 'unverified',
      subject: 'pack',
      message: 'gen9 (Enhanced) dictionaries: whether a FiveM client loads them from the mods folder has not been tested',
    });
  }
  return notes;
}

export interface BuiltModPack {
  /** `<id>.rpf` — goes in `%localappdata%\FiveM\FiveM.app\mods\`. */
  fileName: string;
  bytes: Uint8Array;
  guid: string;
  assemblyXml: string;
  /** The FiveM loader simulation run on the finished bytes (pure level 0). */
  simulation: LoaderSimulation;
  notes: SkinNote[];
}

export function buildModPack(input: SkinPackInput): BuiltModPack {
  const problems = validatePackInput(input);
  if (problems.length > 0) throw new SkinPackError(problems);
  const guid = packGuid(input.id);
  const dictionaries = [...input.dictionaries].sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
  const assemblyXml = buildAssemblyXml({
    guid,
    metadata: input.metadata,
    adds: dictionaries.map((d) => ({ source: d.fileName, target: d.fileName })),
    archiveRoots: WEAPON_ARCHIVE_ROOTS,
  });
  let bytes: Uint8Array;
  try {
    bytes = writeRpf7([
      { path: 'assembly.xml', data: new TextEncoder().encode(assemblyXml) },
      ...dictionaries.map((d) => ({ path: `content/${d.fileName}`, data: d.bytes })),
    ]).bytes;
  } catch (e) {
    if (e instanceof RpfError) throw new SkinPackError([e.message]);
    throw e;
  }

  // Gate: the finished bytes must load in the FiveM simulation exactly as intended.
  const simulation = simulateFiveMModLoader(bytes, { pureLevel: 0, fileName: `${input.id}.rpf` });
  const gate: string[] = [...simulation.errors, ...simulation.fatal];
  if (!simulation.packageLoaded) gate.push('the FiveM loader simulation did not load the package');
  const registered = new Map(simulation.streamingOverrides.map((o) => [o.fileName, o]));
  for (const d of dictionaries) {
    const o = registered.get(d.fileName);
    if (!o) gate.push(`"${d.fileName}" would not be registered as a streaming replacement`);
    else if (!o.present) gate.push(`"${d.fileName}" is registered but missing from content/`);
  }
  if (gate.length > 0) throw new SkinPackError(gate.map((g) => `internal check failed: ${g}`));

  return { fileName: `${input.id}.rpf`, bytes, guid, assemblyXml, simulation, notes: packNotes(input) };
}

export interface ModPackVerification {
  ok: boolean;
  simulation: LoaderSimulation;
  dictionaries: Array<{ file: string; asset: string; problems: string[] }>;
  problems: string[];
}

/** Checks an existing mod pack (ours or anyone's) the way FiveM would load it, plus resource headers. */
export function verifyModPack(bytes: Uint8Array, opts: { pureLevel?: PureLevel; fileName?: string; gen?: GameGen } = {}): ModPackVerification {
  const simulation = simulateFiveMModLoader(bytes, { pureLevel: opts.pureLevel ?? 0, ...(opts.fileName ? { fileName: opts.fileName } : {}) });
  const problems = [...simulation.errors, ...simulation.fatal];
  const dictionaries: ModPackVerification['dictionaries'] = [];
  if (simulation.mounted) {
    const archive = readRpf7(bytes);
    for (const o of simulation.streamingOverrides) {
      const p: string[] = [];
      const entry = archive.byPath.get(o.file);
      if (!o.present || !entry) p.push('missing from the archive');
      else if (entry.kind !== 'resource') p.push('stored as a plain file, not as a resource entry (the game streams resources)');
      else {
        const data = readRpfFileByPath(archive, o.file)!;
        if (o.fileName.endsWith('.ytd') || o.fileName.endsWith('.ydr')) p.push(...checkStreamFile({ fileName: o.fileName, bytes: data }, opts.gen ?? 'legacy'));
      }
      dictionaries.push({ file: o.file, asset: o.asset, problems: p });
      problems.push(...p.map((x) => `${o.file}: ${x}`));
    }
    if (simulation.packageLoaded && simulation.streamingOverrides.length === 0) problems.push('the pack replaces no streaming assets');
  }
  return { ok: problems.length === 0 && simulation.packageLoaded, simulation, dictionaries, problems };
}

/* ---------------------------------------------------------------- texts */

export function buildModPackReadme(input: SkinPackInput, notes: readonly SkinNote[]): string {
  const m = input.metadata;
  const list = [...input.dictionaries].map((d) => `  - ${d.fileName}`).sort().join('\n');
  const noteLines = notes.length ? notes.map((n) => `  - ${n.subject}: ${n.message}`).join('\n') : '  (none)';
  return [
    `${cleanText(m.name)} ${m.versionMajor}.${m.versionMinor} by ${cleanText(m.author)}`,
    '',
    cleanText(m.description),
    '',
    'INSTALL (client-side: only you see it)',
    `  1. Close FiveM.`,
    `  2. Copy ${input.id}.rpf into your FiveM "mods" folder:`,
    '       %localappdata%\\FiveM\\FiveM.app\\mods\\',
    '     (FiveM.app is FiveM\'s "Application Data" folder. Create "mods" inside it if it does not exist.)',
    '  3. Start FiveM and join a server.',
    '',
    'WHERE IT WORKS',
    '  Only on servers with sv_pureLevel 0 (the default when a server does not set it).',
    '  On pure level 1 FiveM only loads Cfx.re-signed archives, and on level 2 it loads no mods at all.',
    '  That is the server owner\'s choice and nothing in this pack can (or tries to) get around it.',
    '',
    'UNINSTALL',
    `  Delete ${input.id}.rpf from the mods folder.`,
    '',
    'REPLACES',
    list,
    '',
    'NOTES',
    noteLines,
    '',
    'Built with VFXForge. Verified offline: the archive structure, the assembly.xml rules FiveM enforces, and (when the',
    'CodeWalker bridge was available) that CodeWalker reads the archive and every file in it.',
    'Not verifiable offline: how it looks in game. Check it in game before sharing.',
    '',
  ].join('\r\n');
}

export interface StreamResource {
  /** `<id>/fxmanifest.lua`, `<id>/stream/*.ytd`, `<id>/README.md`. */
  files: Map<string, Uint8Array>;
  zip: Uint8Array;
}

/**
 * The same dictionaries as a server resource. Anything in a resource's `stream/` folder is streamed to every client,
 * so this is NOT client-side: everyone on the server sees the skin. Offered for server owners.
 */
export function buildStreamResource(input: SkinPackInput): StreamResource {
  const problems = validatePackInput(input);
  if (problems.length > 0) throw new SkinPackError(problems);
  const m = input.metadata;
  const q = (s: string) => `'${luaEscape(cleanText(s))}'`;
  const manifest = [
    "fx_version 'cerulean'",
    "game 'gta5'",
    '',
    `name ${q(input.id)}`,
    `author ${q(m.author)}`,
    `description ${q(m.description)}`,
    `version '${m.versionMajor}.${m.versionMinor}'`,
    '',
    '-- Every file in stream/ is streamed automatically and replaces the game asset with the same name.',
    '',
  ].join('\n');
  const readme = [
    `# ${cleanText(m.name)} (server resource)`,
    '',
    `Copy the \`${input.id}\` folder into your server's \`resources\` folder and add \`ensure ${input.id}\` to \`server.cfg\`.`,
    '',
    '**Everyone on the server sees these textures.** For a skin only you see, use the `.rpf` mod pack instead.',
    '',
    'Replaces:',
    '',
    ...[...input.dictionaries].map((d) => `- \`${d.fileName}\``).sort(),
    '',
  ].join('\n');
  const enc = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  files.set(`${input.id}/fxmanifest.lua`, enc.encode(manifest));
  files.set(`${input.id}/README.md`, enc.encode(readme));
  for (const d of input.dictionaries) files.set(`${input.id}/stream/${d.fileName}`, d.bytes);
  const fixed = new Date(Date.UTC(2020, 0, 1));
  const entries: Record<string, [Uint8Array, { mtime: Date; level: 0 | 6 }]> = {};
  for (const path of [...files.keys()].sort()) entries[path] = [files.get(path)!, { mtime: fixed, level: /\.y(td|dr)$/.test(path) ? 0 : 6 }];
  return { files, zip: zipSync(entries) };
}
