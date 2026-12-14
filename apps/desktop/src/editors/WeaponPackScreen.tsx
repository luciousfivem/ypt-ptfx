/**
 * Weapon Pack: replace a weapon's model (and its attachments' models) with the user's own .ydr files, as a
 * client-side FiveM mod pack (.rpf).
 *
 *   Game (left)          the user's GTA V folder, scanned by the bridge: every weapon, attachment, model file, bone
 *   Replacement (middle) the user's files for the chosen weapon and its attachments, each shown with the game file
 *                        it will replace
 *   Pack (right)         the planned files, every check, the pack details, build -> CodeWalker check -> save
 *
 * Planning and building run here (browser-safe @vfxforge/skins); the shell only reads files, scans the game and
 * has CodeWalker read the finished pack.
 */
import {
  ArrowRight,
  CircleAlert,
  CircleCheck,
  FileDown,
  FolderOpen,
  Info,
  Package,
  RefreshCw,
  Search,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  planWeaponPack,
  replaceableWeapons,
  weaponAttachments,
  weaponLabel,
  type CatalogWeapon,
  type ModelFiles,
  type SkinNote,
  type WeaponCatalog,
  type WeaponPackPlan,
} from '@vfxforge/skins';
import { Badge, Button, EmptyState, Field, IconButton, NumberField, PanelFrame, Progress, TextField } from '../components/ui';
import { cn } from '../lib/cn';
import {
  buildAndCheck,
  componentKind,
  describeDictionary,
  describeDrawable,
  detailProblems,
  filterWeapons,
  formatBytes,
  retainAttachments,
  selectionFor,
  suggestPackId,
  type Slot,
  type SlotPart,
} from '../lib/weapon-pack';
import type { WeaponPackApi } from '../platform';
import { svc } from '../services/app';
import { toast, useUi } from '../state/ui';
import { useWeaponPack, type SlotOwner } from '../state/weaponPack';

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Lives outside React: a scan keeps running (and stays cancellable) while the user is on another screen. */
let scanController: AbortController | null = null;

export function WeaponPackScreen() {
  const { platform } = svc();
  // re-read the platform's capabilities when a dialog closes (the bridge may just have been set up in Settings)
  useUi((s) => s.dialog);
  const api = platform.weapons;
  if (!api) {
    return (
      <Unavailable title="Weapon packs need the desktop app">
        Reading your game files, your models and checking the finished pack all go through the CodeWalker converter bridge, which only the desktop app can run.
      </Unavailable>
    );
  }
  if (!platform.features.binaryYpt) {
    return (
      <Unavailable title="The converter bridge is not set up" action={<Button variant="primary" size="sm" onClick={() => useUi.getState().openDialog('settings')}>Open Settings</Button>}>
        Weapon packs need the CodeWalker converter bridge (version 0.4.0 or later) to read your game, your models and the finished pack. Set its location under Settings, Tools. Building it is described in docs/YPT_BRIDGE.md.
      </Unavailable>
    );
  }
  return <Workbench api={api} />;
}

