# Weapon skins (client-side FiveM mod packs)

The skin toolkit turns your artwork into a **client-side FiveM mod pack**: one `.rpf` file that a player drops into
their FiveM `mods` folder. Only that player sees the skin. Optionally it also writes the same textures as a **server
resource** (`stream/`), which everyone on that server sees.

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

## Quick start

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
  the `.ytd`. If `inspect` does not list the texture you see in game, this toolkit cannot replace it (it does not edit
  `.ydr` files).
* **`+hi` dictionaries.** Many weapons have a high-detail dictionary (`w_xx_name+hi.ytd`) used up close. Skin both, or
  the original can show in first person. The build reminds you; it cannot know whether your game has one.
* **Attachments / tints.** Each attachment (`w_at_…`) and tint is its own asset; skin each dictionary you want changed.
* **Mip tail.** CodeWalker's reader sizes the smallest mip levels (below 4×4) "tightly", so a CodeWalker-exported DDS
  ends a few bytes short of a standard DDS and rebuilt dictionaries re-read a few bytes less than written. The toolkit
  writes complete mip chains and reports the unread tail; those levels are never visible on a weapon.
* **Size.** One dictionary must be under 16 MiB (the RPF entry size field); `.ytd` files for weapons are far smaller.
* **gen9 / Enhanced** dictionaries are produced and read back by CodeWalker, but loading them through FiveM is untested.

## Layout

| Path | Role |
|---|---|
| `packages/rpf` | Clean-room RPF7 writer (OPEN, sorted entries, 512-byte blocks, raw-DEFLATE binaries, resource flags from the RSC7 header) and a bounds-checked reader. No CodeWalker code. |
| `packages/skins` | `assembly.xml`, the FiveM loader simulation, texture replacement planning, mod pack / server resource / README builders. Browser-safe. |
| `packages/skins/src/node` | Bridge client, the build pipeline and the `skins` CLI (Node only). |
| `tools/ypt-bridge/SkinConvert.cs` | Bridge commands `ytd2xml`, `xml2ytd` (with read-back), `rpf-list` (CodeWalker as the RPF oracle). |
