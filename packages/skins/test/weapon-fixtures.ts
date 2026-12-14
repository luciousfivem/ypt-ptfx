/** Weapon-pack fixtures shared by the skins tests and the desktop app's tests. */
import { parseWeaponCatalog, type DrawableInfo, type PickedFile, type TextureDictionaryInfo, type WeaponCatalog } from '../src';
import { fakeYdr, fakeYtd } from './helpers';

export const files = (ydr: boolean, hiYdr: boolean, ytd: boolean, hiYtd = false) => ({ ydr, hiYdr, ytd, hiYtd });

/** A catalog in the shape the bridge writes; the names are illustrative, not claims about the real game. */
export function catalog(over: Partial<WeaponCatalog> = {}): WeaponCatalog {
  return parseWeaponCatalog({
    format: 'vfxforge-weapon-catalog',
    formatVersion: 1,
    generator: 'test',
    codewalkerCore: 'test',
    game: 'C:\\Games\\GTAV',
    gen: 'legacy',
    executable: 'GTA5.exe',
    scannedArchives: 3,
    metaFiles: [],
    weapons: [
      {
        name: 'WEAPON_TESTPISTOL',
        model: 'w_pi_test',
        source: 'update/update.rpf/common/data/ai/weapons.meta',
        files: files(true, true, true),
        modelResource: 'legacy',
        bones: ['gun_root', 'gun_main_bone', 'WAPClip', 'WAPSupp', 'gun_muzzle'],
        bonesError: null,
        attachPoints: [
          { bone: 'WAPClip', components: ['COMPONENT_TEST_CLIP_01', 'COMPONENT_TEST_CLIP_02'] },
          { bone: 'WAPSupp', components: ['COMPONENT_AT_TEST_SUPP'] },
          { bone: 'WAPFlsh', components: ['COMPONENT_TEST_NOMODEL'] },
        ],
      },
      {
        name: 'WEAPON_OTHERPISTOL',
        model: 'w_pi_other',
        source: 'x',
        files: files(true, false, true),
        modelResource: 'legacy',
        bones: null,
        bonesError: null,
        attachPoints: [{ bone: 'WAPSupp', components: ['COMPONENT_AT_TEST_SUPP'] }],
      },
      { name: 'WEAPON_UNARMED', model: '', source: 'x', files: null, modelResource: null, bones: null, bonesError: null, attachPoints: [] },
    ],
    components: [
      { name: 'COMPONENT_TEST_CLIP_01', model: 'w_pi_test_mag1', type: 'CWeaponComponentClipInfo', source: 'x', files: files(true, false, true) },
      { name: 'COMPONENT_TEST_CLIP_02', model: 'w_pi_test_mag2', type: 'CWeaponComponentClipInfo', source: 'x', files: files(true, false, false) },
      { name: 'COMPONENT_AT_TEST_SUPP', model: 'w_at_test_supp', type: 'CWeaponComponentSuppressorInfo', source: 'x', files: files(true, true, true, true) },
      { name: 'COMPONENT_TEST_NOMODEL', model: '', type: 'CWeaponComponentInfo', source: 'x', files: null },
    ],
    warnings: [],
    archiveErrors: [],
    ...over,
  });
}

export function drawable(over: Partial<DrawableInfo> = {}): DrawableInfo {
  return {
    name: 'my_gun',
    bytes: 80,
    gen: 'legacy',
    resourceVersion: 165,
    hasSkeleton: true,
    bones: ['gun_root', 'gun_main_bone', 'WAPClip', 'WAPSupp', 'gun_muzzle'].map((name, i) => ({ name, tag: i, parent: i - 1 })),
    lods: ['high'],
    referencedTextures: ['my_gun_d'],
    embeddedTextures: [{ name: 'my_gun_d', width: 64, height: 64, format: 'D3DFMT_DXT1' }],
    warnings: [],
    ...over,
  };
}

export const ydr = (name: string, info: Partial<DrawableInfo> = {}, version = 165): PickedFile<DrawableInfo> => ({
  name,
  bytes: fakeYdr(version),
  info: drawable({ resourceVersion: version, gen: version === 165 ? 'legacy' : 'gen9', ...info }),
});
export const ytd = (name: string, textures: string[], version = 13): PickedFile<TextureDictionaryInfo> => ({
  name,
  bytes: fakeYtd(version),
  info: { bytes: 80, gen: version === 13 ? 'legacy' : 'gen9', resourceVersion: version, textures: textures.map((t) => ({ name: t, width: 64, height: 64, mipLevels: 7, format: 'D3DFMT_DXT1' })) },
});
