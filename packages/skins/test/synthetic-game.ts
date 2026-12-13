/**
 * A synthetic GTA V installation for weapon-pack tests, written with the real CodeWalker.Core (tools/ypt-bridge):
 * the models by its drawable writer (xml2ydr), the dictionary by xml2ytd, the archives by @vfxforge/rpf (OPEN, no
 * encryption). The bridge scans it with key loading skipped (--no-keys, test-only).
 *
 * Its weapons.meta / weaponcomponents.meta follow the layout the bridge's parser expects, built from element names in
 * CodeWalker's MetaNames list (CWeaponInfoBlob, CWeaponInfo, AttachPoints, AttachBone, Components,
 * CWeaponComponentInfoBlob, Model, Name). So it proves the plumbing end to end; it does NOT prove that the real game's
 * files have exactly this layout.
 *
 * Shared by packages/skins/test/weapon-codewalker.test.ts and apps/desktop/e2e/weapon-pack.spec.ts.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeDds } from '@vfxforge/media';
import { writeRpf7 } from '@vfxforge/rpf';
import { runBridge, type BridgeConfig } from '../src/node';
import { gradient } from './helpers';

function bonesXml(names: string[]): string {
  return names
    .map(
      (n, i) => `   <Item>
    <Name>${n}</Name>
    <Tag value="${i === 0 ? 0 : 1000 + i}" />
    <Index value="${i}" />
    <ParentIndex value="${i === 0 ? -1 : 0}" />
    <SiblingIndex value="-1" />
    <Flags>RotX, RotY, RotZ, TransX, TransY, TransZ</Flags>
    <Translation x="0" y="${i * 0.125}" z="0" />
    <Rotation x="0" y="0" z="0" w="1" />
    <Scale x="1" y="1" z="1" />
    <TransformUnk x="0" y="0" z="0" w="0" />
   </Item>`,
    )
    .join('\n');
}

/** A one-triangle drawable with a skeleton, one embedded texture and one texture it only references by name. */
function drawableXml(name: string, bones: string[], embedded: string | null, external: string | null): string {
  const params = [
    embedded ? `<Item name="DiffuseSampler" type="Texture"><Name>${embedded}</Name></Item>` : '',
    external ? `<Item name="BumpSampler" type="Texture"><Name>${external}</Name></Item>` : '',
  ].join('');
  const dict = embedded
    ? `<TextureDictionary>
   <Item>
    <Name>${embedded}</Name>
    <Unk32 value="0" />
    <Usage>DIFFUSE</Usage>
    <UsageFlags>UNK24</UsageFlags>
    <ExtraFlags value="0" />
    <Width value="16" />
    <Height value="16" />
    <MipLevels value="1" />
    <Format>D3DFMT_A8R8G8B8</Format>
    <FileName>${embedded}.dds</FileName>
   </Item>
  </TextureDictionary>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<Drawable>
 <Name>${name}</Name>
 <BoundingSphereCenter x="0" y="0.5" z="0" />
 <BoundingSphereRadius value="1" />
 <BoundingBoxMin x="0" y="0" z="0" />
 <BoundingBoxMax x="1" y="1" z="0" />
 <LodDistHigh value="9998" />
 <LodDistMed value="9998" />
 <LodDistLow value="9998" />
 <LodDistVlow value="9998" />
 <FlagsHigh value="0" />
 <FlagsMed value="0" />
 <FlagsLow value="0" />
 <FlagsVlow value="0" />
 <ShaderGroup>
  ${dict}
  <Shaders>
   <Item>
    <Name>default</Name>
    <FileName>default.sps</FileName>
    <RenderBucket value="0" />
    <Parameters>${params}</Parameters>
   </Item>
  </Shaders>
 </ShaderGroup>
 <Skeleton>
  <Unknown1C value="0" />
  <Unknown50 value="0" />
  <Unknown54 value="0" />
  <Unknown58 value="0" />
  <Bones>
${bonesXml(bones)}
  </Bones>
 </Skeleton>
 <DrawableModelsHigh>
   <Item>
    <RenderMask value="255" />
    <Flags value="0" />
    <HasSkin value="0" />
    <BoneIndex value="0" />
    <Unknown1 value="0" />
    <Geometries>
    <Item>
     <ShaderIndex value="0" />
     <BoundingBoxMin x="0" y="0" z="0" w="0" />
     <BoundingBoxMax x="1" y="1" z="0" w="0" />
     <VertexBuffer>
      <Flags value="0" />
      <Layout type="GTAV1">
       <Position />
       <Normal />
       <Colour0 />
       <TexCoord0 />
      </Layout>
      <Data>
       0 0 0   0 0 1   255 255 255 255   0 0
       1 0 0   0 0 1   255 255 255 255   1 0
       0 1 0   0 0 1   255 255 255 255   0 1
      </Data>
     </VertexBuffer>
     <IndexBuffer>
      <Data>
       0 1 2
      </Data>
     </IndexBuffer>
    </Item>
    </Geometries>
   </Item>
 </DrawableModelsHigh>
</Drawable>
`;
}

