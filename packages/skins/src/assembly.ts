/**
 * `assembly.xml` — the manifest FiveM reads from every `.rpf` in its client `mods` folder.
 *
 * Verified against FiveM's source (citizenfx/fivem, `code/components/citizen-mod-loader-five/src/ModPackage.cpp`,
 * `ParsePackage` / `ParseMetadata` / `ParseContent`). FiveM's parser dereferences elements and attributes without
 * null checks, so the rules below are not style: a missing element or an empty text node there is a crash or
 * undefined behaviour in the client, not an error message. Concretely:
 *
 *   <package id="{GUID}" target="Five">       root must be <package>, target must be exactly "Five", id is required
 *     <metadata>                               required
 *       <name>…</name>                         required, non-empty
 *       <version><major>1</major><minor>0</minor></version>   both required
 *       <author><displayName>…</displayName></author>           required, non-empty
 *       <description>…</description>           required, non-empty
 *     </metadata>
 *     <content>                                required
 *       <archive path="…">                     `path` required; nesting builds the list of "archive roots"
 *         <archive path="…">
 *           <add source="w_pi_pistol.ytd">w_pi_pistol.ytd</add>   `source` and text required
 *
 * `id` is parsed by `ParseGuid` after skipping its first character: anything other than
 * `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}` silently becomes the all-zero GUID, and two packs with the same GUID mount
 * onto the same `modVfs_<GUID>:/` device.
 *
 * Streaming replacements (what a weapon skin is): `MountModStream` registers `content/<source>` as a streaming file —
 * replacing the game asset with the same base name — when an <add> sits inside at least TWO <archive> elements and
 * its target has no '/'. The archive paths themselves are not used for that decision; they are written here as the
 * conventional location of weapon assets and are informational.
 */
import { xmlEscape } from '@vfxforge/core';
import { joaat } from '@vfxforge/ypt';

export interface PackMetadata {
  name: string;
  author: string;
  description: string;
  versionMajor: number;
  versionMinor: number;
}

export interface AssemblyAdd {
  /** File name under `content/` inside the pack, e.g. `w_pi_pistol.ytd`. */
  source: string;
  /** Asset being replaced. For a streaming replacement it must equal the source's base name. */
  target: string;
}

/** Nested archive roots for weapon assets. Informational for FiveM (only the count matters, see the file header). */
export const WEAPON_ARCHIVE_ROOTS: readonly string[] = ['x64v.rpf', 'models\\cdimages\\weapons.rpf'];

export const GUID_PATTERN = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/;

const MAX_NAME = 64;
const MAX_AUTHOR = 64;
const MAX_DESCRIPTION = 1000;

/**
 * A stable GUID for a pack id: rebuilding the same pack keeps its identity, different ids do not collide in practice.
 * Formatted as a name-based (version 5 layout) GUID in upper case, which is what `ParseGuid` accepts.
 */
export function packGuid(packId: string): string {
  const words = [0, 1, 2, 3].map((i) => joaat(`vfxforge-skin-pack:${i}:${packId}`) >>> 0);
  const hex = words.map((w) => w.toString(16).padStart(8, '0')).join('').toUpperCase().split('');
  hex[12] = '5'; // version nibble
  hex[16] = ['8', '9', 'A', 'B'][parseInt(hex[16]!, 16) & 3]!; // RFC 4122 variant
  const s = hex.join('');
  return `{${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}}`;
}

export function validateMetadata(meta: PackMetadata): string[] {
  const errors: string[] = [];
  const text = (label: string, value: unknown, max: number) => {
    if (typeof value !== 'string' || cleanText(value).length === 0) {
      errors.push(`${label} must not be empty (FiveM reads it without checking and would crash on an empty value).`);
    } else if (cleanText(value).length > max) {
      errors.push(`${label} is longer than ${max} characters.`);
    }
  };
  text('Pack name', meta.name, MAX_NAME);
  text('Author', meta.author, MAX_AUTHOR);
  text('Description', meta.description, MAX_DESCRIPTION);
  for (const [label, v] of [['Major version', meta.versionMajor], ['Minor version', meta.versionMinor]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > 9999) errors.push(`${label} must be a whole number from 0 to 9999.`);
  }
  return errors;
}

/** Collapses whitespace and removes control characters (they would be dropped by the XML escaper anyway). */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface AssemblyOptions {
  guid: string;
  metadata: PackMetadata;
  adds: readonly AssemblyAdd[];
  archiveRoots?: readonly string[];
}

export function buildAssemblyXml(opts: AssemblyOptions): string {
  const errors = validateMetadata(opts.metadata);
  if (!GUID_PATTERN.test(opts.guid)) errors.push(`GUID "${opts.guid}" is not in {XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX} form.`);
  const roots = opts.archiveRoots ?? WEAPON_ARCHIVE_ROOTS;
  if (roots.length < 2) errors.push('At least two archive roots are needed for FiveM to treat the files as streaming replacements.');
  for (const r of roots) if (cleanText(r).length === 0) errors.push('Archive root paths must not be empty.');
  if (opts.adds.length === 0) errors.push('The pack contains no files; FiveM ignores packs without content.');
  for (const a of opts.adds) {
    if (cleanText(a.source).length === 0 || cleanText(a.target).length === 0) errors.push('Every file needs a source and a target name.');
    if (a.target.includes('/') || a.target.includes('\\')) errors.push(`Target "${a.target}" contains a path separator; it would not be a streaming replacement.`);
  }
  if (errors.length > 0) throw new Error(`Cannot write assembly.xml:\n- ${errors.join('\n- ')}`);

  const m = opts.metadata;
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<package version="2.2" id="${opts.guid}" target="Five">`,
    '  <metadata>',
    `    <name>${xmlEscape(cleanText(m.name))}</name>`,
    '    <version>',
    `      <major>${m.versionMajor}</major>`,
    `      <minor>${m.versionMinor}</minor>`,
    '    </version>',
    '    <author>',
    `      <displayName>${xmlEscape(cleanText(m.author))}</displayName>`,
    '    </author>',
    `    <description>${xmlEscape(cleanText(m.description))}</description>`,
    '  </metadata>',
    '  <content>',
  ];
  let indent = '    ';
  for (const root of roots) {
    lines.push(`${indent}<archive path="${xmlEscape(root)}">`);
    indent += '  ';
  }
  for (const a of opts.adds) lines.push(`${indent}<add source="${xmlEscape(a.source)}">${xmlEscape(a.target)}</add>`);
  for (let i = roots.length - 1; i >= 0; i--) {
    indent = indent.slice(2);
    lines.push(`${indent}</archive>`);
  }
  lines.push('  </content>', '</package>', '');
  return lines.join('\n');
}
