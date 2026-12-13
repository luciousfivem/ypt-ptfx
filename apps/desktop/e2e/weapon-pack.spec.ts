/**
 * The Weapon Pack screen, end to end in the desktop UI.
 *
 * The page runs the real desktop platform code (platform "tauri") with `window.__TAURI_INTERNALS__` replaced by a scripted
 * core, as in ydr.spec.ts. Unlike a canned reply, every weapon command is answered by the REAL CodeWalker bridge, run from
 * this test process (`page.exposeFunction`):
 *
 *   weapon_scan_game     -> bridge game-weapons on a synthetic game written by CodeWalker (packages/skins/test/synthetic-game.ts),
 *                           with key loading skipped (test-only; the real shell passes --gen auto and loads the keys)
 *   weapon_inspect_file  -> bridge ydr-info / ytd-info on the picked file, replied as the shell's wire message + the file bytes
 *   weapon_verify_pack   -> bridge rpf-list on the bytes the UI built
 *   write_user_file      -> kept here, so the test can read the saved .rpf back
 *
 * What this does NOT run: the Rust shell (its commands are covered by apps/desktop/src-tauri tests), native dialogs, a real
 * GTA V installation, or FiveM. Skipped when the bridge is not built.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Page } from '@playwright/test';
import { verifyModPack } from '@vfxforge/skins';
import { BridgeError, drawableInfo, resolveBridge, runBridge, scanGameWeapons, textureDictionaryInfo, type BridgeConfig } from '@vfxforge/skins/node';
import { buildSyntheticGame, type SyntheticGame } from '../../../packages/skins/test/synthetic-game';
import { packWire, unpackWire } from '../src/platform/wire';
import { expect, openApp, test } from './helpers';

const resolved = resolveBridge();
const bridge: BridgeConfig | null = 'missing' in resolved ? null : resolved;

let dir = '';
let synth: SyntheticGame;
let broken = '';

test.beforeAll(() => {
  if (!bridge) return;
  dir = mkdtempSync(join(tmpdir(), 'vfxforge-e2e-pack-'));
  synth = buildSyntheticGame(bridge, dir);
  broken = join(dir, 'broken.ydr');
  writeFileSync(broken, Buffer.from('RSC7 this is not a drawable'));
});
test.afterAll(() => {
  if (dir && !process.env.VFXFORGE_KEEP_ARTIFACTS) rmSync(dir, { recursive: true, force: true });
});

const b64 = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64');
const fail = (e: unknown) => ({ ok: false as const, error: { code: e instanceof BridgeError ? e.code : 'tool_failed', message: e instanceof Error ? e.message : String(e) } });

interface Core {
  saved: Array<{ path: string; bytes: Buffer }>;
  verified: Buffer[];
}

/** Scripted core: the commands the screen needs, each answered by the real bridge where it reads something. */
async function installCore(page: Page, opts: { bridge: boolean } = { bridge: true }): Promise<Core> {
  const core: Core = { saved: [], verified: [] };
  await page.exposeFunction('__wpInspect', (path: string) => {
    try {
      const bytes = readFileSync(path);
      const isModel = path.toLowerCase().endsWith('.ydr');
      const info = isModel ? drawableInfo(bridge!, path) : textureDictionaryInfo(bridge!, path);
      return { ok: true, b64: b64(packWire({ kind: isModel ? 'drawable' : 'textureDictionary', name: basename(path), info }, [bytes])) };
    } catch (e) {
      return fail(e);
    }
  });
  await page.exposeFunction('__wpScan', (gameDir: string) => {
    try {
      const out = join(dir, `catalog-${Date.now()}.json`);
      scanGameWeapons(bridge!, gameDir, out, { gen: 'legacy', testOnlyNoKeys: true });
      return { ok: true, text: readFileSync(out, 'utf8') };
    } catch (e) {
      return fail(e);
    }
  });
  await page.exposeFunction('__wpVerify', (data: string) => {
    const bytes = Buffer.from(data, 'base64');
    core.verified.push(bytes);
    const file = join(dir, `verify-${core.verified.length}.rpf`);
    writeFileSync(file, bytes);
    return runBridge(bridge!, ['rpf-list', '--in', file]);
  });
  await page.exposeFunction('__wpSave', (data: string) => {
    const { json, blobs } = unpackWire<{ path: string }>(new Uint8Array(Buffer.from(data, 'base64')));
    core.saved.push({ path: json.path, bytes: Buffer.from(blobs[0]!) });
    return null;
  });

  await page.addInitScript((bridgeReady: boolean) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const w = window as any;
    const callbacks = new Map<number, (d: unknown) => void>();
    let nextId = 1;
    const calls: Array<{ cmd: string; args: any }> = [];
    const state = { picks: [] as unknown[], saveAs: [] as unknown[], scanDelay: 0, cancelScan: null as null | (() => void) };
    const toB64 = (u: Uint8Array) => {
      let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
    const tool = (available: boolean) => ({ available, path: null, version: null, detail: 'scripted core' });
    const handlers: Record<string, (a: any) => unknown> = {
      tool_status: () => ({ ffmpeg: tool(false), ffprobe: tool(false), bridge: { available: bridgeReady, detail: bridgeReady ? 'scripted core' : 'The converter bridge was not found.', version: '0.4.0', codewalkerCore: '1.0.0.0' }, paths: { ffmpeg: null, ffprobe: null, dotnet: null, dll: null } }),
      latest_autosave: () => null,
      autosave_project: () => null,
      recovery_for: () => null,
      clear_autosave: () => null,
      // like the shell: cancelling a job ends its command with a "cancelled" error
      cancel_job: () => {
        state.cancelScan?.();
        return state.cancelScan !== null;
      },
      weapon_cached_catalog: () => null,
      weapon_scan_game: async (a) => {
        if (state.scanDelay) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, state.scanDelay);
            state.cancelScan = () => {
              clearTimeout(t);
              reject({ code: 'cancelled', message: 'Operation cancelled' });
            };
          }).finally(() => (state.cancelScan = null));
        }
        const r = await w.__wpScan(a.gameDir);
        if (!r.ok) throw r.error;
        return r.text;
      },
      weapon_inspect_file: async (a) => {
        const r = await w.__wpInspect(a.path);
        if (!r.ok) throw r.error;
        return fromB64(r.b64);
      },
      weapon_verify_pack: (body: Uint8Array) => w.__wpVerify(toB64(body)),
      write_user_file: (body: Uint8Array) => w.__wpSave(toB64(body)),
      'plugin:dialog|open': () => state.picks.shift() ?? null,
      'plugin:dialog|save': () => state.saveAs.shift() ?? null,
    };
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
      transformCallback: (cb: (d: unknown) => void) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (p: string) => p,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'plugin:event|listen') return args.handler;
        if (cmd === 'plugin:event|unlisten') return null;
        calls.push({ cmd, args });
        const h = handlers[cmd];
        if (!h) throw { code: 'invalid_param', message: `scripted core: no handler for ${cmd}` };
        return h(args);
      },
    };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => undefined };
    w.__scripted = {
      calls,
      pick: (...v: unknown[]) => state.picks.push(...v),
      saveAs: (...v: unknown[]) => state.saveAs.push(...v),
      slowScan: (ms: number) => (state.scanDelay = ms),
    };
  }, opts.bridge);
  return core;
}

