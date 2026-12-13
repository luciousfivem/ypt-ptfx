//! Weapon packs: the native half (files the user picked, the scan of their game, the CodeWalker check of a
//! finished pack). Planning and building the pack itself happen in TypeScript (`@vfxforge/skins`); this module only
//! feeds it trustworthy inputs.

use crate::bridge::{run_bridge, BridgeCommand, BridgeConfig};
use crate::error::{Error, IoContext, Result};
use crate::fsx::read_limited;
use crate::jobs::CancelToken;
use crate::sanitize::require_existing_file;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Models and dictionaries larger than this are refused before anything is read. (A pack refuses files of 16 MiB or
/// more anyway; reading up to this lets the UI say so with the file's real size.)
pub const MAX_WEAPON_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// The catalog the bridge writes (a few hundred KiB for the real game).
pub const MAX_CATALOG_BYTES: u64 = 64 * 1024 * 1024;
/// A finished pack handed back for the CodeWalker check.
pub const MAX_PACK_BYTES: usize = 1024 * 1024 * 1024;
/// A full scan opens every archive of the game; on a hard disk that can take minutes.
pub const SCAN_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WeaponFileKind {
    Drawable,
    TextureDictionary,
}

pub struct InspectedFile {
    pub kind: WeaponFileKind,
    /// The file name the user picked (for messages only).
    pub name: String,
    /// The bridge's `ydr-info` / `ytd-info` reply.
    pub info: Value,
    /// Exactly the bytes the bridge described.
    pub bytes: Vec<u8>,
}

pub fn weapon_file_kind(path: &Path) -> Result<WeaponFileKind> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name.ends_with(".ydr") {
        Ok(WeaponFileKind::Drawable)
    } else if name.ends_with(".ytd") {
        Ok(WeaponFileKind::TextureDictionary)
    } else {
        Err(Error::InvalidParam(format!("{} is not a model (.ydr) or texture dictionary (.ytd)", path.display())))
    }
}

