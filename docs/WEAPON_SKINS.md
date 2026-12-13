# Weapon skins and models (client-side FiveM mod packs)

The toolkit builds a **client-side FiveM mod pack**: one `.rpf` file that a player drops into their FiveM `mods`
folder. Only that player sees it. It does this two ways:

* **Weapon models** ([below](#weapon-models)): pick your own `.ydr` model, and the attachment models that go with it,
  and choose which of the game's weapons and attachments they replace. The weapon list comes from your own game files.
  Desktop app (**Weapon Pack** screen) or `pnpm skins weapon`.
* **Texture skins**: repaint the textures of a weapon's existing `.ytd` dictionary (`pnpm skins build`). Optionally also
  as a **server resource** (`stream/`), which everyone on that server sees.

Both end in the same pack format, are checked the same way (FiveM loader simulation + CodeWalker reading the finished
archive) and have the same limits ([`sv_pureLevel`](#what-fivem-actually-does-with-a-mods-folder-rpf), no in-game test).

```
donor .ytd (from your game files)      your art (PNG / DDS)
          │ skins inspect                    │
          ▼                                  │
  CodeWalker XML + DDS + PNG templates ──► paint over the PNG
          │ skins build (skin.json)
          ▼
  replace textures (resize, DXT1/DXT5/A8R8G8B8) ─► CodeWalker builds the .ytd and reads it back (pixels compared)
          ▼
  <id>.rpf  =  assembly.xml + content/<asset>.ytd   (OPEN RPF7, written by packages/rpf)
          ▼
  FiveM loader simulation + CodeWalker reads the archive ─► only then are files written
```

## What FiveM actually does with a mods-folder `.rpf`

Read from FiveM's own source (citizenfx/fivem, `citizen-mod-loader-five` and `vfs-core`, commit `385332334a38`, 2026-12-10),
not from forum posts:

* Every `*.rpf` in `FiveM.app/mods/` is opened as an **RPF7 whose table of contents is unencrypted**: encryption
  `OPEN` (what OpenIV/CodeWalker write for mods) or `CFXP` (signed by Cfx.re). Rockstar's AES/NG archives are refused.
* It must contain an **`assembly.xml`** (an OpenIV-style package manifest) with `<package target="Five" id="{GUID}">`,
  `<metadata>` (`name`, `version/major`, `version/minor`, `author/displayName`, `description`) and `<content>`. FiveM's
  parser dereferences these **without null checks**: a missing element or empty text is a crash, not an error message.
  The toolkit always writes all of them and refuses empty values.
* An `<add source="x.ytd">x.ytd</add>` nested in **two or more** `<archive>` elements, whose target has no `/`, makes
  FiveM register `content/x.ytd` as a **streaming replacement**. The game asset it replaces is the **base name of the
  source file** (`x`), so file names must be exact GTA asset names.
* **`sv_pureLevel`** (the server's choice; default 0): at **0** unsigned packs load; at **1** FiveM opens mod archives
  only if they are `CFXP`-signed, so an unsigned pack is refused; at **2** the mods folder is not read at all. Nothing
  can or should get around this — the toolkit tells you instead (`skins verify --pure-level 1`).

`packages/skins/src/loader.ts` re-enacts these decisions line by line (with references) and every build is checked
against it. It found one oddity worth knowing: FiveM's `x64?.rpf` file-override branch can never match a real archive
name (it tests `find(".rpf") == 3` on an 8-character string), so such overrides are ignored; weapon skins do not use it.

## Weapon models

```
your GTA V folder ──► scan (bridge game-weapons, CodeWalker RpfManager): weapons*.meta, weaponcomponents*.meta,
                      which .ydr/.ytd files exist, the original model's bones          ──► weapon list (cached)
your .ydr (+ optional close-up .ydr, .ytd) ──► CodeWalker reads each one: bones, LODs, embedded / referenced textures
choose the weapon (and attachments)        ──► plan: file names = the game assets they replace + every check below
build ──► FiveM loader simulation ──► CodeWalker reads the finished archive and loads every model in it ──► save
```

### Desktop: the Weapon Pack screen

Toolbar → **Weapon Pack** (or key `4`). It needs the converter bridge **0.4.0+** (Settings → Tools).

1. **Game** — choose the folder that holds `GTA5.exe` (Legacy) or `GTA5_Enhanced.exe`. The scan reads every archive
   (a few minutes on a full install; it can be cancelled) and nothing in the folder is changed. Your OpenIV-style
   `mods/` folder inside the game folder is skipped. The list is kept for the next session.
2. **Pick the weapon** your model replaces (searchable; arrow keys work). Only weapons with a model file are listed.
3. **Replacement** — for the weapon and for any of its attachments that have a model of their own (magazines,
   suppressors, scopes, …), choose:
   * **Model** (`.ydr`, required) — written as `<model>.ydr`, and also as `<model>_hi.ydr` when the game has a close-up
     model and you did not choose one;
   * **Close-up model** (optional, only where the game has `<model>_hi.ydr`);
   * **Textures** (`.ytd`, optional) — only needed for textures your model references but does not embed.
   Each row shows the game file it replaces; each attachment shows the bone it is attached at.
4. **Pack** — the files in the pack, every check, and the pack details (file name, name, author, description,
   version). **Build and save .rpf** builds, has CodeWalker read the result, and only then asks where to save it.
   **Save the README** writes the install notes.

Your picks stay while you switch screens. Picks for attachments of another weapon are kept aside and never go into
this weapon's pack.

### Command line

```bash
pnpm skins game "C:\Program Files\Rockstar Games\Grand Theft Auto V" --out weapons.json   # scan (minutes)
pnpm skins weapons weapons.json                     # weapon · model · close-up model · attachment count
pnpm skins weapons weapons.json WEAPON_PISTOL       # its target files, original bones, attachments + bones
pnpm skins init-weapon weapon.json                  # project template
pnpm skins weapon weapon.json                       # -> dist/<id>/<id>.rpf, README.txt, report.json
pnpm skins verify dist/<id>/<id>.rpf                # also loads every model with CodeWalker
```

```json
{
  "id": "my_pistol",
  "name": "My Pistol",
  "author": "You",
  "description": "A new model for the pistol.",
  "version": "1.0",
  "catalog": "weapons.json",
  "weapon": "WEAPON_PISTOL",
  "main": { "model": "models/my_pistol.ydr", "hiModel": "models/my_pistol_hi.ydr", "textures": "models/my_pistol.ytd" },
  "attachments": { "COMPONENT_AT_PI_SUPP_02": { "model": "models/my_suppressor.ydr" } }
}
```

`hiModel`, `textures` and `attachments` are optional. Every file is copied to a private folder first and CodeWalker
describes that copy, so what was checked is exactly what is packed (the desktop app does the same).

### What the checks cover

Errors block the build; warnings and notes are shown with their confidence.

| Check | Level |
|---|---|
| The file is a drawable (RSC7 version 165 Legacy, 159/154 Enhanced) for the scanned game's generation | error |
| Every file is under 16 MiB (FiveM reads mod archive entries with a 24-bit size, `VFSRagePackfile7.cpp`) | error |
| Attachments belong to the chosen weapon and have a model of their own; no two choices write the same file | error |
| A high-detail model, or textures, chosen without a model (they would be unused) | error |
| Your model has the bones the weapon attaches its components to (`AttachBone` from weapons.meta), by name | warning |
| Your model has a skeleton at all | warning |
| Every texture the model's shaders reference is embedded in it or in the dictionary you added | warning, unverified |
| The model is shared with other weapons in your game (they will change too) | warning |
| The game has no `<model>.ytd` / `<model>_hi.ydr` for what you added | warning |
| Bones of the original model that yours lacks (effects may use them) | note |
| The file is new in game build 2545 (FiveM ignores it on older builds) | note |

### What is and is not verified about the model side

* **Verified here:** file naming (FiveM replaces the asset whose name equals the file's base name), the loader rules,
  that CodeWalker loads every model and dictionary in the finished pack (the tests also compare the bones it reads back), the
  16 MiB limit (FiveM source), the build-2545 list (copied from FiveM's `g_blockedNames2372`), and the whole desktop
  flow in a browser against the real bridge (`apps/desktop/e2e/weapon-pack.spec.ts`).
* **`_hi` models:** FiveM's own lists name weapon files `<model>_hi.ydr` (e.g. `w_ar_heavyrifleh_hi.ydr`), and
  CodeWalker's weapon loader (`World/Weapon.cs`) loads `<model>_hi` first. `+hi.ytd` appears in FiveM's lists for
  vehicles (`zeno+hi.ytd`), not weapons; whether a weapon has one is read from your game by the scan.
* **Inferred, not verified:** the layout of weapons.meta / weaponcomponents.meta. The parser follows CodeWalker's
  element names (`CWeaponInfoBlob`, `CWeaponInfo`, `AttachPoints`, `AttachBone`, `Components`,
  `CWeaponComponentInfoBlob`, `Model`, `Name`); it has been run on a synthetic game written by CodeWalker, **not on a
  real GTA V installation**. If a real scan lists fewer weapons than you expect, the scan notes say which files failed.
* **Not tested here:** reading the real game's encrypted archives (the scan uses CodeWalker's key loading from your
  `GTA5.exe`; the tests use unencrypted archives), how the model looks and animates in game, first-person use.

## Quick start (texture skins)

Requirements: Node 22 + `pnpm install`, and for anything that reads or rebuilds `.ytd` files the CodeWalker bridge
(.NET 8 + your own CodeWalker checkout, [`YPT_BRIDGE.md`](YPT_BRIDGE.md); version **0.3.0+**). Packing finished
`.ytd` files works without it.

```bash
pnpm skins init skin.json                                  # project template
# extract the weapon's .ytd from your game with CodeWalker or OpenIV, e.g. w_pi_pistol.ytd, into donors/
pnpm skins inspect donors/w_pi_pistol.ytd template/        # lists textures, writes .dds + .png per texture
# paint over template/<texture>.png (keep size and layout), save it as art/<texture>.png
pnpm skins build skin.json                                 # -> dist/<id>/<id>.rpf, README.txt, report.json
pnpm skins verify dist/<id>/<id>.rpf                       # FiveM loader simulation (+ CodeWalker when available)
```

Paths on the command line are relative to where you typed the command; paths inside `skin.json` are relative to it.

### `skin.json`

```json
{
  "id": "gold_pistol",
  "name": "Gold Pistol",
  "author": "You",
  "description": "Polished gold finish.",
  "version": "1.0",
  "gen": "legacy",
  "dictionaries": [
    { "donor": "donors/w_pi_pistol.ytd", "textures": { "w_pi_pistol": "art/w_pi_pistol.png" } },
    { "donor": "donors/w_pi_pistol+hi.ytd", "textures": { "w_pi_pistol": "art/w_pi_pistol.png" }, "resize": "match" },
    { "ytd": "ready/w_ar_carbinerifle.ytd" }
  ],
  "resource": false
}
```

| Field | Meaning |
|---|---|
| `id` | `<id>.rpf`, the resource folder name and the pack GUID's seed. Lower-case letters, digits, `_`, `-`. |
| `name`, `author`, `description`, `version` | Written to `assembly.xml` (must not be empty — see above). `version` is `major.minor`. |
| `gen` | `legacy` (default; RSC7 v13 dictionaries, what FiveM runs) or `gen9` (Enhanced, v5 — **untested in FiveM**). |
| `dictionaries[].donor` + `textures` | Rebuild this dictionary with the named textures replaced (PNG or DDS, detected by content). Other textures are kept. |
| `resize` | `match` (default): scale your art to the original texture size. `keep`: use your art's size. |
| `format` | `auto` (default) or `BC1` / `BC3` / `BGRA8`. |
| `dictionaries[].ytd` | A finished `.ytd` (from OpenIV, CodeWalker, …) packed as it is. |
| `output` | Name in the pack when it differs from the source file name (it must be the GTA asset name). |
| `resource` | Also write `<id>-server-resource.zip` (server-wide — everyone sees it). |

### Formats

| Original | Replacement written as |
|---|---|
| DXT1 | DXT1; **DXT5** if your art has soft transparency (DXT1 only has 1-bit alpha) |
| DXT3 / DXT5 | DXT5 |
| A8R8G8B8 (X8R8G8B8, A8B8G8R8) | A8R8G8B8 |
| ATI1 / ATI2 (BC4/BC5) / BC7 / others | **DXT5, with a warning** — fine for colour maps; for normal or packed maps provide a DDS in the original format |

A DDS you supply is passed to CodeWalker as is (formats this toolkit cannot decode, such as BC7, are allowed; CodeWalker's
reader and the round-trip decide).

## What a build guarantees

A build is **all or nothing**: if any step fails, nothing is written to the output folder.

1. The donor is read by CodeWalker; texture names that could escape the work folder are refused.
2. Each rebuilt `.ytd` is **read back by CodeWalker** and compared texture by texture: names, size, mip count, format and
   **pixel data** (byte-exact over everything CodeWalker re-reads; see the mip-tail note below).
3. The pack is checked by the **FiveM loader simulation** (package loads, every dictionary is registered, present and a
   resource of the right version).
4. With the bridge, **CodeWalker's own RPF reader** opens the archive, extracts `assembly.xml` (hash compared) and loads
   every `.ytd` inside it using the archive's resource flags.

`report.json` records all of it, plus notes with a confidence (`verified` / `inferred` / `unverified`).

## Limits — read before you ship

* **Not verified in game.** Nothing here can launch GTA V. The checks prove FiveM's loader will accept the pack and
  that CodeWalker reads it; whether it *looks* right is for you to check in game.
* **`sv_pureLevel` 0 only** for the client-side pack (see above). That is how FiveM is designed.
* **Textures embedded in the `.ydr`.** Some weapons keep (some of) their textures inside the model file instead of
  the `.ytd`. If `inspect` does not list the texture you see in game, a texture skin cannot replace it; replace the
  model instead ([Weapon models](#weapon-models)) with one that embeds your textures.
* **Close-up models.** Weapons can have a high-detail model, `<model>_hi.ydr`. Whether it takes its textures from the
  same dictionary is not known here, so a texture-only pack carries an unverified note: check the skin in first
  person. (An earlier version of this page said weapons use `+hi.ytd` dictionaries; FiveM's own lists show `+hi.ytd`
  for vehicles and `_hi.ydr` for weapons.)
* **Attachments / tints.** Each attachment (`w_at_…`) and tint is its own asset; skin each dictionary you want changed.
* **Mip tail.** CodeWalker's reader sizes the smallest mip levels (below 4×4) "tightly", so a CodeWalker-exported DDS
  ends a few bytes short of a standard DDS and rebuilt dictionaries re-read a few bytes less than written. The toolkit
  writes complete mip chains and reports the unread tail; those levels are never visible on a weapon.
* **Size.** Every file in a pack must be under 16 MiB: FiveM reads mod archive entries with a 24-bit size
  (`VFSRagePackfile7.cpp`) and has no escape for larger ones. Weapon files are far smaller.
* **gen9 / Enhanced** dictionaries are produced and read back by CodeWalker, but loading them through FiveM is untested.

## Layout

| Path | Role |
|---|---|
| `packages/rpf` | Clean-room RPF7 writer (OPEN, sorted entries, 512-byte blocks, raw-DEFLATE binaries, resource flags from the RSC7 header) and a bounds-checked reader. No CodeWalker code. |
| `packages/skins` | `assembly.xml`, the FiveM loader simulation, texture replacement planning, the weapon catalog schema and weapon pack planner (`weapon.ts`), CodeWalker listing check (`listing.ts`), mod pack / server resource / README builders. Browser-safe. |
| `packages/skins/src/node` | Bridge client, the build pipelines (`pipeline.ts`, `weapon-project.ts`) and the `skins` CLI (Node only). |
| `tools/ypt-bridge/SkinConvert.cs` | Bridge commands `ytd2xml`, `xml2ytd` (with read-back), `rpf-list` (CodeWalker as the RPF oracle; loads every `.ytd` and `.ydr` inside). |
| `tools/ypt-bridge/WeaponConvert.cs` | Bridge commands `ydr-info`, `ytd-info`, `game-weapons` (the game scan). |
| `apps/desktop/src/editors/WeaponPackScreen.tsx` | The Weapon Pack screen; `src/lib/weapon-pack.ts` its logic, `src-tauri` the `weapon_*` commands. |
