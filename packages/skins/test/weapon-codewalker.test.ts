/**
 * Weapon packs against the real CodeWalker.Core (tools/ypt-bridge). Skipped when the bridge is not built.
 *
 * The models and the "game" come from ./synthetic-game.ts (written by CodeWalker itself, scanned through CodeWalker's
 * RpfManager with key loading skipped). This proves the plumbing end to end; it does NOT prove that the real game's
 * files have exactly the layout of the synthetic metas.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWeaponPack, planWeaponPack, verifyModPack, type WeaponCatalog } from '../src';
import { drawableInfo, resolveBridge, runBridge, scanGameWeapons, textureDictionaryInfo, type BridgeConfig } from '../src/node';
import { META } from './helpers';
import { buildSyntheticGame } from './synthetic-game';

const ROOT = resolve(__dirname, '../../..');
const CLI = resolve(__dirname, '../src/node/cli.ts');
const TSX_LOADER = pathToFileURL(resolve(ROOT, 'node_modules/tsx/dist/loader.mjs')).href;
/** The real CLI with the same bridge this suite found. */
function skins(args: string[], cwd: string) {
  const r = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, INIT_CWD: cwd } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const resolved = resolveBridge();
const bridge: BridgeConfig | null = 'missing' in resolved ? null : resolved;

