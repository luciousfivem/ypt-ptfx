/**
 * CodeWalker's reading of a finished pack (the bridge's `rpf-list` reply), checked against what was built.
 * Browser-safe: the desktop app gets the same reply through the shell and runs the same check as the CLI.
 */
import { z } from 'zod';
import type { BuiltModPack } from './pack';

const text = z.string().max(4000);

export const RpfListingSchema = z.object({
  ok: z.boolean(),
  encryption: z.string().max(32),
  entryCount: z.number().int().nonnegative(),
  entries: z.array(z.object({ path: text, kind: z.string().max(32), sha256: z.string().max(64).nullable().optional() }).loose()).max(100_000),
  ytds: z.array(z.object({ path: text, ok: z.boolean(), error: text.optional() }).loose()).max(100_000),
  /** Bridge 0.4.0+: older bridges send no `ydrs`. */
  ydrs: z.array(z.object({ path: text, ok: z.boolean(), error: text.optional(), bones: z.array(text).max(4096) }).loose()).max(100_000).optional(),
  errors: z.array(text).max(10_000),
});
export type RpfListing = z.infer<typeof RpfListingSchema>;

/**
 * Problems CodeWalker's independent reader finds in `pack`; empty when it reads the archive as built.
 * `assemblySha256` is the lower-case hex SHA-256 of `pack.assemblyXml` (hashing is left to the caller so this stays
 * synchronous and dependency-free in both Node and the browser).
 */
export function codewalkerListingProblems(reply: unknown, pack: Pick<BuiltModPack, 'simulation'>, assemblySha256: string): string[] {
  const parsed = RpfListingSchema.safeParse(reply);
  if (!parsed.success) return ['the converter bridge replied in an unexpected format (rebuild tools/ypt-bridge)'];
  const r = parsed.data;
  const problems = [...r.errors];
  if (r.encryption !== 'OPEN') problems.push(`CodeWalker sees encryption ${r.encryption}, expected OPEN`);
  const assembly = r.entries.find((e) => e.path === 'assembly.xml');
  if (!assembly) problems.push('CodeWalker does not see assembly.xml');
  else if (assembly.sha256 !== assemblySha256) problems.push('CodeWalker extracted a different assembly.xml');
  for (const o of pack.simulation.streamingOverrides) {
    const isModel = o.fileName.toLowerCase().endsWith('.ydr');
    const list = isModel ? r.ydrs : r.ytds;
    if (isModel && !list) {
      problems.push('this converter bridge cannot load models from an archive (it needs version 0.4.0 or later)');
      continue;
    }
    const found = list?.find((x) => x.path === o.file);
    if (!found) problems.push(`CodeWalker does not see ${o.file}`);
    else if (!found.ok) problems.push(`CodeWalker could not load ${o.file}: ${found.error ?? (isModel ? 'no models' : 'no textures')}`);
  }
  return problems;
}
