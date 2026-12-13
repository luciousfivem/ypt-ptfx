import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { planWeaponPack } from '@vfxforge/skins';
import { readRpf7, readRpfFileByPath } from '../../../packages/rpf/src';
import { catalog, drawable, ydr, ytd } from '../../../packages/skins/test/weapon-fixtures';
import { META } from '../../../packages/skins/test/helpers';
import {
  buildAndCheck,
  componentKind,
  describeDrawable,
  detailProblems,
  filterWeapons,
  retainAttachments,
  selectionFor,
  suggestPackId,
  type PackDetails,
} from '../src/lib/weapon-pack';

const details = (over: Partial<PackDetails> = {}): PackDetails => ({ id: 'my_gun', ...META, ...over });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** What CodeWalker's rpf-list says about a pack when it reads everything (the shape tested against the real bridge in the skins package). */
const goodListing = (bytes: Uint8Array) => {
  const archive = readRpf7(bytes);
  const files = [...archive.byPath.entries()].filter(([, e]) => e.kind !== 'directory').map(([path]) => path);
  const assembly = readRpfFileByPath(archive, 'assembly.xml');
  return {
    ok: true,
    encryption: 'OPEN',
    entryCount: archive.byPath.size,
    entries: files.map((path) => ({ path, kind: path.endsWith('.xml') ? 'binary' : 'resource', sha256: path === 'assembly.xml' && assembly ? sha(new TextDecoder().decode(assembly)) : null })),
    ytds: files.filter((p) => p.endsWith('.ytd')).map((path) => ({ path, ok: true, textures: [] })),
    ydrs: files.filter((p) => p.endsWith('.ydr')).map((path) => ({ path, ok: true, bones: [], embeddedTextures: [] })),
    errors: [],
  };
};

describe('turning picks into a selection', () => {
  it('needs the weapon model; extras without a model block instead of being dropped silently', () => {
    expect(selectionFor('WEAPON_TESTPISTOL', {}, {})).toEqual({ selection: null, incomplete: [] });

    const r = selectionFor('WEAPON_TESTPISTOL', { textures: ytd('t.ytd', ['a']) }, { COMPONENT_TEST_CLIP_01: { hiModel: ydr('hi.ydr') } });
    expect(r.selection).toBeNull();
    expect(r.incomplete).toEqual([
      'Weapon: choose a model (.ydr); the high-detail model and textures are only used with it.',
      'COMPONENT_TEST_CLIP_01: choose a model (.ydr); the high-detail model and textures are only used with it.',
    ]);

    const ok = selectionFor('WEAPON_TESTPISTOL', { model: ydr('gun.ydr'), textures: ytd('t.ytd', ['a']) }, { COMPONENT_TEST_CLIP_01: { model: ydr('mag.ydr') }, COMPONENT_AT_TEST_SUPP: {} });
    expect(ok.incomplete).toEqual([]);
    expect(ok.selection!.main.model.name).toBe('gun.ydr');
    expect(ok.selection!.main.textures!.name).toBe('t.ytd');
    expect(ok.selection!.main.hiModel).toBeUndefined();
    expect([...ok.selection!.attachments.keys()]).toEqual(['COMPONENT_TEST_CLIP_01']);
  });

  it('only the chosen weapon’s own attachments go into its pack; picks for other weapons are kept aside', () => {
    const c = catalog();
    const picks = { COMPONENT_TEST_CLIP_01: { model: ydr('mag.ydr') }, COMPONENT_AT_TEST_SUPP: { model: ydr('supp.ydr') }, COMPONENT_TEST_NOMODEL: { model: ydr('x.ydr') }, COMPONENT_TEST_CLIP_02: {} };
    const other = c.weapons.find((w) => w.name === 'WEAPON_OTHERPISTOL')!;
    const r = retainAttachments(c, other, picks);
    expect(Object.keys(r.kept)).toEqual(['COMPONENT_AT_TEST_SUPP']);
    expect(r.dropped).toEqual(['COMPONENT_TEST_CLIP_01', 'COMPONENT_TEST_NOMODEL']); // the empty slot is neither
  });
});

