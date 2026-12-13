# Status: what works, what is verified, what is not

This page is deliberately blunt. “Verified” means an automated test or a command run during development
exercised it with the **real tool** (FFmpeg, CodeWalker, `luac`, Chromium, WebKitGTK) — not a mock — unless
stated. Nothing here was run inside GTA V or FiveM, because that cannot be done from the build environment.

## Test inventory (all passing at the time of writing)

| Suite | Count | What it exercises |
|---|---|---|
| TypeScript unit/integration (vitest) | 520 (+1 opt-in generator) | core 34 · media 58 · ypt 55 · fivem 48 · export 49 · particles 73 · desktop 103 (incl. 8 that run the real bridge on `.ydr` fixtures) · rpf 26 · skins 74 (incl. 12 that run the real bridge and 5 that run the CLI) |
| Rust (`cargo test --workspace`) | 133 | native 87 unit · FFmpeg integration 13 · CodeWalker converter integration 4 · `.ydr` import integration 11 · weapon pack integration 3 · Tauri IPC 15 |
| UI end-to-end (Playwright, Chromium, WebGL via SwiftShader) | 34 (+1 opt-in screenshots) | boot, presets, undo, import (real WebM), content-sniffing rejection, drag & drop, GLB import, persistence, crash recovery, export ZIP, shortcuts; `.ydr`: browser refusal, converted-GLB notes, desktop dialog filters / drop / errors against a scripted core; Weapon Pack screen: scan → pick → build → save against a scripted core that runs the real bridge, wrong / broken files, cancel, no bridge, browser build |
| `.ydr` converter fixtures (`tools/ypt-bridge/fixtures/check.mjs`) | 6 cases | golden GLBs and replies against the real bridge |
| Typecheck | all 9 TS projects + `cargo clippy` clean | |

