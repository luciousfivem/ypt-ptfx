import type { WeaponCatalog } from '@vfxforge/skins';
import { create } from 'zustand';
import type { BuiltWeaponPack, PackDetails, Slot, SlotPart } from '../lib/weapon-pack';

const GAME_DIR_KEY = 'vfxforge.weaponPack.gameDir';
const AUTHOR_KEY = 'vfxforge.weaponPack.author';

const read = (key: string) => {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: remembered for this session only */
  }
};

export type CatalogState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'scanning' } | { kind: 'error'; message: string };

export type BuildState =
  | { kind: 'idle' }
  | { kind: 'working'; stage: 'building' | 'codewalker' | 'saving' }
  | { kind: 'saved'; result: BuiltWeaponPack }
  | { kind: 'failed'; message: string };

/** Which model a slot belongs to: the weapon itself, or one of its attachments (component name). */
export type SlotOwner = { kind: 'weapon' } | { kind: 'attachment'; component: string };

interface WeaponPackState {
  gameDir: string;
  catalog: WeaponCatalog | null;
  catalogState: CatalogState;
  /** Whether the cached catalog was asked for already (once per session). */
  cacheChecked: boolean;
  weapon: string | null;
  /** The weapon's model; it stays when another weapon is chosen (the same model can be aimed at any weapon). */
  main: Slot;
  /**
   * Attachment picks by component name. Picks for components the chosen weapon does not have are kept (switching
   * back restores them) but never go into its pack: `retainAttachments` filters them.
   */
  attachments: Record<string, Slot>;
  details: PackDetails;
  /** The id follows the weapon until the user types one. */
  idTouched: boolean;
  build: BuildState;
  setGameDir: (dir: string) => void;
  setCatalog: (catalog: WeaponCatalog | null, state?: CatalogState) => void;
  setCatalogState: (s: CatalogState) => void;
  markCacheChecked: () => void;
  setWeapon: (name: string | null, suggestedId: string | null) => void;
  setPart: (owner: SlotOwner, part: SlotPart, value: Slot[SlotPart] | undefined) => void;
  patchDetails: (p: Partial<PackDetails>, byUser?: boolean) => void;
  setBuild: (b: BuildState) => void;
}

export const useWeaponPack = create<WeaponPackState>((set, get) => ({
  gameDir: read(GAME_DIR_KEY),
  catalog: null,
  catalogState: { kind: 'idle' },
  cacheChecked: false,
  weapon: null,
  main: {},
  attachments: {},
  details: { id: '', name: '', author: read(AUTHOR_KEY), description: '', versionMajor: 1, versionMinor: 0 },
  idTouched: false,
  build: { kind: 'idle' },
  setGameDir: (gameDir) => {
    write(GAME_DIR_KEY, gameDir);
    set({ gameDir });
  },
  setCatalog: (catalog, catalogState = { kind: 'idle' }) => {
    // a new scan can drop the chosen weapon (another game folder); a choice it does not know is cleared
    const keep = catalog && get().weapon && catalog.weapons.some((w) => w.name === get().weapon);
    set({ catalog, catalogState, build: { kind: 'idle' }, ...(keep ? {} : { weapon: null }) });
  },
  setCatalogState: (catalogState) => set({ catalogState }),
  markCacheChecked: () => set({ cacheChecked: true }),
  setWeapon: (weapon, suggestedId) => {
    const s = get();
    const details = !s.idTouched && suggestedId ? { ...s.details, id: suggestedId } : s.details;
    set({ weapon, details, build: { kind: 'idle' } });
  },
  setPart: (owner, part, value) => {
    const s = get();
    const apply = (slot: Slot): Slot => {
      const next = { ...slot } as Record<SlotPart, unknown>;
      if (value === undefined) delete next[part];
      else next[part] = value;
      return next as Slot;
    };
    if (owner.kind === 'weapon') set({ main: apply(s.main), build: { kind: 'idle' } });
    else set({ attachments: { ...s.attachments, [owner.component]: apply(s.attachments[owner.component] ?? {}) }, build: { kind: 'idle' } });
  },
  patchDetails: (p, byUser = true) => {
    if (p.author !== undefined) write(AUTHOR_KEY, p.author);
    set({ details: { ...get().details, ...p }, idTouched: get().idTouched || (byUser && p.id !== undefined), build: { kind: 'idle' } });
  },
  setBuild: (build) => set({ build }),
}));