export const WEAPONS_META = `<?xml version="1.0" encoding="UTF-8"?>
<CWeaponInfoBlob>
  <Infos>
    <Item>
      <Infos>
        <Item type="CWeaponInfo">
          <Name>WEAPON_TESTPISTOL</Name>
          <Model>W_PI_TEST</Model>
          <AttachPoints>
            <Item>
              <AttachBone>WAPClip</AttachBone>
              <Components>
                <Item><Name>COMPONENT_TEST_CLIP_01</Name><Default value="true" /></Item>
              </Components>
            </Item>
            <Item>
              <AttachBone>WAPSupp</AttachBone>
              <Components>
                <Item><Name>COMPONENT_AT_TEST_SUPP</Name><Default value="false" /></Item>
              </Components>
            </Item>
          </AttachPoints>
        </Item>
        <Item type="CWeaponInfo">
          <Name>WEAPON_UNARMED</Name>
          <Model />
        </Item>
      </Infos>
    </Item>
  </Infos>
</CWeaponInfoBlob>
`;

export const COMPONENTS_META = `<?xml version="1.0" encoding="UTF-8"?>
<CWeaponComponentInfoBlob>
  <Infos>
    <Item type="CWeaponComponentClipInfo">
      <Name>COMPONENT_TEST_CLIP_01</Name>
      <Model>w_pi_test_mag1</Model>
    </Item>
    <Item type="CWeaponComponentSuppressorInfo">
      <Name>COMPONENT_AT_TEST_SUPP</Name>
      <Model>w_at_test_supp</Model>
    </Item>
  </Infos>
</CWeaponComponentInfoBlob>
`;

/** An older definition in a base archive: the title update's must win. */
const OLD_WEAPONS_META = WEAPONS_META.replace('W_PI_TEST', 'w_pi_old');
/** The user's own OpenIV-style mods folder: never read as game data. */
const MODDED_META = WEAPONS_META.replace('WEAPON_TESTPISTOL', 'WEAPON_FROM_MODS_FOLDER');

export interface SyntheticGame {
  /** The game folder (scan it with `--gen legacy --no-keys`). */
  game: string;
  /** The game's own pistol model (w_pi_test.ydr): bones gun_root, gun_main_bone, WAPClip, WAPSupp, gun_muzzle. */
  original: Uint8Array;
  /** The user's replacement pistol: bones gun_root, WAPClip, gun_muzzle; embeds glock_d, references glock_n. */
  mine: string;
  /** A dictionary holding glock_n. */
  mineTextures: string;
  /** The user's replacement magazine (bone: root). */
  mag: string;
}