**Windows (GitHub `windows-latest`, commit 42b61f3):** installer job green (NSIS + MSI + portable exe); typecheck
green; native Rust suite green with real FFmpeg (including the process-tree-kill tests, so `taskkill /T` is exercised);
Tauri IPC tests 10/10; vitest 278 passed / 59 skipped (the skips are the Lua scenarios and the CodeWalker-bridge
tests — neither Lua nor the bridge is installed on that runner). Getting there found and fixed several problems that
only a fresh Windows checkout shows (details in [`DEVELOPMENT.md`](DEVELOPMENT.md#windows-ci-githubworkflowswindows-buildyml)).

**Weapon-skin toolkit run (Linux container, bridge 0.3.0 against CodeWalker 485d56b):** rpf 26, skins 53, media 58,
desktop 93, core, ypt, particles all green; Rust `.ydr` + converter integration green; `fixtures/check.mjs` PASS. That
container had **no Lua**, so the 31 export tests whose last assertion runs `luac5.4` failed at that assertion only
(every bridge and export assertion before it passed) and the fivem Lua scenarios were skipped; they were not re-run
with Lua for this change.

**Weapon-pack run (same container, bridge 0.4.0 against CodeWalker 485d56b):** vitest 463 passed, 3 skipped (the fivem
Lua scenarios and the opt-in generator), 31 failed — the same 31 `luac5.4` assertions as above, nothing else; rpf 26,
skins 74, desktop 103 green. `cargo test --workspace` 133 passed, `cargo clippy --workspace --all-targets -D warnings`
clean, all 9 TS projects typecheck, Playwright 34 passed (+1 opt-in skipped), `fixtures/check.mjs` PASS (the golden
GLBs differ from the 0.3.0 ones only in the converter version string they record).

Commands: see [`DEVELOPMENT.md`](DEVELOPMENT.md).

## Verified (with real tools)

| Area | Evidence |
|---|---|
| Media → spritesheet | Exact-pixel tests for black/white/chroma keying, premultiplied resampling, atlas placement; a real H.264 MP4 and VP9 WebM go through FFmpeg/`<video>` into a keyed atlas |
| DDS | BC1/BC3/BGRA8 encode → decode with PSNR bounds; validator rejects short/oversized/odd-header files; CodeWalker-style tight mip tail accepted with a warning |
| `.ypt.xml` | Structural validator; CodeWalker **oracle**: XML → binary → CodeWalker re-reads → normalised-XML diff; a deliberately wrong XML **must fail** (negative control) |
| Binary `.ypt` | Produced by `CodeWalker.Core` 1.0.0.0 on .NET 8 for **legacy (RSC7 v68)** and **gen9 (v71)**; read back and compared with the XML. All **30 presets** export through it |
| Lua | `luac 5.4 -p` syntax; behavioural harness with a mocked FiveM runtime (21 scenarios: no duplicate loops, cleanup on switch/death/restart, rate limit, asset-load failure retry, sync validation, injection attempts); **mutation testing**: 9 injected bugs, all caught |
| Particle simulation | Exact integration of constant acceleration + linear drag matches the analytic solution; deterministic by seed; flipbook frame selection; live edits re-simulate to the same state as a fresh run |
| FFmpeg handling | Frame count/order/content exact on a lossless fixture; time window, frame cap, skip, resize/aspect, blend interpolation, progress events; GIF and WebM through forced demuxers; corrupt/hostile inputs; concurrent extractions; cancel and timeout kill the whole process tree (regression test for a grandchild holding the pipes). A VP9 WebM with an alpha channel keeps its transparency (probe + extracted PNG alpha checked) |
| Desktop shell | The **real release binary** (embedded frontend, production CSP, WebKitGTK) was launched under Xvfb and driven with xdotool (`apps/desktop/scripts/desktop-smoke.sh`): preset → sheet built in the worker → Export → **“Export complete … CodeWalker 1.0.0.0 loaded the binary YPT (RSC7 v68) and its structure matched the XML”** ([screenshot](screenshots/desktop-export-complete.png)). The same app imported an H.264 MP4 through the **native file dialog**, probed it with ffprobe and extracted frames with FFmpeg over the IPC channel into a keyed 4×4 atlas ([screenshot](screenshots/desktop-video-import.png)). The release app also imported a `.ydr` through the native dialog's **GTA V drawable (ydr)** filter with the real bridge ([dialog](screenshots/desktop-ydr-dialog.png), [result](screenshots/desktop-ydr-import.png)): the stored asset is byte-identical to the golden GLB, the scratch folder was empty afterwards, and the inspector showed the converter's counts and notes. A `.deb` bundle (5.3 MiB) builds. 13 IPC tests drive the actual command table (camelCase args, raw bodies, errors, FFmpeg extraction through a channel, CodeWalker conversion); the VFXW wire format is byte-identical in Rust and TypeScript |
| `.ydr` model import | `ydr2glb` converts drawables written by **real CodeWalker.Core** from XML authored here (`tools/ypt-bridge/fixtures`): cube, multiple LODs and vertex layouts (Float3 / RGBA8SNorm normals, Float2 / Half2 UVs), a clockwise-stored geometry, geometries without normals, a 4-bone skeleton with rotated / chained / mirrored / skinned parts, a mirrored part without normals, and a gen9 (v159) cube. Every output was checked against independently computed positions, bounds and winding, three.js `GLTFLoader`, and the Khronos glTF validator (0 errors); outputs are deterministic. Hostile inputs (empty, truncated, RSC7 + garbage, a YPT renamed, huge counts, out-of-range indices, NaN, 700,000-node linked chains) give a JSON error, not a crash or hang. The Rust import path runs the real bridge in 11 integration + 3 IPC tests (stored GLB, dedupe, scratch cleanup, old-bridge and missing-bridge messages) |
| Weapon skins | The RPF7 writer's archives are opened by **CodeWalker's own `RpfFile` reader** (entry kinds, names, resource flags, extracted file hashes) and every `.ytd` inside loads. Rebuilt `.ytd` files are read back by CodeWalker and compared byte-for-byte per texture; a replaced BC1 texture decodes to exactly what was encoded and untouched textures are bit-identical. The pack's `assembly.xml` and layout are checked by a re-enactment of FiveM's mods-folder loader written from FiveM's source (`citizen-mod-loader-five`, `vfs-core`, commit 385332334a38); `skins init → inspect → build → verify` was run end to end with the real bridge |
| Weapon packs (model replacement) | Against a **synthetic game folder whose archives were written by CodeWalker** (`x64v.rpf` › `weapons.rpf` with a weapon, its `_hi` model, `.ytd`, a magazine and a suppressor; `update.rpf` and `common.rpf` with `weapons.meta` / `weaponcomponents.meta`; a decoy `mods/` folder): the bridge's `game-weapons` scan finds the weapons, components, which files exist and the original bones, prefers `update.rpf` over `common.rpf` and ignores `mods/`; `ydr-info` / `ytd-info` read models and dictionaries written by CodeWalker; a planned pack replacing the weapon (written as both `<model>.ydr` and `<model>_hi.ydr`), its `.ytd` and its magazine passes the loader re-enactment, and CodeWalker opens the archive and **loads every `.ydr` and `.ytd` in it** with the bones and embedded textures expected; the plan reports bones and attachment points the original has and your model lacks. The same flow runs through the `skins` CLI and through the desktop screen in Chromium (scripted Tauri core calling the real bridge; the saved bytes equal the bytes CodeWalker checked). Rust: 3 integration tests and 1 IPC test run the real bridge (a model's description comes with exactly the bytes described; a non-drawable, a non-game folder and a garbage pack are refused with the bridge's reason); a successful scan and pack read-back through the Rust commands are covered only by the TypeScript and e2e tests above |
| UI | Chromium end-to-end tests (count above); no test is allowed to log a console error |
| Safety | Hostile inputs: path traversal, `//` and UNC paths, Lua/XML injection, XXE/DTD, tampered bundles (hash/format), text files named `.png`, oversize/hostile wire lengths |

## Not verified — and why

| Item | Status |
|---|---|
| **Effects rendering in GTA V / FiveM** | **Unverified.** Several engine-level values are inferred from CodeWalker field names (shader/render-state names, blend-set enums, key-frame semantics, units) and are labelled `inferred`/`unverified` in the fidelity report. Use the donor-template strategy and [`FIVEM_TEST_CHECKLIST.md`](FIVEM_TEST_CHECKLIST.md) |
| **Flipbook frame → UV mapping in the engine** | **Unverifiable offline.** The brief names `ptxclipregions.dat`; CodeWalker has no reference to it, so its format cannot be read, written or checked here. VFXForge writes frame ids and animate-texture settings and reports *structural* validity only (`engineVerified` is always `false`) |
| Legacy vs Enhanced in-game | The Enhanced (gen9) binary is produced and read back by CodeWalker; how the Enhanced game consumes it is untested |
| **Real GTA V `.ydr` files** | **Not yet converted.** No game or mod drawable was available; real files may use vertex layouts, shader blocks or skeleton setups the fixtures do not cover (the converter skips what it cannot decode and says so). Whether weapon drawables point the barrel along GTA +Y (−Z in the preview) is unverified. The desktop app's `.ydr` import was not driven through a native dialog on Windows |
| Windows app in use | The NSIS/MSI installers **build** on a GitHub `windows-latest` runner and the Windows test run is green (below), but **nobody has installed or launched the Windows build yet**: the UI has never been driven on WebView2 (Chromium and WebKitGTK are the engines actually exercised), and installing/uninstalling, the SmartScreen prompt for an unsigned installer, and file dialogs on Windows are untested. The Windows test run has no CodeWalker bridge and no Lua, so the binary-`.ypt` path and the Lua scenarios were only run on Linux |
| **Weapon skins and models in game** | **Unverified.** No pack has been loaded by FiveM: the loader simulation follows FiveM's code but is not FiveM. Client-side packs only load on servers at `sv_pureLevel` 0 (by FiveM's design). gen9 files through FiveM and real game `.ytd` / `.ydr` files are open (only synthetic files written by CodeWalker were used). Whether a replaced model lines up with the game's animations and attachment bones is not checked beyond comparing bone names. Texture skins cannot edit textures embedded in a `.ydr` (use a model pack) — see [`WEAPON_SKINS.md`](WEAPON_SKINS.md#limits--read-before-you-ship) |
| **Scanning a real GTA V folder** | **Never run** (no game in the build environment). The scan relies on CodeWalker's key loading from the game executable and on the `weapons*.meta` / `weaponcomponents*.meta` layout CodeWalker's meta names describe (`CWeaponInfo` `Model`, `AttachPoints` › `Components`, `CWeaponComponentInfo` `Model`); both are inferred, not observed. Only the Legacy and Enhanced folder layouts CodeWalker knows are handled, and only on Windows paths as GTA V installs them. The desktop Weapon Pack screen was driven in Chromium against a scripted core, not in the Tauri shell or on Windows |
| macOS | Not built or tested |
| Preview fidelity/performance | The WebGL preview is an approximation (additive/alpha blending, bloom, billboards) and not GTA V's renderer. Frame rates were only measured with **software** GL (≈10–35 fps at reduced resolution); real GPUs should be much faster but this was not measured |
| Linux WebKitGTK rendering | One software-GL screenshot showed a stray dark shape in the viewport that Chromium did not; believed to be a llvmpipe/bloom artefact, not investigated further |
| `resmon` cost of the Lua | Designed to be ~0 ms when unarmed (slow poll, fast loop only while a tracked weapon is held) and tested with a mock; **not measured in game** |
| Code signing, notarisation, auto-update | Not configured (need your certificates/server) |

## Known limitations (by design)

* The preview can show things a YPT cannot carry: **trails**, **attractor**, **drift**, **speed-over-life**, glow ≤ 1,
  max-particle caps, frame blending. They are tagged in the UI and listed as *not exported / preview-only* in the report.
* **Bursts** repeat only through script triggers (a YPT effect has one burst window); a repeating burst is exported as
  one burst per trigger and flagged.
* **Cone** emission is approximated (GTA has no cone domain); **drag** and **turbulence** are approximated;
  multi-axis rotations assume an Euler order (single-axis rotations are exact) — all flagged.
* **FBX** import is experimental, **OBJ** loads geometry only, glTF with external files is refused (use GLB).
* **`.ydr`** import is desktop-only, needs the converter bridge, and is **geometry only**: no GTA textures or shaders,
  skinned parts in bind pose, one level of detail. Only the converted GLB is stored, not the `.ydr`.
* WebP animations are decoded by the web engine (FFmpeg has no WebP demuxer here); frame interpolation needs FFmpeg.
* Sprite sheets are limited to what the atlas builder can lay out (grid ≤ 64×64, texture ≤ 8192², power-of-two is
  *warned about*, not forced).
* In browser mode there is no converter: only **source-only** packages (clearly labelled) can be exported.

## Brief checklist

| Requirement | State |
|---|---|
| Import image/GIF/MP4/WebM/WebP, extraction controls, keying (black/white/chroma), colour, crop, reverse/ping-pong | ✔ |
| Spritesheet generator (grid, padding, extrude, trim, PNG + DDS), procedural single-image animation | ✔ |
| Layered editing (clip recipe + emitter layers, frame list with hold/duplicate/delete/reorder) | ✔ |
| Particle editor with curves + gradients, 30 presets in 6 categories | ✔ |
| 3D weapon preview, model import, attachment gizmos, event simulation, environments | ✔ (model import: GLB/glTF/OBJ; FBX experimental; `.ydr` on desktop via the bridge, geometry only) |
| Flipbook Compatibility Validator | ✔ (structural; never claims engine compatibility) |
| Validated `.ypt.xml` + binary `.ypt` with round-trip + FiveM resource/ZIP/Lua | ✔ (binary needs the CodeWalker bridge) |
| Multi-effect, before/after, cost estimates, undo/redo, autosave/recovery, project bundles, drag & drop, preset sharing, shortcuts, light/dark | ✔ |
| Workers, cancellable jobs, security hardening, atomic saves | ✔ |
| Windows installer | ✔ built by CI (unsigned; not yet installed/launched by anyone — see “Not verified”) |
| “The exported effect loads and displays inside the game” | **Not demonstrated** — requires your in-game test |