const pick = (page: Page, ...paths: string[]) => page.evaluate((p) => (window as any).__scripted.pick(...p), paths);
const saveAs = (page: Page, ...paths: string[]) => page.evaluate((p) => (window as any).__scripted.saveAs(...p), paths);
const calls = (page: Page, cmd: string) => page.evaluate((c) => ((window as any).__scripted.calls as Array<{ cmd: string; args: any }>).filter((x) => x.cmd === c).map((x) => x.args), cmd);

async function openPack(page: Page) {
  await openApp(page);
  await page.getByTestId('mode-pack').click();
  await expect(page.locator('[data-testid="weapon-pack"], [data-testid="weapon-pack-unavailable"]')).toBeVisible();
}

async function scanSynthetic(page: Page) {
  await pick(page, synth.game);
  await page.getByRole('button', { name: 'Choose…' }).first().click();
  await expect(page.getByTestId('catalog-summary')).toContainText('1 weapon · 2 attachments with a model', { timeout: 60_000 });
}

test.describe('weapon pack screen', () => {
  test.skip(!bridge, 'the converter bridge (tools/ypt-bridge) is not built');

  test('scan the game, pick a weapon, replace it and its magazine, build: CodeWalker reads every file of the saved pack', async ({ page }) => {
    const core = await installCore(page);
    await openPack(page);
    await expect(page.getByTestId('game-dir')).toHaveText('Not chosen');
    await expect(page.getByText('Scan your game first')).toBeVisible();
    await expect(page.getByTestId('build-pack')).toBeDisabled();

    // the game folder is asked for as a directory, then scanned with the real bridge
    await scanSynthetic(page);
    expect((await calls(page, 'plugin:dialog|open'))[0].options).toMatchObject({ directory: true, multiple: false });
    await expect(page.getByTestId('game-dir')).toHaveText(synth.game);
    await expect(page.getByText(/Found 1 weapon with a model/)).toBeVisible();
    await page.getByText('1 scan note').click();
    await expect(page.getByText(/definitions appear more than once/)).toBeVisible();

    // only weapons with a model are listed (WEAPON_UNARMED is not); keyboard selection works
    const list = page.getByRole('listbox', { name: 'Weapon to replace' });
    await expect(list.getByRole('option')).toHaveCount(1);
    await list.focus();
    await page.keyboard.press('ArrowDown');
    await expect(list.getByRole('option', { name: /Testpistol/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('weapon-title')).toHaveText('Testpistol');
    await expect(page.getByText('WEAPON_TESTPISTOL · w_pi_test.ydr')).toBeVisible();
    await expect(page.getByLabel('File', { exact: true })).toHaveValue('w_pi_test_custom');

    // attachments from the game, each with its kind and attach bone
    const attachments = page.getByTestId('attachment-list');
    await expect(attachments.getByRole('listitem')).toHaveCount(2);
    await expect(attachments.getByRole('listitem').filter({ hasText: 'COMPONENT_AT_TEST_SUPP' })).toContainText('Suppressor');
    await expect(attachments.getByRole('listitem').filter({ hasText: 'COMPONENT_AT_TEST_SUPP' })).toContainText('attaches at bone WAPSupp');
    await expect(attachments.getByRole('listitem').filter({ hasText: 'COMPONENT_TEST_CLIP_01' })).toContainText('attaches at bone WAPClip');
    await expect(page.getByText('Choose your model for the weapon.', { exact: true })).toBeVisible();

    // the user's model: read by CodeWalker, shown with what it replaces
    await pick(page, synth.mine);
    await page.getByRole('button', { name: 'Choose the model for Testpistol' }).click();
    const mainRow = page.getByTestId('part-weapon-model');
    await expect(mainRow).toContainText('my_glock.ydr');
    await expect(mainRow).toContainText('3 bones · high · 1 embedded texture');
    await expect(mainRow).toContainText('w_pi_test.ydr + w_pi_test_hi.ydr');
    expect(await calls(page, 'weapon_inspect_file')).toEqual([{ path: synth.mine }]);

    // the checks name what is missing: the suppressor's bone, a texture it only references, a bone of the original
    const checks = page.getByTestId('checks');
    await expect(checks).toContainText(/no bone "WAPSupp".*COMPONENT_AT_TEST_SUPP/);
    await expect(checks).toContainText(/glock_n/);
    await expect(checks).toContainText(/gun_main_bone/);

    // its texture dictionary satisfies the reference; the magazine replaces the clip's model
    await pick(page, synth.mineTextures);
    await page.getByRole('button', { name: 'Choose the textures for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-textures')).toContainText('1 texture');
    await expect(checks).not.toContainText(/glock_n/);
    await pick(page, synth.mag);
    await page.getByRole('button', { name: 'Choose the model for COMPONENT_TEST_CLIP_01' }).click();
    await expect(page.getByTestId('part-COMPONENT_TEST_CLIP_01-model')).toContainText('my_mag.ydr');

    const planned = page.getByTestId('planned-files');
    await expect(planned.locator('tbody tr td:first-child')).toHaveText(['w_pi_test.ydr', 'w_pi_test_hi.ydr', 'w_pi_test.ytd', 'w_pi_test_mag1.ydr']);

    // the pack details gate the build and say which fields are missing
    await page.getByLabel('Author', { exact: true }).fill('');
    await expect(page.getByText('Fill in the pack details: name, author, description.', { exact: true })).toBeVisible();
    await page.getByLabel('Name', { exact: true }).fill('Glock for the test pistol');
    await page.getByLabel('Author', { exact: true }).fill('Tester');
    await page.getByLabel('Description', { exact: true }).fill('A replacement model.');
    await expect(page.getByTestId('build-pack')).toBeEnabled();

    await saveAs(page, 'C:\\out\\w_pi_test_custom.rpf', 'C:\\out\\README.txt');
    await page.getByTestId('build-pack').click();
    await expect(page.getByTestId('build-saved')).toContainText(/Saved w_pi_test_custom\.rpf/, { timeout: 30_000 });

    // what was saved is exactly what CodeWalker read, and it loads the way FiveM would load it
    expect(core.saved).toHaveLength(1);
    expect(core.saved[0]!.path).toBe('C:\\out\\w_pi_test_custom.rpf');
    expect(core.verified).toHaveLength(1);
    expect(core.saved[0]!.bytes.equals(core.verified[0]!)).toBe(true);
    const pack = new Uint8Array(core.saved[0]!.bytes);
    const v = verifyModPack(pack, { fileName: 'w_pi_test_custom.rpf' });
    expect(v.problems).toEqual([]);
    expect(v.simulation.streamingOverrides.map((o) => o.fileName)).toEqual(['w_pi_test.ydr', 'w_pi_test.ytd', 'w_pi_test_hi.ydr', 'w_pi_test_mag1.ydr']);
    const file = join(dir, 'saved.rpf');
    writeFileSync(file, pack);
    const listed = runBridge(bridge!, ['rpf-list', '--in', file]) as { ydrs: Array<{ path: string; ok: boolean; bones: string[] }>; ytds: Array<{ path: string; ok: boolean }> };
    expect(listed.ydrs.map((y) => [y.path, y.ok, y.bones.join(',')])).toEqual([
      ['content/w_pi_test.ydr', true, 'gun_root,WAPClip,gun_muzzle'],
      ['content/w_pi_test_hi.ydr', true, 'gun_root,WAPClip,gun_muzzle'],
      ['content/w_pi_test_mag1.ydr', true, 'root'],
    ]);
    expect(listed.ytds).toEqual([expect.objectContaining({ path: 'content/w_pi_test.ytd', ok: true })]);

    // the README goes where the user says
    await page.getByRole('button', { name: 'Save the README' }).click();
    await expect.poll(() => core.saved.length).toBe(2);
    expect(core.saved[1]!.bytes.toString('utf8')).toContain('Copy w_pi_test_custom.rpf into your FiveM "mods" folder');

    // a change invalidates the result
    await page.getByLabel('Name', { exact: true }).fill('Renamed');
    await expect(page.getByTestId('build-saved')).toHaveCount(0);
  });

  test('picks survive switching screens; wrong or unreadable files are explained in place', async ({ page }) => {
    await installCore(page);
    await openPack(page);
    await scanSynthetic(page);
    await page.getByRole('option', { name: /Testpistol/ }).click();

    // a texture dictionary in the model slot, then a file CodeWalker cannot read
    await pick(page, synth.mineTextures);
    await page.getByRole('button', { name: 'Choose the model for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-model').getByRole('alert')).toHaveText('Choose a model (.ydr) here.');
    await pick(page, broken);
    await page.getByRole('button', { name: 'Choose the model for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-model').getByRole('alert')).not.toBeEmpty();
    await expect(page.getByTestId('part-weapon-model')).toContainText('Not chosen');

    // textures without a model block the build instead of being dropped
    await pick(page, synth.mineTextures);
    await page.getByRole('button', { name: 'Choose the textures for Testpistol' }).click();
    await expect(page.getByTestId('checks')).toContainText('Weapon: choose a model (.ydr)');
    await expect(page.getByText('Choose the missing models first.', { exact: true })).toBeVisible();

    // cancelling the dialog changes nothing
    await page.getByRole('button', { name: 'Choose the model for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-model')).toContainText('Not chosen');

    await pick(page, synth.mine);
    await page.getByRole('button', { name: 'Choose the model for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-model')).toContainText('my_glock.ydr');

    // other screens: the project is out of reach while the pack screen covers it, and the picks are still there after
    await page.locator('body').press('2');
    await expect(page.getByTestId('weapon-pack')).toHaveCount(0);
    await page.locator('body').press('4');
    await expect(page.getByTestId('part-weapon-model')).toContainText('my_glock.ydr');
    await expect(page.getByTestId('part-weapon-textures')).toContainText('my_glock.ytd');

    // remove a part
    await page.getByRole('button', { name: 'Remove the textures for Testpistol' }).click();
    await expect(page.getByTestId('part-weapon-textures')).toContainText('Not chosen');
  });

  test('a folder that is not a game is reported, and a scan can be cancelled', async ({ page }) => {
    await installCore(page);
    await openPack(page);
    const empty = mkdtempSync(join(dir, 'not-a-game-'));
    await pick(page, empty);
    await page.getByRole('button', { name: 'Choose…' }).first().click();
    await expect(page.getByRole('alert').filter({ hasText: /No weapons\.meta/ })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('scan-game')).toBeVisible();

    await page.evaluate(() => (window as any).__scripted.slowScan(4000));
    await page.getByTestId('scan-game').click();
    await expect(page.getByRole('progressbar', { name: 'Scanning the game' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel scan' }).click();
    await expect(page.getByText('Scan cancelled.')).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Scanning the game' })).toHaveCount(0);
    await expect(page.getByTestId('scan-game')).toBeVisible();
    expect(await calls(page, 'cancel_job')).toEqual([{ jobId: expect.stringMatching(/^scan-/) }]);
  });
});

test.describe('weapon pack screen without the bridge', () => {
  test('the desktop app without the bridge points to Settings', async ({ page }) => {
    await installCore(page, { bridge: false });
    await openPack(page);
    await expect(page.getByTestId('weapon-pack-unavailable')).toContainText('The converter bridge is not set up');
    await page.getByRole('button', { name: 'Open Settings' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('the browser build explains that weapon packs need the desktop app', async ({ page }) => {
    await openPack(page);
    await expect(page.getByTestId('weapon-pack-unavailable')).toContainText('Weapon packs need the desktop app');
  });
});