function Unavailable({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-8" data-testid="weapon-pack-unavailable">
      <div className="max-w-md space-y-3 text-center">
        <Package className="mx-auto size-8 text-dim" aria-hidden />
        <h2 className="text-[15px] font-semibold text-fg">{title}</h2>
        <p className="text-[12.5px] leading-relaxed text-muted">{children}</p>
        {action}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ data */

async function scanGame(api: WeaponPackApi): Promise<void> {
  const s = useWeaponPack.getState();
  if (!s.gameDir || s.catalogState.kind === 'scanning') return;
  const ctl = new AbortController();
  scanController = ctl;
  s.setCatalogState({ kind: 'scanning' });
  useUi.getState().setJob('weapon-scan', { label: 'Reading weapons from the game', progress: null });
  try {
    const catalog = await api.scanGame(s.gameDir, ctl.signal);
    useWeaponPack.getState().setCatalog(catalog);
    toast('ok', `Found ${count(replaceableWeapons(catalog).length, 'weapon')} with a model.`);
  } catch (e) {
    if (isAbort(e)) {
      useWeaponPack.getState().setCatalogState({ kind: 'idle' });
      toast('info', 'Scan cancelled.');
    } else useWeaponPack.getState().setCatalogState({ kind: 'error', message: messageOf(e) });
  } finally {
    scanController = null;
    useUi.getState().setJob('weapon-scan', null);
  }
}

/** The plan for what is picked now; recomputed only when a pick changes. */
function usePlan(catalog: WeaponCatalog | null, weapon: CatalogWeapon | null) {
  const main = useWeaponPack((s) => s.main);
  const attachments = useWeaponPack((s) => s.attachments);
  return useMemo(() => {
    if (!catalog || !weapon) return { plan: null, incomplete: [] as string[], error: null as string | null };
    const { kept } = retainAttachments(catalog, weapon, attachments);
    const { selection, incomplete } = selectionFor(weapon.name, main, kept);
    if (!selection) return { plan: null, incomplete, error: null };
    try {
      return { plan: planWeaponPack(catalog, selection), incomplete, error: null };
    } catch (e) {
      return { plan: null, incomplete, error: messageOf(e) };
    }
  }, [catalog, weapon, main, attachments]);
}

function Workbench({ api }: { api: WeaponPackApi }) {
  const catalog = useWeaponPack((s) => s.catalog);
  const weaponName = useWeaponPack((s) => s.weapon);
  const weapon = useMemo(() => catalog?.weapons.find((w) => w.name === weaponName) ?? null, [catalog, weaponName]);
  const planned = usePlan(catalog, weapon);

  // the weapon list from the last scan (once per session; a scan of a full install takes minutes)
  useEffect(() => {
    const s = useWeaponPack.getState();
    if (s.cacheChecked || s.catalog) return;
    s.markCacheChecked();
    s.setCatalogState({ kind: 'loading' });
    api.cachedCatalog().then(
      (c) => {
        if (useWeaponPack.getState().catalogState.kind === 'loading') useWeaponPack.getState().setCatalog(c);
      },
      (e) => {
        if (useWeaponPack.getState().catalogState.kind === 'loading') useWeaponPack.getState().setCatalogState({ kind: 'error', message: messageOf(e) });
      },
    );
  }, [api]);

  return (
    <div className="h-full overflow-y-auto lg:overflow-hidden" data-testid="weapon-pack">
      <div className="grid grid-cols-1 lg:h-full lg:grid-cols-[minmax(240px,290px)_minmax(0,1fr)_minmax(300px,370px)]">
        <GamePanel api={api} catalog={catalog} weapon={weapon} />
        <ReplacementPanel api={api} catalog={catalog} weapon={weapon} />
        <PackPanel api={api} weapon={weapon} plan={planned.plan} incomplete={planned.incomplete} planError={planned.error} />
      </div>
    </div>
  );
}

const column = 'max-lg:h-auto max-lg:border-b border-lines';

/* ------------------------------------------------------------------ game */

function GamePanel({ api, catalog, weapon }: { api: WeaponPackApi; catalog: WeaponCatalog | null; weapon: CatalogWeapon | null }) {
  const gameDir = useWeaponPack((s) => s.gameDir);
  const state = useWeaponPack((s) => s.catalogState);
  const scanning = state.kind === 'scanning';

  const choose = async () => {
    try {
      const dir = await api.pickGameFolder();
      if (!dir) return;
      useWeaponPack.getState().setGameDir(dir);
      await scanGame(api);
    } catch (e) {
      toast('error', messageOf(e));
    }
  };

  return (
    <PanelFrame
      title="Game"
      className={cn(column, 'lg:border-r')}
      bodyClassName="flex flex-col max-lg:overflow-visible lg:overflow-hidden"
      actions={catalog && gameDir && !scanning ? <IconButton label="Scan the game again" onClick={() => void scanGame(api)}><RefreshCw className="size-3.5" aria-hidden /></IconButton> : null}
    >
      <div className="shrink-0 space-y-2.5 border-b border-lines p-3">
        <div>
          <p className="text-[11px] text-muted">GTA V folder</p>
          <div className="mt-1 flex items-center gap-1.5">
            <p className={cn('min-w-0 flex-1 truncate font-mono text-[11px]', gameDir ? 'text-fg' : 'text-dim')} title={gameDir || undefined} data-testid="game-dir">
              {gameDir || 'Not chosen'}
            </p>
            <Button size="xs" icon={<FolderOpen className="size-3.5" aria-hidden />} onClick={() => void choose()} disabled={scanning}>
              {gameDir ? 'Change' : 'Choose…'}
            </Button>
          </div>
        </div>

        {scanning && (
          <div className="space-y-1.5" role="status">
            <Progress value={null} label="Scanning the game" />
            <p className="text-[11px] leading-snug text-muted">Reading weapons.meta, weaponcomponents.meta and the model files in every archive. On a full install this takes a few minutes.</p>
            <Button size="xs" variant="ghost" onClick={() => scanController?.abort()}>Cancel scan</Button>
          </div>
        )}
        {state.kind === 'loading' && <p className="text-[11px] text-muted" role="status">Loading the weapon list from the last scan…</p>}
        {!scanning && gameDir && !catalog && state.kind !== 'loading' && (
          <Button variant="primary" size="sm" className="w-full" onClick={() => void scanGame(api)} data-testid="scan-game">Scan game</Button>
        )}
        {state.kind === 'error' && (
          <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-[11.5px] leading-snug text-danger">{state.message}</p>
        )}
        {catalog && <CatalogSummary catalog={catalog} />}
      </div>

      {catalog ? (
        <WeaponList catalog={catalog} selected={weapon} />
      ) : (
        !scanning && (
          <p className="p-3 text-[11.5px] leading-relaxed text-muted">
            Choose the folder that holds GTA5.exe. The weapons, their attachments, the attach bones and which model files exist are read from your own game, so the pack matches your game version. Nothing in the game folder is changed.
          </p>
        )
      )}
    </PanelFrame>
  );
}

function CatalogSummary({ catalog }: { catalog: WeaponCatalog }) {
  const weapons = replaceableWeapons(catalog).length;
  const attachments = catalog.components.filter((c) => c.model && c.files?.ydr).length;
  const notes = [...catalog.warnings, ...catalog.archiveErrors];
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted" data-testid="catalog-summary">
        <Badge tone="accent">{catalog.gen === 'gen9' ? 'Enhanced' : 'Legacy'}</Badge>
        {count(weapons, 'weapon')} · {count(attachments, 'attachment')} with a model
      </p>
      {notes.length > 0 && (
        <details className="text-[11px] text-muted">
          <summary className="cursor-pointer select-none hover:text-fg">{count(notes.length, 'scan note')}</summary>
          <ul className="mt-1 max-h-40 space-y-1 overflow-auto pl-1 text-dim">
            {notes.map((n, i) => (
              <li key={i} className="break-words">{n}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function WeaponList({ catalog, selected }: { catalog: WeaponCatalog; selected: CatalogWeapon | null }) {
  const [query, setQuery] = useState('');
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const all = useMemo(() => replaceableWeapons(catalog).sort((a, b) => weaponLabel(a.name).localeCompare(weaponLabel(b.name))), [catalog]);
  const shown = useMemo(() => filterWeapons(all, query, (w) => weaponLabel(w.name)), [all, query]);
  const optionId = (w: CatalogWeapon) => `${listId}-${w.name}`;

  const pick = (w: CatalogWeapon) => useWeaponPack.getState().setWeapon(w.name, suggestPackId(w.model));

  useEffect(() => {
    if (selected) document.getElementById(optionId(selected))?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const onKey = (e: KeyboardEvent) => {
    if (!shown.length) return;
    const at = selected ? shown.findIndex((w) => w.name === selected.name) : -1;
    let next = -1;
    if (e.key === 'ArrowDown') next = Math.min(shown.length - 1, at + 1);
    else if (e.key === 'ArrowUp') next = at < 0 ? 0 : Math.max(0, at - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = shown.length - 1;
    if (next < 0) return;
    e.preventDefault();
    pick(shown[next]!);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative shrink-0 border-b border-lines p-2">
        <Search className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-dim" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              listRef.current?.focus();
              if (!selected && shown[0]) pick(shown[0]);
            }
          }}
          placeholder="Search weapons"
          aria-label="Search weapons"
          aria-controls={listId}
          className="h-7 w-full rounded-md border border-line bg-panel2 pl-7 pr-2 text-[12px] text-fg outline-none placeholder:text-dim focus:border-accent"
        />
      </div>
      {shown.length === 0 ? (
        <p className="p-3 text-[11.5px] text-muted">{all.length === 0 ? 'The scan found no weapon with a model file.' : `No weapon matches "${query.trim()}".`}</p>
      ) : (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={0}
          aria-label="Weapon to replace"
          aria-activedescendant={selected && shown.some((w) => w.name === selected.name) ? optionId(selected) : undefined}
          onKeyDown={onKey}
          className="min-h-0 flex-1 overflow-auto py-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent max-lg:max-h-80"
          data-testid="weapon-list"
        >
          {shown.map((w) => {
            const active = selected?.name === w.name;
            return (
              <div
                key={w.name}
                id={optionId(w)}
                role="option"
                aria-selected={active}
                onClick={() => pick(w)}
                className={cn('flex cursor-pointer items-baseline justify-between gap-2 border-l-2 px-3 py-1.5', active ? 'border-accent bg-accent/12 text-fg' : 'border-transparent text-muted hover:bg-raised hover:text-fg')}
              >
                <span className="truncate text-[12.5px]">{weaponLabel(w.name)}</span>
                <span className="shrink-0 font-mono text-[10.5px] text-dim">{w.model}</span>
              </div>
            );
          })}
        </div>
      )}
      <p className="shrink-0 border-t border-lines px-3 py-1.5 text-[10.5px] text-dim">{shown.length === all.length ? count(all.length, 'weapon') : `${shown.length} of ${count(all.length, 'weapon')}`}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ replacement */

function ReplacementPanel({ api, catalog, weapon }: { api: WeaponPackApi; catalog: WeaponCatalog | null; weapon: CatalogWeapon | null }) {
  const main = useWeaponPack((s) => s.main);
  const attachments = useWeaponPack((s) => s.attachments);
  const parts = useMemo(() => (catalog && weapon ? weaponAttachments(catalog, weapon) : null), [catalog, weapon]);

  let body: ReactNode;
  if (!catalog) {
    body = (
      <EmptyState icon={<FolderOpen className="size-7" aria-hidden />} title="Scan your game first">
        Choose your GTA V folder on the left. The list of weapons and attachments comes from your own game files.
      </EmptyState>
    );
  } else if (!weapon || !parts) {
    body = (
      <EmptyState icon={<Package className="size-7" aria-hidden />} title="Choose the weapon to replace">
        Pick it in the list on the left. Your model is stored under that weapon's model name, which is how FiveM knows what it replaces.
      </EmptyState>
    );
  } else {
    const skipped = parts.withoutModel.length + parts.unknown.length;
    body = (
      <div className="pb-6">
        <header className="border-b border-lines px-4 py-3">
          <h3 className="text-[16px] font-semibold tracking-tight text-fg" data-testid="weapon-title">{weaponLabel(weapon.name)}</h3>
          <p className="mt-0.5 font-mono text-[11px] text-dim">
            {weapon.name} · {weapon.model}.ydr
          </p>
        </header>

        <section aria-labelledby="wp-main" className="border-b border-lines px-4 py-3">
          <h4 id="wp-main" className="text-[11px] font-semibold uppercase tracking-wider text-muted">Weapon model</h4>
          <SlotEditor api={api} owner={{ kind: 'weapon' }} ownerLabel={weaponLabel(weapon.name)} model={weapon.model} files={weapon.files} slot={main} />
        </section>

        <section aria-labelledby="wp-att" className="px-4 pt-3">
          <h4 id="wp-att" className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Attachments <span className="font-normal normal-case tracking-normal text-dim">· {parts.replaceable.length} with a model</span>
          </h4>
          <p className="mt-1 text-[11.5px] leading-snug text-muted">Optional. Each one replaces the attachment's own model; the game draws it on the weapon at the bone shown.</p>
          {parts.replaceable.length === 0 ? (
            <p className="mt-2 text-[11.5px] text-dim">This weapon has no attachment with a model of its own.</p>
          ) : (
            <ul className="mt-2 divide-y divide-lines rounded-md border border-lines" data-testid="attachment-list">
              {parts.replaceable.map(({ component, bone }) => (
                <li key={component.name} className="px-3 py-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                    <p className="font-mono text-[11.5px] text-fg">{component.name}</p>
                    <Badge>{componentKind(component.type)}</Badge>
                  </div>
                  <p className="mt-0.5 text-[11px] text-dim">
                    attaches at bone <span className="font-mono text-muted">{bone}</span>
                  </p>
                  <SlotEditor api={api} owner={{ kind: 'attachment', component: component.name }} ownerLabel={component.name} model={component.model} files={component.files} slot={attachments[component.name] ?? {}} compact />
                </li>
              ))}
            </ul>
          )}
          {skipped > 0 && (
            <p className="mt-2 text-[11px] leading-snug text-dim">
              {skipped} more component{skipped === 1 ? '' : 's'} of this weapon {skipped === 1 ? 'has' : 'have'} no model of {skipped === 1 ? 'its' : 'their'} own (tints, variants, ammo types) and cannot be replaced with a model.
            </p>
          )}
        </section>
      </div>
    );
  }
  return (
    <PanelFrame title="Replacement" className={column} bodyClassName="max-lg:overflow-visible">
      {body}
    </PanelFrame>
  );
}

interface PartSpec {
  part: SlotPart;
  label: string;
  ext: 'ydr' | 'ytd';
  targets: string[];
  hint: string;
}

/** The rows for one model: the model itself, its close-up version where the game has one, and its textures. */
function SlotEditor({ api, owner, ownerLabel, model, files, slot, compact }: { api: WeaponPackApi; owner: SlotOwner; ownerLabel: string; model: string; files: ModelFiles | null; slot: Slot; compact?: boolean }) {
  const hasHi = !!files?.hiYdr;
  const specs: PartSpec[] = [
    {
      part: 'model',
      label: 'Model',
      ext: 'ydr',
      targets: hasHi && !slot.hiModel ? [`${model}.ydr`, `${model}_hi.ydr`] : [`${model}.ydr`],
      hint: hasHi ? 'Also used as the close-up model unless you choose one.' : '',
    },
  ];
  // attachments keep their extras out of the way until there is a model to go with them
  const extras = !compact || !!slot.model || !!slot.hiModel || !!slot.textures;
  if (hasHi && extras) specs.push({ part: 'hiModel', label: 'Close-up model', ext: 'ydr', targets: [`${model}_hi.ydr`], hint: "Optional. The game's high-detail version of this model, drawn up close." });
  if (extras)
    specs.push({
      part: 'textures',
      label: 'Textures',
      ext: 'ytd',
      targets: [`${model}.ytd`],
      hint: files?.ytd ? "Optional. Only needed when the model's textures are not embedded in it." : 'Optional. The game has no separate texture dictionary for this model; embedding the textures in the model is safer.',
    });
  return (
    <div className={cn('mt-1.5', compact ? 'space-y-0' : 'space-y-0.5')}>
      {specs.map((s) => (
        <PartRow key={s.part} api={api} owner={owner} ownerLabel={ownerLabel} spec={s} slot={slot} />
      ))}
    </div>
  );
}

function PartRow({ api, owner, ownerLabel, spec, slot }: { api: WeaponPackApi; owner: SlotOwner; ownerLabel: string; spec: PartSpec; slot: Slot }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = slot[spec.part];
  const optional = spec.part !== 'model';

  const choose = async () => {
    setError(null);
    try {
      const picked = await svc().platform.pickFiles({
        accept: [`.${spec.ext}`],
        title: `${spec.label} for ${ownerLabel}`,
        filters: [{ name: spec.ext === 'ydr' ? 'Model (.ydr)' : 'Texture dictionary (.ytd)', extensions: [spec.ext] }],
      });
      const path = picked[0];
      if (typeof path !== 'string') return;
      setBusy(true);
      const r = await api.inspectFile(path);
      if (spec.ext === 'ydr' && r.kind !== 'drawable') throw new Error('Choose a model (.ydr) here.');
      if (spec.ext === 'ytd' && r.kind !== 'textureDictionary') throw new Error('Choose a texture dictionary (.ytd) here.');
      useWeaponPack.getState().setPart(owner, spec.part, r.file);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const summary = !file ? null : 'hasSkeleton' in file.info ? describeDrawable(file.info) : describeDictionary(file.info);
  return (
    <div className="grid grid-cols-[96px_minmax(0,1fr)_auto] items-start gap-x-3 py-1.5" data-testid={`part-${owner.kind === 'weapon' ? 'weapon' : owner.component}-${spec.part}`}>
      <p className="pt-0.5 text-[12px] text-fg">
        {spec.label}
        {optional && <span className="block text-[10.5px] text-dim">optional</span>}
      </p>
      <div className="min-w-0">
        {file ? (
          <>
            <p className="truncate text-[12px] font-medium text-fg" title={file.name}>{file.name}</p>
            <p className="text-[11px] text-muted">
              {summary} · {formatBytes(file.bytes.length)}
            </p>
          </>
        ) : (
          <p className="pt-0.5 text-[12px] text-dim">Not chosen</p>
        )}
        <p className="mt-0.5 break-words font-mono text-[10.5px] text-dim">
          <ArrowRight className="mr-1 inline size-3 align-[-2px]" aria-label="replaces" />
          {spec.targets.join(' + ')}
        </p>
        {!file && spec.hint && <p className="mt-0.5 text-[10.5px] leading-snug text-dim">{spec.hint}</p>}
        {error && (
          <p role="alert" className="mt-1 text-[11px] leading-snug text-danger">
            {error}
          </p>
        )}
      </div>
      <div className="flex items-center gap-0.5">
        <Button size="xs" loading={busy} onClick={() => void choose()} aria-label={`${file ? 'Change' : 'Choose'} the ${spec.label.toLowerCase()} for ${ownerLabel}`}>
          {busy ? 'Reading…' : file ? 'Change' : 'Choose…'}
        </Button>
        {file && !busy && (
          <IconButton label={`Remove the ${spec.label.toLowerCase()} for ${ownerLabel}`} onClick={() => useWeaponPack.getState().setPart(owner, spec.part, undefined)}>
            <X className="size-3.5" aria-hidden />
          </IconButton>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ pack */

const LEVEL_ORDER: Record<SkinNote['level'], number> = { error: 0, warning: 1, info: 2 };
const DETAIL_LABEL = { id: 'file name', name: 'name', author: 'author', description: 'description', versionMajor: 'version', versionMinor: 'version' } as const;

function PackPanel({ api, weapon, plan, incomplete, planError }: { api: WeaponPackApi; weapon: CatalogWeapon | null; plan: WeaponPackPlan | null; incomplete: string[]; planError: string | null }) {
  const details = useWeaponPack((s) => s.details);
  const build = useWeaponPack((s) => s.build);
  const problems = detailProblems(details);
  const working = build.kind === 'working';
  const savedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (build.kind === 'saved') savedRef.current?.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [build.kind]);

  const blockedBy = !weapon
    ? 'Choose the weapon to replace.'
    : planError
      ? planError
      : !plan
        ? incomplete.length
          ? 'Choose the missing models first.'
          : 'Choose your model for the weapon.'
        : incomplete.length || plan.blocking.length
          ? 'Fix the errors in the checks first.'
          : Object.keys(problems).length
            ? `Fill in the pack details: ${(Object.keys(problems) as Array<keyof typeof problems>).map((k) => DETAIL_LABEL[k]).join(', ')}.`
            : null;

  const run = async () => {
    if (!plan || blockedBy) return;
    const set = useWeaponPack.getState().setBuild;
    set({ kind: 'working', stage: 'building' });
    try {
      const result = await buildAndCheck(plan, details, (bytes) => api.readPack(bytes), (stage) => set({ kind: 'working', stage }));
      set({ kind: 'working', stage: 'saving' });
      const saved = await svc().platform.saveFile(result.pack.fileName, result.pack.bytes, 'application/octet-stream');
      if (saved === 'cancelled') {
        set({ kind: 'idle' });
        toast('info', 'The pack was built and checked but not saved.');
        return;
      }
      set({ kind: 'saved', result });
    } catch (e) {
      set({ kind: 'failed', message: messageOf(e) });
    }
  };

  const saveReadme = async () => {
    if (build.kind !== 'saved') return;
    try {
      await svc().platform.saveFile('README.txt', new TextEncoder().encode(build.result.readme), 'text/plain');
    } catch (e) {
      toast('error', messageOf(e));
    }
  };

  const stageLabel = build.kind === 'working' ? { building: 'Building the pack…', codewalker: 'CodeWalker is reading the pack…', saving: 'Saving…' }[build.stage] : null;

  return (
    <PanelFrame title="Pack" className={cn(column, 'lg:border-l')} bodyClassName="max-lg:overflow-visible">
      <section aria-labelledby="wp-files" className="border-b border-lines px-3 py-3">
        <h4 id="wp-files" className="text-[11px] font-semibold uppercase tracking-wider text-muted">Files in the pack</h4>
        {plan ? (
          <table className="mt-1.5 w-full table-fixed text-[11px]" data-testid="planned-files">
            <thead className="sr-only">
              <tr>
                <th>Game file replaced</th>
                <th>Your file</th>
              </tr>
            </thead>
            <tbody>
              {plan.planned.map((p) => (
                <tr key={p.target} className="align-top">
                  <td className="w-1/2 truncate py-0.5 pr-2 font-mono text-fg" title={p.role}>{p.target}</td>
                  <td className="truncate py-0.5 text-muted" title={p.from}>{p.from}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="mt-1 text-[11.5px] text-dim">Nothing yet: choose your model for the weapon.</p>
        )}
      </section>

      <section aria-labelledby="wp-checks" className="border-b border-lines px-3 py-3">
        <h4 id="wp-checks" className="text-[11px] font-semibold uppercase tracking-wider text-muted">Checks</h4>
        <Checks plan={plan} incomplete={incomplete} planError={planError} />
      </section>

      <section aria-labelledby="wp-details" className="space-y-1.5 border-b border-lines px-3 py-3">
        <h4 id="wp-details" className="pb-0.5 text-[11px] font-semibold uppercase tracking-wider text-muted">Pack details</h4>
        <DetailField label="File" problem={details.id ? problems.id : undefined} hint={details.id && !problems.id ? `${details.id}.rpf` : 'The pack is saved as this name with .rpf.'}>
          <TextField mono value={details.id} maxLength={48} placeholder="my_pistol" invalid={!!problems.id && details.id !== ''} onChange={(v) => useWeaponPack.getState().patchDetails({ id: v.toLowerCase() })} />
        </DetailField>
        <DetailField label="Name" problem={details.name ? problems.name : undefined}>
          <TextField value={details.name} maxLength={128} placeholder="Shown in FiveM's mod list" onChange={(v) => useWeaponPack.getState().patchDetails({ name: v })} />
        </DetailField>
        <DetailField label="Author" problem={details.author ? problems.author : undefined}>
          <TextField value={details.author} maxLength={128} onChange={(v) => useWeaponPack.getState().patchDetails({ author: v })} />
        </DetailField>
        <DetailField label="Description" problem={details.description ? problems.description : undefined}>
          <TextField value={details.description} maxLength={512} onChange={(v) => useWeaponPack.getState().patchDetails({ description: v })} />
        </DetailField>
        <DetailField label="Version" problem={problems.versionMajor}>
          <div className="flex items-center gap-1">
            <NumberField ariaLabel="Major version" value={details.versionMajor} min={0} max={9999} precision={0} onChange={(v) => useWeaponPack.getState().patchDetails({ versionMajor: v })} />
            <span className="text-dim" aria-hidden>.</span>
            <NumberField ariaLabel="Minor version" value={details.versionMinor} min={0} max={9999} precision={0} onChange={(v) => useWeaponPack.getState().patchDetails({ versionMinor: v })} />
          </div>
        </DetailField>
      </section>

      <section className="space-y-2 px-3 py-3" aria-live="polite">
        <Button variant="primary" size="md" className="w-full" icon={<FileDown className="size-4" aria-hidden />} loading={working} disabled={!!blockedBy} aria-describedby={blockedBy && !working ? 'wp-build-reason' : undefined} onClick={() => void run()} data-testid="build-pack">
          {working ? stageLabel : 'Build and save .rpf'}
        </Button>
        {blockedBy && !working && (
          <p id="wp-build-reason" className="text-center text-[11px] text-dim">
            {blockedBy}
          </p>
        )}
        {build.kind === 'failed' && (
          <p role="alert" className="whitespace-pre-line rounded-md border border-danger/40 bg-danger/10 px-2.5 py-2 text-[11.5px] leading-snug text-danger" data-testid="build-error">
            {build.message}
          </p>
        )}
        {build.kind === 'saved' && (
          <div ref={savedRef} className="space-y-2 rounded-md border border-ok/30 bg-ok/10 px-3 py-2.5 text-[11.5px] leading-snug" data-testid="build-saved">
            <p className="flex items-center gap-1.5 font-medium text-ok">
              <CircleCheck className="size-4" aria-hidden />
              Saved {build.result.pack.fileName} ({formatBytes(build.result.pack.bytes.length)})
            </p>
            <ol className="list-decimal space-y-0.5 pl-4 text-fg">
              <li>Close FiveM.</li>
              <li>
                Copy the file into (create <span className="font-mono text-[10.5px]">mods</span> if it is missing):
                <code className="mt-0.5 block break-all font-mono text-[10.5px] text-muted">%localappdata%\FiveM\FiveM.app\mods\</code>
              </li>
              <li>Join a server. Mod packs load only where the server allows them (sv_pureLevel 0, the default).</li>
            </ol>
            <p className="text-[11px] text-muted">Checked here: the archive, the rules FiveM applies to assembly.xml, and CodeWalker reading every file in it. Not checked: how it looks in game.</p>
            <Button size="xs" onClick={() => void saveReadme()}>Save the README</Button>
          </div>
        )}
      </section>
    </PanelFrame>
  );
}

function DetailField({ label, problem, hint, children }: { label: string; problem?: string; hint?: string; children: ReactNode }) {
  return (
    <Field label={label} hint={problem ? <span className="text-danger">{problem}</span> : hint}>
      {children}
    </Field>
  );
}

function Checks({ plan, incomplete, planError }: { plan: WeaponPackPlan | null; incomplete: string[]; planError: string | null }) {
  const notes: SkinNote[] = [
    ...(planError ? [{ level: 'error' as const, confidence: 'verified' as const, subject: 'pack', message: planError }] : []),
    ...incomplete.map((m) => ({ level: 'error' as const, confidence: 'verified' as const, subject: 'choice', message: m })),
    ...(plan?.notes ?? []),
  ].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  if (!notes.length) {
    return <p className="mt-1 text-[11.5px] text-dim">{plan ? 'No problems found.' : 'They appear when your model is chosen.'}</p>;
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const n of notes) counts[n.level]++;
  return (
    <>
      <p className="mt-1 text-[11px] text-muted" data-testid="check-counts">
        {counts.error} error{counts.error === 1 ? '' : 's'} · {counts.warning} warning{counts.warning === 1 ? '' : 's'} · {counts.info} note{counts.info === 1 ? '' : 's'}
      </p>
      <ul className="mt-1.5 space-y-1.5" data-testid="checks">
        {notes.map((n, i) => {
          const Icon = n.level === 'error' ? CircleAlert : n.level === 'warning' ? TriangleAlert : Info;
          return (
            <li key={i} className="flex gap-2 text-[11.5px] leading-snug">
              <Icon className={cn('mt-px size-3.5 shrink-0', n.level === 'error' ? 'text-danger' : n.level === 'warning' ? 'text-warn' : 'text-dim')} aria-label={n.level} />
              <div className="min-w-0">
                <span className="break-words text-fg">
                  <span className="font-mono text-[10.5px] text-muted">{n.subject}</span> {n.message}
                </span>
                {n.confidence !== 'verified' && (
                  <Badge className="ml-1.5 align-middle" tone="neutral">
                    {n.confidence}
                  </Badge>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