describe.skipIf(!bridge)('weapon packs with the real CodeWalker', () => {
  let dir: string;
  const br = (args: string[]) => runBridge(bridge!, args);

  let catalog: WeaponCatalog;
  let mine: string;
  let mineTextures: string;
  let mag: string;
  let game: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vfxforge-weapon-cw-'));
    ({ game, mine, mineTextures, mag } = buildSyntheticGame(bridge!, dir));
    const scan = scanGameWeapons(bridge!, game, join(dir, 'catalog.json'), { gen: 'legacy', testOnlyNoKeys: true });
    catalog = scan.catalog;
  }, 180_000);

  afterAll(() => {
    if (dir && !process.env.VFXFORGE_KEEP_ARTIFACTS) rmSync(dir, { recursive: true, force: true });
  });

  it('ydr-info reports the skeleton and which textures are embedded or only referenced', () => {
    const info = drawableInfo(bridge!, mine);
    expect(info.resourceVersion).toBe(165);
    expect(info.bones.map((b) => b.name)).toEqual(['gun_root', 'WAPClip', 'gun_muzzle']);
    expect(info.referencedTextures).toEqual(['glock_d', 'glock_n']);
    expect(info.embeddedTextures.map((t) => [t.name, t.width, t.height])).toEqual([['glock_d', 16, 16]]);
    expect(info.lods).toEqual(['high']);
    const t = textureDictionaryInfo(bridge!, mineTextures);
    expect(t.textures.map((x) => [x.name, x.format])).toEqual([['glock_n', 'D3DFMT_DXT5']]);
  });

  it('game-weapons reads the weapons, components, files and original bones from the archives', () => {
    const w = catalog.weapons.find((x) => x.name === 'WEAPON_TESTPISTOL')!;
    expect(w.model).toBe('w_pi_test'); // the title update's definition, not common.rpf's w_pi_old
    expect(w.source).toMatch(/update\/update\.rpf\/common\/data\/ai\/weapons\.meta$/);
    expect(w.files).toEqual({ ydr: true, hiYdr: true, ytd: true, hiYtd: false });
    expect(w.bones).toEqual(['gun_root', 'gun_main_bone', 'WAPClip', 'WAPSupp', 'gun_muzzle']);
    expect(w.attachPoints).toEqual([
      { bone: 'WAPClip', components: ['COMPONENT_TEST_CLIP_01'] },
      { bone: 'WAPSupp', components: ['COMPONENT_AT_TEST_SUPP'] },
    ]);
    expect(catalog.weapons.map((x) => x.name).sort()).toEqual(['WEAPON_TESTPISTOL', 'WEAPON_UNARMED']); // nothing from mods/
    expect(catalog.components.map((c) => [c.name, c.model, c.files?.ydr])).toEqual([
      ['COMPONENT_AT_TEST_SUPP', 'w_at_test_supp', true],
      ['COMPONENT_TEST_CLIP_01', 'w_pi_test_mag1', true],
    ]);
    expect(catalog.warnings.join()).toMatch(/1 weapon or component definitions appear more than once/);
  });

  it('a non-game folder is refused with a clear message', () => {
    const empty = mkdtempSync(join(dir, 'empty-'));
    expect(() => scanGameWeapons(bridge!, empty, join(dir, 'x.json'))).toThrow(/does not contain GTA5\.exe/);
    expect(() => scanGameWeapons(bridge!, empty, join(dir, 'x.json'), { gen: 'legacy', testOnlyNoKeys: true })).toThrow(/No weapons\.meta/);
  });

  it('plans, builds and CodeWalker reads back a pack replacing the weapon and its magazine', () => {
    const picked = (path: string, info: ReturnType<typeof drawableInfo>) => ({ name: path.split('/').pop()!, bytes: readFileSync(path), info });
    const plan = planWeaponPack(catalog, {
      weapon: 'WEAPON_TESTPISTOL',
      main: {
        model: picked(mine, drawableInfo(bridge!, mine)),
        textures: { name: 'my_glock.ytd', bytes: readFileSync(mineTextures), info: textureDictionaryInfo(bridge!, mineTextures) },
      },
      attachments: new Map([['COMPONENT_TEST_CLIP_01', { model: picked(mag, drawableInfo(bridge!, mag)) }]]),
    });
    expect(plan.blocking).toEqual([]);
    const text = plan.notes.map((n) => n.message).join('\n');
    expect(text).toMatch(/no bone "WAPSupp".*COMPONENT_AT_TEST_SUPP/);
    expect(text).toMatch(/original model has bones yours does not: gun_main_bone/);
    expect(text).not.toMatch(/neither inside it nor in/); // glock_d embedded, glock_n in the dictionary

    const pack = buildWeaponPack(plan, 'my_glock', META);
    const file = join(dir, pack.fileName);
    writeFileSync(file, pack.bytes);
    expect(verifyModPack(pack.bytes, { fileName: pack.fileName }).ok).toBe(true);

    const listed = br(['rpf-list', '--in', file]) as { ok: boolean; ydrs: Array<{ path: string; ok: boolean; bones: string[]; embeddedTextures: string[] }>; ytds: Array<{ path: string; ok: boolean }> };
    expect(listed.ok).toBe(true);
    expect(listed.ydrs.map((y) => [y.path, y.ok, y.bones.join(',')])).toEqual([
      ['content/w_pi_test.ydr', true, 'gun_root,WAPClip,gun_muzzle'],
      ['content/w_pi_test_hi.ydr', true, 'gun_root,WAPClip,gun_muzzle'],
      ['content/w_pi_test_mag1.ydr', true, 'root'],
    ]);
    expect(listed.ydrs[0]!.embeddedTextures).toEqual(['glock_d']);
    expect(listed.ytds.map((y) => [y.path, y.ok])).toEqual([['content/w_pi_test.ytd', true]]);
  });

  it('the CLI lists the weapons, builds a weapon pack from a project file, and verify reads it back', () => {
    const cwd = mkdtempSync(join(dir, 'cli-'));
    writeFileSync(join(cwd, 'weapons.json'), readFileSync(join(dir, 'catalog.json')));

    let r = skins(['weapons', 'weapons.json'], cwd);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/WEAPON_TESTPISTOL\s+w_pi_test\.ydr\s+w_pi_test_hi\.ydr\s+2/);
    expect(r.out).not.toMatch(/WEAPON_UNARMED/);
    r = skins(['weapons', 'weapons.json', 'weapon_testpistol'], cwd);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/replaces w_pi_test\.ydr, w_pi_test_hi\.ydr, w_pi_test\.ytd \(optional\)/);
    expect(r.out).toMatch(/COMPONENT_TEST_CLIP_01\s+Clip\s+WAPClip\s+w_pi_test_mag1\.ydr/);

    expect(skins(['init-weapon'], cwd).code).toBe(0);
    expect(skins(['init-weapon'], cwd).err).toMatch(/already exists/);
    const project = JSON.parse(readFileSync(join(cwd, 'weapon.json'), 'utf8'));
    Object.assign(project, { id: 'my_glock', weapon: 'WEAPON_TESTPISTOL', main: { model: mine, textures: mineTextures }, attachments: { COMPONENT_TEST_CLIP_01: { model: mag } } });
    writeFileSync(join(cwd, 'weapon.json'), JSON.stringify(project));
    r = skins(['weapon', 'weapon.json'], cwd);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/w_pi_test_mag1\.ydr\s+<- my_mag\.ydr/);
    expect(r.out).toMatch(/no bone "WAPSupp"/);
    expect(r.out).toMatch(/CodeWalker .* read the archive and every file in it/);
    const rpf = join(cwd, 'dist', 'my_glock', 'my_glock.rpf');
    expect(existsSync(join(cwd, 'dist', 'my_glock', 'README.txt'))).toBe(true);

    r = skins(['verify', rpf], cwd);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/replaces w_pi_test_mag1/);
    expect(r.out).toMatch(/1\/1 dictionaries load, 3\/3 models load/);
    expect(r.out).toMatch(/OK$/m);

    // an attachment that is not this weapon's blocks the build, and nothing is written
    project.attachments = { COMPONENT_NOT_THIS_WEAPONS: { model: mag } };
    project.id = 'refused';
    writeFileSync(join(cwd, 'weapon.json'), JSON.stringify(project));
    r = skins(['weapon', 'weapon.json'], cwd);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/cannot be built[\s\S]*COMPONENT_NOT_THIS_WEAPONS/);
    expect(existsSync(join(cwd, 'dist', 'refused'))).toBe(false);

    // the scan refuses a folder that is not a game
    r = skins(['game', mkdtempSync(join(dir, 'nogame-'))], cwd);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/does not contain GTA5\.exe/);
  }, 120_000);
});