fn scratch_dir(root: &Path, what: &str) -> Result<PathBuf> {
    std::fs::create_dir_all(root).ctx("creating the scratch folder")?;
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = root.join(format!("{what}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).ctx("creating a scratch folder")?;
    Ok(dir)
}

/// Reads a model or texture dictionary the user picked and has the bridge describe a copy of exactly those bytes,
/// so the description and the bytes the pack is built from can never come from two different versions of the file.
pub fn inspect_weapon_file(cfg: &BridgeConfig, scratch_root: &Path, src: &Path, cancel: &CancelToken) -> Result<InspectedFile> {
    let kind = weapon_file_kind(src)?;
    let path = require_existing_file(src)?;
    let size = std::fs::metadata(&path).ctx("reading file metadata")?.len();
    if size > MAX_WEAPON_FILE_BYTES {
        return Err(Error::InvalidParam(format!("{} is {} MiB; the limit is {} MiB", path.display(), size / (1024 * 1024), MAX_WEAPON_FILE_BYTES / (1024 * 1024))));
    }
    let bytes = read_limited(&path, MAX_WEAPON_FILE_BYTES)?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let dir = scratch_dir(scratch_root, "inspect")?;
    let result = (|| {
        let copy = dir.join(match kind {
            WeaponFileKind::Drawable => "file.ydr",
            WeaponFileKind::TextureDictionary => "file.ytd",
        });
        std::fs::write(&copy, &bytes).ctx("writing a scratch copy")?;
        let cmd = match kind {
            WeaponFileKind::Drawable => BridgeCommand::YdrInfo { input: copy },
            WeaponFileKind::TextureDictionary => BridgeCommand::YtdInfo { input: copy },
        };
        run_bridge(cfg, &cmd, cancel, Duration::from_secs(120))
    })();
    let _ = std::fs::remove_dir_all(&dir);
    Ok(InspectedFile { kind, name, info: result?, bytes })
}

/// Scans the GTA V installation in `game_dir` and returns the catalog JSON the bridge wrote to `catalog_path`.
pub fn scan_game_weapons(cfg: &BridgeConfig, game_dir: &Path, catalog_path: &Path, cancel: &CancelToken) -> Result<String> {
    if let Some(parent) = catalog_path.parent() {
        std::fs::create_dir_all(parent).ctx("creating the catalog folder")?;
    }
    run_bridge(cfg, &BridgeCommand::GameWeapons { game: game_dir.to_path_buf(), output: catalog_path.to_path_buf() }, cancel, SCAN_TIMEOUT)?;
    read_catalog(catalog_path)?.ok_or_else(|| Error::Data("the converter reported success but wrote no weapon list".into()))
}

/// The last scan's catalog, if there is one.
pub fn read_catalog(catalog_path: &Path) -> Result<Option<String>> {
    if !catalog_path.is_file() {
        return Ok(None);
    }
    let bytes = read_limited(catalog_path, MAX_CATALOG_BYTES)?;
    String::from_utf8(bytes).map(Some).map_err(|_| Error::Data("the saved weapon list is not UTF-8 text; scan the game again".into()))
}

/// CodeWalker's reading of a finished pack (`rpf-list`): entries, resource flags, and every .ydr / .ytd loaded.
pub fn verify_weapon_pack(cfg: &BridgeConfig, scratch_root: &Path, bytes: &[u8], cancel: &CancelToken) -> Result<Value> {
    if bytes.len() > MAX_PACK_BYTES {
        return Err(Error::InvalidParam("the pack is larger than 1 GiB".into()));
    }
    let dir = scratch_dir(scratch_root, "verify")?;
    let result = (|| {
        let file = dir.join("pack.rpf");
        std::fs::write(&file, bytes).ctx("writing the pack for checking")?;
        run_bridge(cfg, &BridgeCommand::RpfList { input: file }, cancel, Duration::from_secs(300))
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::build_bridge_args;

    #[test]
    fn only_models_and_dictionaries_are_inspected() {
        assert_eq!(weapon_file_kind(Path::new("/x/My_Gun.YDR")).unwrap(), WeaponFileKind::Drawable);
        assert_eq!(weapon_file_kind(Path::new("/x/gun.ytd")).unwrap(), WeaponFileKind::TextureDictionary);
        assert!(weapon_file_kind(Path::new("/x/gun.yft")).is_err());
        assert!(weapon_file_kind(Path::new("/x/gun.ydr.exe")).is_err());
    }

    #[test]
    fn inspect_refuses_missing_relative_and_oversized_files_before_starting_anything() {
        let cfg = BridgeConfig::default();
        let dir = tempfile::tempdir().unwrap();
        let t = CancelToken::new();
        assert!(matches!(inspect_weapon_file(&cfg, dir.path(), Path::new("gun.ydr"), &t), Err(Error::UnsafePath(_))));
        assert!(matches!(inspect_weapon_file(&cfg, dir.path(), &dir.path().join("none.ydr"), &t), Err(Error::NotFound(_))));
        let big = dir.path().join("big.ydr");
        std::fs::File::create(&big).unwrap().set_len(MAX_WEAPON_FILE_BYTES + 1).unwrap();
        let e = inspect_weapon_file(&cfg, dir.path(), &big, &t).err().unwrap().to_string();
        assert!(e.contains("limit is 64 MiB"), "{e}");
        // a real file with no bridge configured: the bridge error, and no scratch folder left behind
        let ok = dir.path().join("ok.ydr");
        std::fs::write(&ok, b"RSC7").unwrap();
        let scratch = dir.path().join("scratch");
        assert!(matches!(inspect_weapon_file(&cfg, &scratch, &ok, &t), Err(Error::ToolMissing { .. })));
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);
    }

    #[test]
    fn game_scan_arguments_are_validated() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("catalog.json");
        let args = |game: &Path, out: &Path| build_bridge_args(&BridgeCommand::GameWeapons { game: game.into(), output: out.into() });
        let ok: Vec<String> = args(dir.path(), &out).unwrap().iter().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(ok[0], "game-weapons");
        assert_eq!(ok[1..3], ["--game".to_string(), dir.path().display().to_string()]);
        assert_eq!(ok[5..], ["--gen".to_string(), "auto".to_string()]);
        assert!(args(Path::new("games/gta"), &out).is_err());
        assert!(args(&dir.path().join("missing"), &out).is_err());
        assert!(args(&dir.path().join("a/../b"), &out).is_err());
        assert!(args(dir.path(), &dir.path().join("catalog.exe")).is_err());
        assert!(args(dir.path(), Path::new("catalog.json")).is_err());
    }

    #[test]
    fn missing_catalog_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_catalog(&dir.path().join("none.json")).unwrap().is_none());
        std::fs::write(dir.path().join("c.json"), b"{\"a\":1}").unwrap();
        assert_eq!(read_catalog(&dir.path().join("c.json")).unwrap().as_deref(), Some("{\"a\":1}"));
    }
}
