import { describe, expect, it } from 'vitest';
import { readRpf7 } from '@vfxforge/rpf';
import {
  SkinPackError,
  buildWeaponPack,
  parseWeaponCatalog,
  planWeaponPack,
  replaceableWeapons,
  weaponAttachments,
  weaponLabel,
  verifyModPack,
} from '../src';
import { META, fakeYdr } from './helpers';
import { catalog, ydr, ytd } from './weapon-fixtures';

const messages = (notes: { message: string }[]) => notes.map((n) => n.message).join('\n');

describe('weapon catalog', () => {
  it('is validated as untrusted input', () => {
    expect(() => parseWeaponCatalog({})).toThrow(/not valid/);
    expect(() => parseWeaponCatalog({ ...catalog(), weapons: [{ ...catalog().weapons[0], model: '../evil' }] })).toThrow(/model/);
  });
  it('lists only weapons with a model file, and attachments that have their own model', () => {
    const c = catalog();
    expect(replaceableWeapons(c).map((w) => w.name)).toEqual(['WEAPON_TESTPISTOL', 'WEAPON_OTHERPISTOL']);
    const a = weaponAttachments(c, c.weapons[0]!);
    expect(a.replaceable.map((x) => [x.component.name, x.bone])).toEqual([
      ['COMPONENT_TEST_CLIP_01', 'WAPClip'],
      ['COMPONENT_TEST_CLIP_02', 'WAPClip'],
      ['COMPONENT_AT_TEST_SUPP', 'WAPSupp'],
    ]);
    expect(a.withoutModel).toEqual(['COMPONENT_TEST_NOMODEL']);
    expect(weaponLabel('WEAPON_COMBATPISTOL')).toBe('Combatpistol');
    expect(weaponLabel('WEAPON_PISTOL_MK2')).toBe('Pistol Mk 2');
  });
});

