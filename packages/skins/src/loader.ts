/**
 * A faithful, offline re-enactment of what the FiveM client does with one `.rpf` from its `mods` folder.
 *
 * Each decision below cites the code it mirrors in citizenfx/fivem (read at commit 385332334a38, 2026-12-10):
 *   VFS  `vfs-core/src/VFSRagePackfile7.cpp`            RagePackfile7::OpenArchive / FindEntry
 *   PKG  `citizen-mod-loader-five/src/ModPackage.cpp`    hook on OnInitialMount, ParsePackage, ParseMetadata, ParseContent
 *   DEV  `citizen-mod-loader-five/src/ModVFSDevice.cpp`  ModVFSDevice constructor, ModsNeedEncryption, MountModStream
 *   STR  `gta-streaming-five/src/LoadStreamingFile.cpp`  CfxCollection_AddStreamingFileByTag (asset name = base name)
 *
 * It cannot prove the game will render the result — only that FiveM's loader will accept the pack and register the
 * files it is meant to replace. Anything the simulation reaches that FiveM would crash on is reported as `fatal`.
 */
import { RPF_ENCRYPTION_CFXP, RPF_ENCRYPTION_OPEN, readRpf7, readRpfFileByPath, type RpfArchive } from '@vfxforge/rpf';
import { XmlError, parseXml, type XNode } from '@vfxforge/ypt';
import { GUID_PATTERN } from './assembly';

export type PureLevel = 0 | 1 | 2;

export interface StreamingOverride {
  /** Path of the file inside the pack (`content/<source>`). */
  file: string;
  /** Game asset it replaces: the base name without extension (e.g. `w_pi_pistol`), as FiveM's streaming code derives it. */
  asset: string;
  /** File name with extension (e.g. `w_pi_pistol.ytd`). */
  fileName: string;
  target: string;
  archiveRoots: string[];
  /** Whether `content/<source>` exists in the archive. FiveM registers it either way; a missing file fails at load. */
  present: boolean;
}

export interface FileOverride {
  /** Game path FiveM maps (`platform/…` or `common/…`). */
  gamePath: string;
  source: string;
}

export interface LoaderSimulation {
  /** FiveM would open the archive and mount it. */
  mounted: boolean;
  /** FiveM would create a mod package (and count it in "N mod packs loaded"). */
  packageLoaded: boolean;
  guid: string | null;
  metadata: { name: string; version: string; author: string; description: string } | null;
  streamingOverrides: StreamingOverride[];
  fileOverrides: FileOverride[];
  /** <add> elements FiveM skips, with the reason. */
  ignored: Array<{ source: string; target: string; reason: string }>;
  /** Conditions that stop the pack loading. */
  errors: string[];
  /** Conditions under which FiveM's parser dereferences a null pointer (client crash / undefined behaviour). */
  fatal: string[];
  warnings: string[];
}

export interface SimulateOptions {
  /** The server's `sv_pureLevel` (0 when unset). */
  pureLevel?: PureLevel;
  /** File name of the pack in the mods folder (only used for messages and the `addons:/` mount name). */
  fileName?: string;
}

/** Files FiveM deliberately refuses to override from a mod package (DEV, ModVFSDevice constructor). */
const BLOCKED_TARGETS = new Set(['common/data/gameconfig.xml', 'common/data/ai/scenarios.meta', 'common/data/ai/conditionalanims.meta']);

