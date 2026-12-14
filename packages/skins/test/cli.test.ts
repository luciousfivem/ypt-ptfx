/** Runs the real CLI (through tsx) as a user would. These do not need the CodeWalker bridge. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeYtd } from './helpers';

const ROOT = resolve(__dirname, '../../..');
const CLI = resolve(__dirname, '../src/node/cli.ts');
// Node itself with tsx's loader: node_modules/.bin/tsx is a shell shim that spawnSync cannot run on Windows.
const TSX_LOADER = pathToFileURL(resolve(ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

function skins(args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, ...args], {
    cwd,
    encoding: 'utf8',
    // a bridge path that does not exist: these tests cover the no-bridge behaviour
    env: { ...process.env, INIT_CWD: cwd, VFXFORGE_BRIDGE_DLL: join(cwd, 'no-such-bridge.dll'), ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('skins CLI', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vfxforge-skins-cli-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('prints usage', () => {
    const r = skins(['--help'], dir);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/skins build/);
    expect(skins([], dir).code).toBe(1);
    expect(skins(['frobnicate'], dir).err).toMatch(/Unknown command/);
  });

  it('init writes a template and never overwrites', () => {
    const r = skins(['init', 'skin.json'], dir);
    expect(r.code).toBe(0);
    const t = JSON.parse(readFileSync(join(dir, 'skin.json'), 'utf8')) as { id: string; dictionaries: unknown[] };
    expect(t.id).toBe('my_pistol_skin');
    expect(skins(['init', 'skin.json'], dir).err).toMatch(/already exists/);
  });

  it('builds a pack from finished .ytd files without the bridge, then verifies it', () => {
    const proj = join(dir, 'prebuilt');
    mkdirSync(proj);
    writeFileSync(join(proj, 'w_pi_pistol.ytd'), fakeYtd());
    writeFileSync(
      join(proj, 'skin.json'),
      JSON.stringify({ id: 'prebuilt_pack', name: 'Prebuilt', author: 'A', description: 'D', dictionaries: [{ ytd: 'w_pi_pistol.ytd' }] }),
    );
    const r = skins(['build', 'skin.json'], proj);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/CodeWalker check skipped/);
    const out = join(proj, 'dist', 'prebuilt_pack');
    expect(existsSync(join(out, 'prebuilt_pack.rpf'))).toBe(true);
    const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) as { codewalker: { checked: boolean }; status: string };
    expect(report).toMatchObject({ status: 'complete', codewalker: { checked: false } });

    const ok = skins(['verify', join(out, 'prebuilt_pack.rpf')], proj);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/replaces w_pi_pistol/);
    expect(ok.out).toMatch(/OK$/m);
    const pure2 = skins(['verify', join(out, 'prebuilt_pack.rpf'), '--pure-level', '2'], proj);
    expect(pure2.code).toBe(2);
    expect(pure2.out).toMatch(/NOT OK/);
  });

  it('explains that replacing textures needs the bridge, and validates the project', () => {
    const proj = join(dir, 'donor');
    mkdirSync(proj);
    writeFileSync(
      join(proj, 'skin.json'),
      JSON.stringify({ id: 'x', name: 'X', author: 'A', description: 'D', dictionaries: [{ donor: 'w.ytd', textures: { w: 'a.png' } }] }),
    );
    const r = skins(['build', 'skin.json'], proj);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/needs the CodeWalker bridge/);

    writeFileSync(join(proj, 'bad.json'), JSON.stringify({ id: 'x', name: 'X', author: 'A', description: 'D', dictionaries: [], extra: 1 }));
    const bad = skins(['build', 'bad.json'], proj);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/not a valid skin project/);
    expect(skins(['build', 'skin.json', '--nope', '1'], proj).err).toMatch(/Unknown option --nope/);
  });
});
