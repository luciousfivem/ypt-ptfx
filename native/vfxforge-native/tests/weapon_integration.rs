//! `weapon::*` against the REAL CodeWalker bridge (`tools/ypt-bridge`). Skipped (loudly) unless the bridge is built
//! and runnable; see ydr_integration.rs for how it is found. The drawable is the bridge's synthetic fixture
//! (`tools/ypt-bridge/fixtures/bone_bound.ydr`, written by CodeWalker from XML authored for this repository).

use std::path::PathBuf;
use vfxforge_native::bridge::{bridge_status, BridgeConfig};
use vfxforge_native::jobs::CancelToken;
use vfxforge_native::weapon::{inspect_weapon_file, scan_game_weapons, verify_weapon_pack, WeaponFileKind};
use vfxforge_native::Error;

fn bridge_cfg() -> Option<BridgeConfig> {
    let default = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/ypt-bridge/out/vfxforge-ypt-bridge.dll");
    let dll = std::env::var_os("VFXFORGE_BRIDGE_DLL").map(PathBuf::from).unwrap_or(default);
    if !dll.is_file() {
        eprintln!("SKIPPED: bridge not built at {}", dll.display());
        return None;
    }
    let cfg = BridgeConfig { dotnet: None, dll: Some(dll) };
    let st = bridge_status(&cfg);
    if !st.available {
        eprintln!("SKIPPED: bridge not usable: {}", st.detail);
        return None;
    }
    Some(cfg)
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tools/ypt-bridge/fixtures").join(name)).expect("fixture")
}

#[test]
fn inspects_a_model_and_returns_exactly_the_bytes_it_described() {
    let Some(cfg) = bridge_cfg() else { return };
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("My Gun.YDR");
    let bytes = fixture("bone_bound.ydr");
    std::fs::write(&src, &bytes).unwrap();
    let scratch = dir.path().join("scratch");
    let got = inspect_weapon_file(&cfg, &scratch, &src, &CancelToken::new()).expect("inspect");
    assert_eq!(got.kind, WeaponFileKind::Drawable);
    assert_eq!(got.name, "My Gun.YDR");
    assert_eq!(got.bytes, bytes);
    assert_eq!(got.info["resourceVersion"], 165);
    let bones: Vec<&str> = got.info["bones"].as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap()).collect();
    assert_eq!(bones, ["root", "mount", "muzzle", "mirror"]);
    assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0, "scratch is cleaned up");
}

#[test]
fn a_model_that_is_not_a_drawable_is_refused_with_the_bridges_reason() {
    let Some(cfg) = bridge_cfg() else { return };
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("fake.ydr");
    std::fs::write(&src, b"this is not a resource").unwrap();
    let e = inspect_weapon_file(&cfg, &dir.path().join("s"), &src, &CancelToken::new()).err().unwrap();
    match e {
        Error::ToolFailed { tool, detail, .. } => {
            assert_eq!(tool, "ypt-bridge (not_ydr)");
            assert!(detail.contains("RSC7"), "{detail}");
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn a_folder_without_the_game_is_refused_and_garbage_packs_fail_codewalkers_read() {
    let Some(cfg) = bridge_cfg() else { return };
    let dir = tempfile::tempdir().unwrap();
    let e = scan_game_weapons(&cfg, dir.path(), &dir.path().join("out/catalog.json"), &CancelToken::new()).err().unwrap().to_string();
    assert!(e.contains("GTA5.exe"), "{e}");
    let e = verify_weapon_pack(&cfg, &dir.path().join("s"), b"not an rpf at all", &CancelToken::new());
    assert!(e.is_err() || e.as_ref().unwrap()["ok"] == false, "{e:?}");
}