describe('planWeaponPack', () => {
  it('names every file after the game asset it replaces, including the high-detail model the game has', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr'), textures: ytd('glock.ytd', ['my_gun_d']) },
      attachments: new Map([['COMPONENT_AT_TEST_SUPP', { model: ydr('supp.ydr') }]]),
    });
    expect(plan.blocking).toEqual([]);
    expect(plan.planned.map((p) => [p.target, p.from])).toEqual([
      ['w_pi_test.ydr', 'glock.ydr'],
      ['w_pi_test_hi.ydr', 'glock.ydr'],
      ['w_pi_test.ytd', 'glock.ytd'],
      ['w_at_test_supp.ydr', 'supp.ydr'],
      ['w_at_test_supp_hi.ydr', 'supp.ydr'],
    ]);
    // a component model shared with another weapon is called out
    expect(plan.notes.find((n) => n.subject === 'w_at_test_supp.ydr' && /also used by WEAPON_OTHERPISTOL/.test(n.message))).toBeTruthy();
  });

  it('writes +hi.ytd only when the game has one, and a separate high-detail model when given', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr') },
      attachments: new Map([['COMPONENT_AT_TEST_SUPP', { model: ydr('supp.ydr'), hiModel: ydr('supp_hi.ydr'), textures: ytd('supp.ytd', ['my_gun_d']) }]]),
    });
    expect(plan.planned.filter((p) => p.target.startsWith('w_at_test_supp')).map((p) => [p.target, p.from])).toEqual([
      ['w_at_test_supp.ydr', 'supp.ydr'],
      ['w_at_test_supp_hi.ydr', 'supp_hi.ydr'],
      ['w_at_test_supp.ytd', 'supp.ytd'],
      ['w_at_test_supp+hi.ytd', 'supp.ytd'],
    ]);
  });

  it('warns about attach bones the model lacks, naming the components they carry', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr', { bones: [{ name: 'gun_root', tag: 0, parent: -1 }, { name: 'WAPClip', tag: 1, parent: 0 }] }) },
      attachments: new Map(),
    });
    const m = messages(plan.notes);
    expect(m).toMatch(/no bone "WAPSupp".*COMPONENT_AT_TEST_SUPP/);
    expect(m).toMatch(/no bone "WAPFlsh".*COMPONENT_TEST_NOMODEL/);
    expect(m).not.toMatch(/no bone "WAPClip"/);
    expect(m).toMatch(/original model has bones yours does not: gun_main_bone, gun_muzzle/);
    expect(plan.blocking).toEqual([]);
  });

  it('warns when the model has no skeleton at all', () => {
    const plan = planWeaponPack(catalog(), { weapon: 'WEAPON_TESTPISTOL', main: { model: ydr('a.ydr', { hasSkeleton: false, bones: [] }) }, attachments: new Map() });
    expect(messages(plan.notes)).toMatch(/no skeleton/);
  });

  it('reports textures the model uses that nothing provides', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr', { referencedTextures: ['my_gun_d', 'my_gun_n', 'my_gun_s'], embeddedTextures: [] }), textures: ytd('glock.ytd', ['my_gun_d', 'spare']) },
      attachments: new Map(),
    });
    const m = messages(plan.notes);
    expect(m).toMatch(/neither inside it nor in glock.ytd: my_gun_n, my_gun_s/);
    expect(m).toMatch(/textures the model does not use: spare/);
  });

  it('blocks a model or dictionary of the wrong game generation', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('enhanced.ydr', {}, 159), textures: ytd('enhanced.ytd', ['my_gun_d'], 5) },
      attachments: new Map(),
    });
    expect(plan.blocking.join('\n')).toMatch(/enhanced.ydr is a gen9 drawable/);
    expect(plan.blocking.join('\n')).toMatch(/enhanced.ytd is a gen9 texture dictionary/);
    expect(() => buildWeaponPack(plan, 'x', META)).toThrow(SkinPackError);
  });

  it('blocks a file of 16 MiB or more (FiveM reads mod entries with a 24-bit size)', () => {
    const big = ydr('big.ydr');
    big.bytes = new Uint8Array(0xffffff);
    big.bytes.set(fakeYdr(), 0);
    const plan = planWeaponPack(catalog(), { weapon: 'WEAPON_TESTPISTOL', main: { model: big }, attachments: new Map() });
    expect(plan.blocking.join('\n')).toMatch(/under 16 MiB/);
  });

  it('refuses attachments that are not the weapon\'s or have no model', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr') },
      attachments: new Map([
        ['COMPONENT_TEST_NOMODEL', { model: ydr('a.ydr') }],
        ['COMPONENT_SOMETHING_ELSE', { model: ydr('b.ydr') }],
      ]),
    });
    expect(plan.blocking.join('\n')).toMatch(/COMPONENT_TEST_NOMODEL: this attachment has no model/);
    expect(plan.blocking.join('\n')).toMatch(/COMPONENT_SOMETHING_ELSE: WEAPON_TESTPISTOL has no such attachment/);
    expect(() => planWeaponPack(catalog(), { weapon: 'WEAPON_UNARMED', main: { model: ydr('a.ydr') }, attachments: new Map() })).toThrow(/no model file/);
    expect(() => planWeaponPack(catalog(), { weapon: 'WEAPON_NOPE', main: { model: ydr('a.ydr') }, attachments: new Map() })).toThrow(/not in the weapon list/);
  });

  it('notes FiveM\'s build gate for files new in game build 2545', () => {
    const c = catalog();
    c.weapons[0]!.model = 'w_pi_appistol_sts';
    const plan = planWeaponPack(c, { weapon: 'WEAPON_TESTPISTOL', main: { model: ydr('a.ydr') }, attachments: new Map() });
    expect(plan.notes.find((n) => n.subject === 'w_pi_appistol_sts.ydr' && /older than 2545/.test(n.message))).toBeTruthy();
  });
});

describe('buildWeaponPack', () => {
  it('produces a mod pack FiveM\'s loader registers every planned file from', () => {
    const plan = planWeaponPack(catalog(), {
      weapon: 'WEAPON_TESTPISTOL',
      main: { model: ydr('glock.ydr'), textures: ytd('glock.ytd', ['my_gun_d']) },
      attachments: new Map([['COMPONENT_TEST_CLIP_01', { model: ydr('mag.ydr') }]]),
    });
    const pack = buildWeaponPack(plan, 'my_glock', META);
    const v = verifyModPack(pack.bytes, { fileName: pack.fileName });
    expect(v.ok, v.problems.join('\n')).toBe(true);
    expect(v.simulation.streamingOverrides.map((o) => o.fileName).sort()).toEqual(['w_pi_test.ydr', 'w_pi_test.ytd', 'w_pi_test_hi.ydr', 'w_pi_test_mag1.ydr']);
    const archive = readRpf7(pack.bytes);
    expect(archive.byPath.get('content/w_pi_test.ydr')?.kind).toBe('resource');
    // plan notes are carried into the pack's notes
    expect(pack.notes.some((n) => /high-detail model/.test(n.message))).toBe(true);
  });
});
