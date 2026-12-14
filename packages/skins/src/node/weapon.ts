/** Bridge calls for weapon packs (Node). The replies are validated with the same schemas the desktop app uses. */
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  DrawableInfoSchema,
  TextureDictionaryInfoSchema,
  parseWeaponCatalog,
  type DrawableInfo,
  type TextureDictionaryInfo,
  type WeaponCatalog,
} from '../weapon';
import { BridgeError, runBridge, type BridgeConfig } from './bridge';

function validated<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { message: string } } }, reply: unknown, what: string): T {
  const r = schema.safeParse(reply);
  if (!r.success) throw new BridgeError('bad_reply', `The converter's description of ${what} was not in the expected form: ${r.error.message}`);
  return r.data;
}

export function drawableInfo(bridge: BridgeConfig, ydrPath: string): DrawableInfo {
  return validated(DrawableInfoSchema, runBridge(bridge, ['ydr-info', '--in', ydrPath]), ydrPath);
}

export function textureDictionaryInfo(bridge: BridgeConfig, ytdPath: string): TextureDictionaryInfo {
  return validated(TextureDictionaryInfoSchema, runBridge(bridge, ['ytd-info', '--in', ytdPath]), ytdPath);
}

/**
 * Reads the weapons of the GTA V installation in `gameDir` (needs the game's own executable for the archive keys).
 * The catalog is written to `outJson` and returned validated. A full scan takes a while: the default timeout is 10 min.
 * `testOnlyNoKeys` is for the test-suite's folder of unencrypted archives.
 */
export function scanGameWeapons(
  bridge: BridgeConfig,
  gameDir: string,
  outJson: string,
  opts: { gen?: 'auto' | 'legacy' | 'gen9'; testOnlyNoKeys?: boolean } = {},
): { catalog: WeaponCatalog; reply: Record<string, unknown> } {
  if (!isAbsolute(gameDir) || !isAbsolute(outJson)) throw new BridgeError('bad_argument', 'game folder and output must be absolute paths');
  const args = ['game-weapons', '--game', gameDir, '--out', outJson, '--gen', opts.gen ?? 'auto'];
  if (opts.testOnlyNoKeys) args.push('--no-keys', 'yes');
  const reply = runBridge({ ...bridge, timeoutMs: Math.max(bridge.timeoutMs, 600_000) }, args);
  const catalog = parseWeaponCatalog(JSON.parse(readFileSync(outJson, 'utf8')) as unknown);
  return { catalog, reply };
}