describe('pack details', () => {
  it('suggests an id FiveM accepts and reports each bad field by name', () => {
    expect(suggestPackId('w_pi_pistol')).toBe('w_pi_pistol_custom');
    expect(suggestPackId('')).toBe('weapon_custom');
    expect(suggestPackId('x'.repeat(60))).toHaveLength(48);
    expect(detailProblems(details())).toEqual({});
    const bad = detailProblems(details({ id: 'My Gun', name: ' ', author: '', description: 'ok', versionMinor: 1.5 }));
    expect(Object.keys(bad).sort()).toEqual(['author', 'id', 'name', 'versionMajor']);
    expect(bad.name).toMatch(/Pack name must not be empty/);
    expect(bad.versionMajor).toMatch(/Minor version/);
  });

  it('labels components and weapons readably and filters by label, name or model', () => {
    expect(componentKind('CWeaponComponentSuppressorInfo')).toBe('Suppressor');
    expect(componentKind('CWeaponComponentVariantModelInfo')).toBe('Variant Model');
    expect(componentKind('CWeaponComponentInfo')).toBe('Component');
    const c = catalog();
    const label = (w: { name: string }) => (w.name === 'WEAPON_TESTPISTOL' ? 'Test Pistol' : 'Other');
    expect(filterWeapons(c.weapons, 'test p', label).map((w) => w.name)).toEqual(['WEAPON_TESTPISTOL']);
    expect(filterWeapons(c.weapons, 'w_pi_other', label).map((w) => w.name)).toEqual(['WEAPON_OTHERPISTOL']);
    expect(filterWeapons(c.weapons, '  ', label)).toHaveLength(3);
    expect(describeDrawable(drawable())).toBe('5 bones · high · 1 embedded texture');
    expect(describeDrawable(drawable({ hasSkeleton: false, bones: [], lods: [], embeddedTextures: [] }))).toBe('no skeleton · 0 embedded textures');
  });
});

describe('build, then the loader check, then CodeWalker', () => {
  const plan = () => planWeaponPack(catalog(), { weapon: 'WEAPON_TESTPISTOL', main: { model: ydr('gun.ydr') }, attachments: new Map() });

  it('returns the pack and its README only when CodeWalker reads every file', async () => {
    const stages: string[] = [];
    let seen: Uint8Array | null = null;
    const r = await buildAndCheck(plan(), details(), async (bytes) => ((seen = bytes), goodListing(bytes)), (s) => stages.push(s));
    expect(stages).toEqual(['building', 'codewalker']);
    expect(seen).toBe(r.pack.bytes);
    expect(r.pack.fileName).toBe('my_gun.rpf');
    expect(r.readme).toContain('  - w_pi_test.ydr');
    expect(r.readme).toContain('Copy my_gun.rpf into your FiveM "mods" folder');
  });

  it('throws with CodeWalker’s findings, and refuses a plan with errors before building anything', async () => {
    const failing = async (bytes: Uint8Array) => {
      const l = goodListing(bytes);
      l.ydrs[0] = { ...l.ydrs[0]!, ok: false, error: 'bad page map' } as (typeof l.ydrs)[number];
      return l;
    };
    await expect(buildAndCheck(plan(), details(), failing)).rejects.toThrow(/CodeWalker's check of the built pack failed: CodeWalker could not load content\/w_pi_test\.ydr: bad page map/);

    const broken = planWeaponPack(catalog(), { weapon: 'WEAPON_TESTPISTOL', main: { model: ydr('gun.ydr', {}, 159) }, attachments: new Map() });
    expect(broken.blocking.length).toBeGreaterThan(0);
    let called = false;
    await expect(buildAndCheck(broken, details(), async () => ((called = true), null))).rejects.toThrow(/cannot be built/);
    expect(called).toBe(false);
  });
});

