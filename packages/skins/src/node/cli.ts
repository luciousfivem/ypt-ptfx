#!/usr/bin/env node
/**
 * VFXForge weapon-skin toolkit.
 *
 *   skins init    [skin.json]                         write a project template
 *   skins inspect <donor.ytd> <out-folder>            list a dictionary's textures; export DDS + PNG templates
 *   skins build   <skin.json> [--out <folder>]        build <id>.rpf (client-side mod pack) [+ server resource]
 *   skins verify  <pack.rpf> [--pure-level 0|1|2] [--gen legacy|gen9]
 *
 * Weapon packs (replace a weapon's model and its attachments' models with your own .ydr files):
 *   skins game        <gta-folder> [--out weapons.json]  read the weapons, attachments, model files and bones from the game
 *   skins weapons     <weapons.json> [WEAPON_NAME]       list the weapons, or one weapon's attachments and target files
 *   skins init-weapon [weapon.json]                      write a weapon pack project template
 *   skins weapon      <weapon.json> [--out <folder>]     build <id>.rpf
 *
 * Common options: --bridge <vfxforge-ypt-bridge.dll>  --dotnet <dotnet executable>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { resolveBridge, type BridgeConfig } from './bridge';
import { buildSkinProject, inspectDictionary, projectTemplate, verifyPackFile } from './pipeline';
import { scanGameWeapons } from './weapon';
import { buildWeaponProject, loadCatalog, weaponProjectTemplate } from './weapon-project';
import { replaceableWeapons, weaponAttachments, weaponLabel } from '../weapon';

const USAGE = `VFXForge weapon skins

  skins init    [skin.json]                       Write a project template to edit
  skins inspect <donor.ytd> <out-folder>          List the textures in a .ytd and export them (DDS + PNG) to paint over
  skins build   <skin.json> [--out <folder>]      Build the client-side mod pack (<id>.rpf) — default folder: dist/<id> next to skin.json
  skins verify  <pack.rpf> [--pure-level 0|1|2] [--gen legacy|gen9]
                                                  Check a pack the way FiveM loads it (+ CodeWalker when available)

Weapon packs (your own .ydr models in place of a weapon's and its attachments'):
  skins game        <gta-folder> [--out weapons.json] [--gen auto|legacy|gen9]
                                                  Read every weapon, attachment, model file and attach bone from your game
  skins weapons     <weapons.json> [WEAPON_NAME]  List the weapons, or one weapon's attachments and the files they replace
  skins init-weapon [weapon.json]                 Write a weapon pack project template to edit
  skins weapon      <weapon.json> [--out <folder>]
                                                  Check and build the pack (<id>.rpf) — default folder: dist/<id> next to weapon.json

Options: --bridge <path to vfxforge-ypt-bridge.dll>  --dotnet <dotnet executable>
The bridge (CodeWalker) is needed to read and rebuild .ytd files; see docs/YPT_BRIDGE.md.`;

interface Parsed {
  positional: string[];
  flags: Map<string, string>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') flags.set('help', '1');
    else if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`Missing value for ${a}.`);
      flags.set(a.slice(2), v);
      i++;
    } else positional.push(a);
  }
  return { positional, flags };
}

// `pnpm skins …` runs from the repository root; resolve user paths against where the command was typed.
const userCwd = process.env.INIT_CWD ?? process.cwd();
const userPath = (p: string) => resolve(userCwd, p);

function bridgeFrom(flags: Map<string, string>, required: boolean): { bridge: BridgeConfig | null; reason?: string } {
  const r = resolveBridge({
    ...(flags.has('bridge') ? { dll: userPath(flags.get('bridge')!) } : {}),
    ...(flags.has('dotnet') ? { dotnet: flags.get('dotnet')! } : {}),
  });
  if ('missing' in r) {
    if (required) throw new Error(r.missing);
    return { bridge: null, reason: r.missing };
  }
  return { bridge: r };
}

function allowOnly(flags: Map<string, string>, allowed: string[]): void {
  for (const k of flags.keys()) if (!allowed.includes(k)) throw new Error(`Unknown option --${k}.`);
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  const { positional, flags } = parseArgs(rest);
  if (flags.has('help')) {
    console.log(USAGE);
    return 0;
  }

  switch (command) {
    case 'init': {
      allowOnly(flags, []);
      const file = userPath(positional[0] ?? 'skin.json');
      if (existsSync(file)) throw new Error(`${file} already exists; not overwriting it.`);
      writeFileSync(file, JSON.stringify(projectTemplate(), null, 2) + '\n');
      console.log(`Wrote ${file}. Next: put the original .ytd in donors/, run "skins inspect", paint over the PNG, then "skins build".`);
      return 0;
    }
    case 'inspect': {
      allowOnly(flags, ['bridge', 'dotnet']);
      if (positional.length !== 2) throw new Error('Usage: skins inspect <donor.ytd> <out-folder>');
      const { bridge } = bridgeFrom(flags, true);
      const r = inspectDictionary(bridge!, userPath(positional[0]!), userPath(positional[1]!));
      console.log(`${positional[0]} (${r.gen}) — ${r.textures.length} texture(s), exported to ${r.folder}\n`);
      const rows = r.textures.map((t) => [t.name, `${t.width}x${t.height}`, String(t.mipLevels), t.format, t.usage, t.png ? 'png+dds' : 'dds']);
      printTable(['texture', 'size', 'mips', 'format', 'usage', 'exported'], rows);
      for (const t of r.textures) if (t.note) console.log(`  ${t.name}: ${t.note}`);
      console.log('\nPaint over the PNG (keep its size and layout), then reference it in skin.json under "textures".');
      console.log("If the texture you want is not listed, it is embedded in the weapon's .ydr model, which this toolkit does not edit.");
      return 0;
    }
    case 'build': {
      allowOnly(flags, ['bridge', 'dotnet', 'out']);
      if (positional.length !== 1) throw new Error('Usage: skins build <skin.json> [--out <folder>]');
      const projectFile = userPath(positional[0]!);
      const { bridge, reason } = bridgeFrom(flags, false);
      let outDir = flags.has('out') ? userPath(flags.get('out')!) : '';
      if (!outDir) {
        outDir = resolve(dirname(projectFile), 'dist', peekProjectId(projectFile));
      }
      const report = buildSkinProject(projectFile, { outDir, bridge, ...(reason ? { bridgeMissingReason: reason } : {}), log: (l) => console.log(`  ${l}`) });
      console.log(`\nBuilt ${report.pack.file} (${report.pack.bytes} bytes) in ${outDir}`);
      console.log(`  replaces: ${report.fivemSimulation.streamingOverrides.join(', ')}`);
      console.log(
        report.codewalker.checked
          ? `  CodeWalker ${report.codewalker.core} read the archive and every dictionary in it.`
          : `  CodeWalker check skipped: ${report.codewalker.reason}`,
      );
      if (report.resource) console.log(`  server resource: ${report.resource.file} (everyone on that server sees it)`);
      console.log(`\nInstall: copy ${report.pack.file} to %localappdata%\\FiveM\\FiveM.app\\mods\\ — works on servers with sv_pureLevel 0. See README.txt.`);
      return 0;
    }
    case 'verify': {
      allowOnly(flags, ['bridge', 'dotnet', 'pure-level', 'gen']);
      if (positional.length !== 1) throw new Error('Usage: skins verify <pack.rpf> [--pure-level 0|1|2] [--gen legacy|gen9]');
      const level = Number(flags.get('pure-level') ?? '0');
      if (![0, 1, 2].includes(level)) throw new Error('--pure-level must be 0, 1 or 2.');
      const gen = flags.get('gen') ?? 'legacy';
      if (gen !== 'legacy' && gen !== 'gen9') throw new Error('--gen must be legacy or gen9.');
      const { bridge } = bridgeFrom(flags, false);
      const r = verifyPackFile(userPath(positional[0]!), { pureLevel: level as 0 | 1 | 2, gen, bridge });
      const s = r.simulation;
      if (s.metadata) console.log(`${s.metadata.name} ${s.metadata.version} by ${s.metadata.author}  ${s.guid ?? ''}`);
      console.log(`FiveM (sv_pureLevel ${level}): ${s.packageLoaded ? 'loads the package' : 'does NOT load the package'}`);
      for (const o of s.streamingOverrides) console.log(`  replaces ${o.asset}  (${o.file}${o.present ? '' : ', MISSING'})`);
      for (const f of s.fileOverrides) console.log(`  overrides ${f.gamePath}  (${f.source})`);
      for (const i of s.ignored) console.log(`  ignored ${i.source}: ${i.reason}`);
      for (const w of s.warnings) console.log(`  warning: ${w}`);
      for (const p of [...r.problems, ...r.codewalkerProblems]) console.log(`  problem: ${p}`);
      const cw = r.codewalker;
      if (cw) {
        const loaded = [`${cw.ytds.filter((y) => y.ok).length}/${cw.ytds.length} dictionaries load`];
        if (cw.ydrs) loaded.push(`${cw.ydrs.filter((y) => y.ok).length}/${cw.ydrs.length} models load`);
        console.log(`CodeWalker: read ${cw.entryCount} entries, ${loaded.join(', ')}`);
      } else console.log('CodeWalker: not run (bridge not available)');
      console.log(r.ok ? 'OK' : 'NOT OK');
      return r.ok ? 0 : 2;
    }
    case 'game': {
      allowOnly(flags, ['bridge', 'dotnet', 'out', 'gen']);
      if (positional.length !== 1) throw new Error('Usage: skins game <gta-folder> [--out weapons.json] [--gen auto|legacy|gen9]');
      const gen = flags.get('gen') ?? 'auto';
      if (gen !== 'auto' && gen !== 'legacy' && gen !== 'gen9') throw new Error('--gen must be auto, legacy or gen9.');
      const { bridge } = bridgeFrom(flags, true);
      const out = userPath(flags.get('out') ?? 'weapons.json');
      console.log(`Reading ${positional[0]} (every archive; this takes a few minutes on a full install)…`);
      const { catalog } = scanGameWeapons(bridge!, userPath(positional[0]!), out, { gen });
      const weapons = replaceableWeapons(catalog);
      console.log(`${catalog.gen === 'gen9' ? 'Enhanced' : 'Legacy'} game: ${weapons.length} weapons with a model, ${catalog.components.filter((c) => c.model && c.files?.ydr).length} attachments with a model, ${catalog.scannedArchives} archives read.`);
      for (const w of [...catalog.warnings, ...catalog.archiveErrors]) console.log(`  note: ${w}`);
      console.log(`Wrote ${out}. Next: "skins weapons ${flags.get('out') ?? 'weapons.json'}" to see what can be replaced.`);
      return 0;
    }
    case 'weapons': {
      allowOnly(flags, []);
      if (positional.length < 1 || positional.length > 2) throw new Error('Usage: skins weapons <weapons.json> [WEAPON_NAME]');
      const catalog = loadCatalog(userPath(positional[0]!));
      const name = positional[1]?.toUpperCase();
      if (!name) {
        printTable(
          ['weapon', 'model', 'close-up', 'attachments'],
          replaceableWeapons(catalog)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((w) => [w.name, `${w.model}.ydr`, w.files?.hiYdr ? `${w.model}_hi.ydr` : '-', String(weaponAttachments(catalog, w).replaceable.length)]),
        );
        return 0;
      }
      const w = catalog.weapons.find((x) => x.name === name);
      if (!w || !w.model) throw new Error(`${name} is not a weapon with a model in this list.`);
      const a = weaponAttachments(catalog, w);
      console.log(`${weaponLabel(w.name)} (${w.name}) replaces ${[`${w.model}.ydr`, ...(w.files?.hiYdr ? [`${w.model}_hi.ydr`] : []), ...(w.files?.ytd ? [`${w.model}.ytd (optional)`] : [])].join(', ')}`);
      if (w.bones) console.log(`  bones of the game model: ${w.bones.join(', ')}`);
      if (a.replaceable.length) {
        console.log('');
        printTable(['attachment', 'kind', 'bone', 'replaces'], a.replaceable.map((x) => [x.component.name, x.component.type.replace(/^CWeaponComponent|Info$/g, '') || 'Component', x.bone, `${x.component.model}.ydr`]));
      }
      if (a.withoutModel.length) console.log(`\n  ${a.withoutModel.length} more component(s) have no model of their own and cannot be replaced: ${a.withoutModel.join(', ')}`);
      return 0;
    }
    case 'init-weapon': {
      allowOnly(flags, []);
      const file = userPath(positional[0] ?? 'weapon.json');
      if (existsSync(file)) throw new Error(`${file} already exists; not overwriting it.`);
      writeFileSync(file, JSON.stringify(weaponProjectTemplate(), null, 2) + '\n');
      console.log(`Wrote ${file}. Set "weapon" (see "skins weapons"), point "main.model" at your .ydr, then "skins weapon".`);
      return 0;
    }
    case 'weapon': {
      allowOnly(flags, ['bridge', 'dotnet', 'out']);
      if (positional.length !== 1) throw new Error('Usage: skins weapon <weapon.json> [--out <folder>]');
      const projectFile = userPath(positional[0]!);
      const { bridge } = bridgeFrom(flags, true);
      const outDir = flags.has('out') ? userPath(flags.get('out')!) : resolve(dirname(projectFile), 'dist', peekProjectId(projectFile));
      const report = buildWeaponProject(projectFile, { outDir, bridge: bridge!, log: (l) => console.log(`  ${l}`) });
      console.log(`\nBuilt ${report.pack.file} (${report.pack.bytes} bytes) in ${outDir}`);
      console.log(`  CodeWalker ${report.codewalker.core} read the archive and every file in it.`);
      console.log(`\nInstall: copy ${report.pack.file} to %localappdata%\\FiveM\\FiveM.app\\mods\\ — works on servers with sv_pureLevel 0. See README.txt.`);
      return 0;
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

/** The project's id, for the default output folder only; the real validation happens in buildSkinProject. */
function peekProjectId(file: string): string {
  try {
    const id = (JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown }).id;
    return typeof id === 'string' && id !== '' ? id.replace(/[^a-z0-9_-]/gi, '_') : 'skin';
  } catch {
    return 'skin';
  }
}

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => '  ' + cells.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  console.log(line(headers));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const r of rows) console.log(line(r));
}

// Output piped into `head` and the like: stop quietly instead of crashing on EPIPE.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw e;
});

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exitCode = 1;
}
