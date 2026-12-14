/**
 * Runs the CodeWalker bridge (tools/ypt-bridge) as a separate process. Node-only.
 * Protocol: one JSON object on the last line of stdout; `ok:false` carries `code` and `error`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_BRIDGE_VERSION = '0.3.0';
/** ydr-info, ytd-info, game-weapons (weapon packs). */
export const MIN_WEAPON_BRIDGE_VERSION = '0.4.0';

export interface BridgeConfig {
  dll: string;
  dotnet: string;
  timeoutMs: number;
}

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BRIDGE_DLL = resolve(here, '../../../../tools/ypt-bridge/out/vfxforge-ypt-bridge.dll');

/**
 * Finds the bridge: explicit option, then VFXFORGE_BRIDGE_DLL, then the repository's default build folder.
 * Returns the reason when it is not usable, so callers can explain instead of failing later.
 */
export function resolveBridge(opts: { dll?: string; dotnet?: string; timeoutMs?: number } = {}): BridgeConfig | { missing: string } {
  const dll = opts.dll ?? process.env.VFXFORGE_BRIDGE_DLL ?? DEFAULT_BRIDGE_DLL;
  const dotnet = opts.dotnet ?? process.env.VFXFORGE_DOTNET ?? 'dotnet';
  if (!isAbsolute(dll) || !existsSync(dll)) {
    return { missing: `The CodeWalker bridge was not found at ${dll}. Build it as described in docs/YPT_BRIDGE.md, or pass --bridge <path to vfxforge-ypt-bridge.dll>.` };
  }
  const probe = spawnSync(dotnet, ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    return { missing: `"${dotnet}" (the .NET runtime) could not be started. Install .NET 8 or set VFXFORGE_DOTNET.` };
  }
  return { dll, dotnet, timeoutMs: opts.timeoutMs ?? 180_000 };
}

export function runBridge(cfg: BridgeConfig, args: string[]): Record<string, unknown> {
  const r = spawnSync(cfg.dotnet, [cfg.dll, ...args], {
    encoding: 'utf8',
    timeout: cfg.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
  });
  if (r.error) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    throw new BridgeError(timedOut ? 'timeout' : 'spawn_failed', timedOut ? `The converter did not finish within ${cfg.timeoutMs / 1000} s.` : r.error.message);
  }
  const line = (r.stdout ?? '')
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  if (!line) {
    throw new BridgeError('no_reply', `The converter stopped without answering (exit ${r.status}). ${(r.stderr ?? '').split('\n').slice(-3).join(' ').trim()}`);
  }
  let reply: Record<string, unknown>;
  try {
    reply = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new BridgeError('bad_reply', 'The converter printed something that is not JSON.');
  }
  if (reply.ok !== true && typeof reply.code === 'string') {
    if (reply.code === 'unknown_command') {
      throw new BridgeError('bridge_too_old', `This converter bridge is too old for this command (weapon skins need ${MIN_BRIDGE_VERSION}+, weapon packs ${MIN_WEAPON_BRIDGE_VERSION}+). Rebuild tools/ypt-bridge.`);
    }
    throw new BridgeError(reply.code, String(reply.error ?? 'conversion failed'));
  }
  return reply;
}

export function bridgeVersion(cfg: BridgeConfig): { version: string; codewalkerCore: string } {
  const v = runBridge(cfg, ['version']);
  const version = String(v.version ?? '0.0.0');
  if (compareVersions(version, MIN_BRIDGE_VERSION) < 0) {
    throw new BridgeError('bridge_too_old', `The converter bridge is ${version}; weapon skins need ${MIN_BRIDGE_VERSION} or later. Rebuild tools/ypt-bridge.`);
  }
  return { version, codewalkerCore: String(v.codewalkerCore ?? 'unknown') };
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}