export function simulateFiveMModLoader(rpf: Uint8Array | RpfArchive, opts: SimulateOptions = {}): LoaderSimulation {
  const pureLevel = opts.pureLevel ?? 0;
  const sim: LoaderSimulation = {
    mounted: false,
    packageLoaded: false,
    guid: null,
    metadata: null,
    streamingOverrides: [],
    fileOverrides: [],
    ignored: [],
    errors: [],
    fatal: [],
    warnings: [],
  };

  // PKG: `if (GetPureLevel() >= 2) return;` — the mods folder is not scanned at all.
  if (pureLevel >= 2) {
    sim.errors.push('sv_pureLevel 2: FiveM does not load anything from the mods folder.');
    return sim;
  }
  if (opts.fileName !== undefined && !opts.fileName.endsWith('.rpf')) {
    sim.errors.push(`"${opts.fileName}" does not end in ".rpf"; FiveM only picks up *.rpf files from the mods folder (case-sensitive check).`);
    return sim;
  }

  let archive: RpfArchive;
  try {
    archive = rpf instanceof Uint8Array ? readRpf7(rpf) : rpf;
  } catch (e) {
    sim.errors.push(`FiveM cannot open the archive: ${(e as Error).message}`);
    return sim;
  }

  // VFS: only OPEN or CFXP; DEV: ModsNeedEncryption() is true from pure level 1, which then requires CFXP (signed).
  if (archive.encryption !== RPF_ENCRYPTION_OPEN && archive.encryption !== RPF_ENCRYPTION_CFXP) {
    sim.errors.push(`Encryption ${archive.encryptionName}: FiveM's reader accepts only OPEN or CFXP archives.`);
    return sim;
  }
  if (pureLevel >= 1 && archive.encryption !== RPF_ENCRYPTION_CFXP) {
    sim.errors.push(
      'sv_pureLevel 1: FiveM then opens mod archives only if they are signed by Cfx.re (CFXP); this unsigned (OPEN) pack is refused ' +
        'on such servers. A signature cannot be produced or bypassed by a tool.',
    );
    return sim;
  }
  for (const p of archive.problems) sim.warnings.push(`Archive structure: ${p}`);
  sim.mounted = true;

  // PKG ParsePackage: vfs::OpenRead(root + "/assembly.xml"); missing => silently not a package.
  let assemblyBytes: Uint8Array | undefined;
  try {
    assemblyBytes = readRpfFileByPath(archive, 'assembly.xml');
  } catch (e) {
    sim.errors.push(`assembly.xml cannot be read: ${(e as Error).message}`);
    return sim;
  }
  if (assemblyBytes === undefined) {
    sim.errors.push('No assembly.xml at the root of the archive: FiveM mounts it but treats it as an empty package (nothing is replaced).');
    return sim;
  }

  let doc: XNode;
  try {
    doc = parseXml(new TextDecoder('utf-8', { fatal: true }).decode(assemblyBytes));
  } catch (e) {
    const msg = e instanceof XmlError ? e.message : (e as Error).message;
    sim.errors.push(`assembly.xml does not parse: ${msg} (FiveM ignores the package).`);
    return sim;
  }

  if (doc.name !== 'package') {
    sim.errors.push(`The assembly.xml root is <${doc.name}>, not <package>; FiveM ignores it.`);
    return sim;
  }
  if (doc.attrs.target !== 'Five') {
    sim.errors.push(`<package target="${doc.attrs.target ?? ''}">: FiveM requires target="Five" exactly ("Failed to parse mod package - target != Five").`);
    return sim;
  }
  const id = doc.attrs.id;
  if (id === undefined) {
    sim.fatal.push('<package> has no id attribute: FiveM computes Attribute("id") + 1 on a null pointer.');
    return sim;
  }
  if (!GUID_PATTERN.test(id.toUpperCase())) {
    sim.warnings.push(`id "${id}" is not a {GUID}: FiveM parses it as the all-zero GUID, which collides with any other such pack.`);
    sim.guid = '{00000000-0000-0000-0000-000000000000}';
  } else {
    sim.guid = id.toUpperCase();
  }

  // PKG ParseMetadata: every element and text is dereferenced unchecked.
  const metadata = childEl(doc, 'metadata');
  if (!metadata) {
    sim.fatal.push('<metadata> is missing: FiveM dereferences it without a null check.');
    return sim;
  }
  const required = (parent: XNode | undefined, path: string[]): string | null => {
    let node = parent;
    for (const name of path) {
      node = node ? childEl(node, name) : undefined;
      if (!node) {
        sim.fatal.push(`<metadata>/${path.join('/')} is missing: FiveM dereferences it without a null check.`);
        return null;
      }
    }
    return node!.text;
  };
  const name = required(metadata, ['name']);
  const major = required(metadata, ['version', 'major']);
  const minor = required(metadata, ['version', 'minor']);
  const author = required(metadata, ['author', 'displayName']);
  const description = required(metadata, ['description']);
  for (const [label, v] of [['name', name], ['author/displayName', author], ['description', description]] as const) {
    if (v === '') sim.fatal.push(`<metadata>/${label} is empty: FiveM assigns its (null) text to a std::string.`);
  }
  if (sim.fatal.length > 0) return sim;
  sim.metadata = { name: name!, version: `${toInt(major!)}.${toInt(minor!)}`, author: author!, description: description! };

  const content = childEl(doc, 'content');
  if (!content) {
    sim.fatal.push('<content> is missing: FiveM passes the null element to ParseContent.');
    return sim;
  }

  interface Add {
    roots: string[];
    source: string;
    target: string;
  }
  const adds: Add[] = [];
  const walk = (el: XNode, roots: string[]) => {
    for (const c of el.children) {
      if (c.name === 'archive') {
        if (c.attrs.path === undefined) {
          sim.fatal.push('<archive> without a path attribute: FiveM builds a std::string from a null pointer.');
          continue;
        }
        walk(c, [...roots, c.attrs.path]);
      } else if (c.name === 'add') {
        if (c.attrs.source === undefined || c.text === '') {
          sim.fatal.push('<add> needs a source attribute and a target text: FiveM reads both without null checks.');
          continue;
        }
        adds.push({ roots, source: c.attrs.source, target: c.text });
      }
      // other elements (e.g. <delete>, <replace>) are ignored by FiveM's parser
    }
  };
  walk(content, []);
  if (sim.fatal.length > 0) return sim;

  // PKG: `if (modPackage->GetContent().entries.size() > 0)` — otherwise the package is dropped.
  if (adds.length === 0) {
    sim.errors.push('<content> has no <add> entries; FiveM does not register the package.');
    return sim;
  }
  sim.packageLoaded = true;

  for (const add of adds) {
    const source = add.source.replace(/\\/g, '/');
    let target = add.target.replace(/\\/g, '/');
    if (target.startsWith('/')) target = target.slice(1);

    if (add.roots.length === 0) {
      sim.ignored.push({ source, target, reason: 'not inside an <archive>: FiveM treats it as a DLC pack (setup2.xml/content.xml), not a file replacement' });
      continue;
    }

    // The two passes below are independent in FiveM: the ModVFSDevice constructor (file overrides) and
    // MountModStream (streaming files) both look at every <add>.
    let used = false;

    // DEV ModVFSDevice constructor: plain file overrides for update.rpf / x64?.rpf / common.rpf.
    const last = add.roots[add.roots.length - 1]!;
    if (BLOCKED_TARGETS.has(target)) {
      sim.ignored.push({ source, target, reason: 'FiveM never lets mod packages override this file' });
      continue;
    } else if (target.endsWith('.rpf')) {
      sim.ignored.push({ source, target, reason: 'nested .rpf targets are mounted as separate streaming archives (not simulated here)' });
      continue;
    } else if (last === 'update\\update.rpf') {
      if (!target.startsWith('dlc_patch/')) {
        sim.fileOverrides.push({ gamePath: target.startsWith('x64/') ? `platform/${target.slice(4)}` : target, source });
        used = true;
      }
    } else if (last.length === 8 && last.startsWith('x64') && last.indexOf('.rpf') === 3) {
      sim.fileOverrides.push({ gamePath: `platform/${target}`, source });
      used = true;
    } else if (last === 'common.rpf') {
      sim.fileOverrides.push({ gamePath: `common/${target}`, source });
      used = true;
    }

    // DEV MountModStream, first loop: roots >= 2 (or a core "textures/" target) and no '/' in the target.
    const isCoreTexture = target.startsWith('textures/');
    if ((add.roots.length >= 2 || isCoreTexture) && (!target.includes('/') || isCoreTexture)) {
      const file = `content/${source}`;
      const fileName = source.slice(source.lastIndexOf('/') + 1);
      const dot = fileName.lastIndexOf('.');
      sim.streamingOverrides.push({
        file,
        fileName,
        asset: dot > 0 ? fileName.slice(0, dot) : fileName,
        target,
        archiveRoots: add.roots,
        present: archive.byPath.has(file),
      });
      if (fileName !== target && !isCoreTexture) {
        sim.warnings.push(
          `"${source}" is registered under its own name "${fileName}", not the target "${target}": FiveM's streaming code uses the file's base name.`,
        );
      }
      used = true;
    }

    if (!used) {
      sim.ignored.push({
        source,
        target,
        reason:
          add.roots.length < 2
            ? 'only one <archive> level: FiveM registers streaming replacements only for files nested in two or more'
            : `the target is a path inside "${last}", which FiveM neither streams nor maps as a file override`,
      });
    }
  }

  return sim;
}

function childEl(node: XNode, name: string): XNode | undefined {
  return node.children.find((c) => c.name === name);
}

/** tinyxml2 IntText(): the integer value, or 0 when the text is not a number. */
function toInt(s: string): number {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : 0;
}