/** Builds the models, the dictionary and the game under `dir`. Needs the bridge (xml2ydr, xml2ytd). */
export function buildSyntheticGame(bridge: BridgeConfig, dir: string): SyntheticGame {
  const enc = (s: string) => new TextEncoder().encode(s);
  const br = (args: string[]) => runBridge(bridge, args);
  const ok = (r: Record<string, unknown>, what: string) => {
    if (r.ok !== true) throw new Error(`${what} failed: ${JSON.stringify(r)}`);
  };

  /** xml2ydr into `out`, with the embedded texture's DDS beside the XML. */
  function makeYdr(out: string, xml: string, embedded: string | null) {
    const src = mkdtempSync(join(dir, 'src-'));
    if (embedded) writeFileSync(join(src, `${embedded}.dds`), encodeDds(gradient(16, 16), { format: 'BGRA8', mipmaps: false }));
    writeFileSync(join(src, 'm.ydr.xml'), xml);
    ok(br(['xml2ydr', '--in', join(src, 'm.ydr.xml'), '--out', out]), `xml2ydr ${out}`);
    return readFileSync(out);
  }

  const original = makeYdr(join(dir, 'original.ydr'), drawableXml('w_pi_test', ['gun_root', 'gun_main_bone', 'WAPClip', 'WAPSupp', 'gun_muzzle'], 'w_pi_test_d', null), 'w_pi_test_d');
  const mine = join(dir, 'my_glock.ydr');
  makeYdr(mine, drawableXml('my_glock', ['gun_root', 'WAPClip', 'gun_muzzle'], 'glock_d', 'glock_n'), 'glock_d');
  const mag = join(dir, 'my_mag.ydr');
  const magBytes = makeYdr(mag, drawableXml('my_mag', ['root'], 'mag_d', null), 'mag_d');

  // the textures the model references but does not embed: a dictionary written by CodeWalker
  const tsrc = mkdtempSync(join(dir, 'tsrc-'));
  writeFileSync(join(tsrc, 'glock_n.dds'), encodeDds(gradient(32, 32), { format: 'BC3', mipmaps: true }));
  writeFileSync(
    join(tsrc, 't.ytd.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<TextureDictionary>
 <Item>
  <Name>glock_n</Name>
  <Unk32 value="0" />
  <Usage>NORMAL</Usage>
  <UsageFlags>UNK24</UsageFlags>
  <ExtraFlags value="0" />
  <Width value="32" />
  <Height value="32" />
  <MipLevels value="6" />
  <Format>D3DFMT_DXT5</Format>
  <FileName>glock_n.dds</FileName>
 </Item>
</TextureDictionary>
`,
  );
  const mineTextures = join(dir, 'my_glock.ytd');
  ok(br(['xml2ytd', '--in', join(tsrc, 't.ytd.xml'), '--out', mineTextures]), 'xml2ytd');

  // the synthetic game
  const game = join(dir, 'game');
  mkdirSync(join(game, 'update'), { recursive: true });
  mkdirSync(join(game, 'mods', 'update'), { recursive: true });
  const weaponsRpf = writeRpf7([
    { path: 'w_pi_test.ydr', data: original },
    { path: 'w_pi_test_hi.ydr', data: original },
    { path: 'w_pi_test.ytd', data: readFileSync(mineTextures) },
    { path: 'w_pi_test_mag1.ydr', data: magBytes },
    { path: 'w_at_test_supp.ydr', data: magBytes },
  ]).bytes;
  writeFileSync(join(game, 'x64v.rpf'), writeRpf7([{ path: 'models/cdimages/weapons.rpf', data: weaponsRpf, compress: false }]).bytes);
  writeFileSync(join(game, 'common.rpf'), writeRpf7([{ path: 'data/ai/weapons.meta', data: enc(OLD_WEAPONS_META) }]).bytes);
  writeFileSync(
    join(game, 'update', 'update.rpf'),
    writeRpf7([
      { path: 'common/data/ai/weapons.meta', data: enc(WEAPONS_META) },
      { path: 'common/data/ai/weaponcomponents.meta', data: enc(COMPONENTS_META) },
    ]).bytes,
  );
  writeFileSync(join(game, 'mods', 'update', 'update.rpf'), writeRpf7([{ path: 'common/data/ai/weapons.meta', data: enc(MODDED_META) }]).bytes);

  return { game, original, mine, mineTextures, mag };
}
