import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildWeaponPack, codewalkerListingProblems, planWeaponPack, type BuiltModPack } from '../src';
import { META } from './helpers';
import { catalog, ydr } from './weapon-fixtures';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A pack with a weapon model, its close-up model and one attachment model. */
function pack(): BuiltModPack {
  const plan = planWeaponPack(catalog(), {
    weapon: 'WEAPON_TESTPISTOL',
    main: { model: ydr('my_gun.ydr') },
    attachments: new Map([['COMPONENT_TEST_CLIP_01', { model: ydr('my_mag.ydr') }]]),
  });
  return buildWeaponPack(plan, 'my_gun', META);
}

/** The bridge's rpf-list reply for `p` as CodeWalker would give it when everything loads. */
function listing(p: BuiltModPack) {
  const files = p.simulation.streamingOverrides.map((o) => o.file);
  return {
    ok: true,
    encryption: 'OPEN',
    entryCount: files.length + 3,
    entries: [{ path: 'assembly.xml', kind: 'binary', sha256: sha(p.assemblyXml) as string | null }, ...files.map((path) => ({ path, kind: 'resource', sha256: null }))],
    ytds: [],
    ydrs: files.map((path) => ({ path, ok: true, bones: ['gun_root'], embeddedTextures: [] })),
    errors: [],
  };
}

describe("CodeWalker's reading of a built pack", () => {
  it('passes when CodeWalker sees assembly.xml unchanged and loads every model', () => {
    const p = pack();
    expect(p.simulation.streamingOverrides.map((o) => o.file)).toEqual(['content/w_pi_test.ydr', 'content/w_pi_test_hi.ydr', 'content/w_pi_test_mag1.ydr']);
    expect(codewalkerListingProblems(listing(p), p, sha(p.assemblyXml))).toEqual([]);
  });

  it('reports a model CodeWalker cannot load or does not see, a changed assembly.xml and a wrong encryption', () => {
    const p = pack();
    const r = listing(p);
    r.ydrs[1] = { ...r.ydrs[1]!, ok: false, error: 'bad page map' } as (typeof r.ydrs)[number];
    r.ydrs.pop();
    r.encryption = 'AES';
    r.entries[0]!.sha256 = sha('other');
    expect(codewalkerListingProblems(r, p, sha(p.assemblyXml))).toEqual([
      'CodeWalker sees encryption AES, expected OPEN',
      'CodeWalker extracted a different assembly.xml',
      'CodeWalker could not load content/w_pi_test_hi.ydr: bad page map',
      'CodeWalker does not see content/w_pi_test_mag1.ydr',
    ]);
  });

  it('says so when the bridge is too old to load models, and when the reply is not a listing at all', () => {
    const p = pack();
    const { ydrs: _drop, ...old } = listing(p);
    void _drop;
    expect(codewalkerListingProblems(old, p, sha(p.assemblyXml))).toEqual(Array(3).fill('this converter bridge cannot load models from an archive (it needs version 0.4.0 or later)'));
    expect(codewalkerListingProblems({ ok: true }, p, sha(p.assemblyXml))).toEqual(['the converter bridge replied in an unexpected format (rebuild tools/ypt-bridge)']);
  });
});
