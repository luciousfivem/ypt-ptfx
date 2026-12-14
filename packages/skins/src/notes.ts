/** One finding in a skin build report. `confidence` follows the project's convention (see docs/STATUS.md). */
export interface SkinNote {
  level: 'info' | 'warning' | 'error';
  /** verified: checked by code or a real tool here · inferred: follows from source/format knowledge · unverified: not checkable offline. */
  confidence: 'verified' | 'inferred' | 'unverified';
  /** What the note is about (a texture, a file, the pack). */
  subject: string;
  message: string;
}

export function formatNote(n: SkinNote): string {
  return `[${n.level}${n.confidence === 'verified' ? '' : `, ${n.confidence}`}] ${n.subject}: ${n.message}`;
}
