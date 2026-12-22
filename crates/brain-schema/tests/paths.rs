use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use brain_schema::{
    atomic_write_bytes, bootstrap_brain_root, brains_manifest_path_for_home, open_and_migrate,
    read_brains_manifest, resolve_brain_root_from_env, resolve_db_path_from_env, sha256_hex,
    sha256_hex_reader, validate_contained_relative_path, write_brains_manifest_atomic,
    BrainsManifest, BrainsManifestEntry, BRAINS_MANIFEST_VERSION,
};

#[test]
fn open_and_migrate_creates_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("brain.sqlite");
    let _conn = open_and_migrate(&path).unwrap();
    assert!(path.exists());
}

#[test]
fn open_and_migrate_handles_bare_relative_path() {
    struct CwdGuard(PathBuf);
    impl Drop for CwdGuard {
        fn drop(&mut self) {
            let _ = std::env::set_current_dir(&self.0);
        }
    }

    let original_cwd = std::env::current_dir().unwrap();
    let _guard = CwdGuard(original_cwd);
    let dir = tempfile::tempdir().unwrap();
    std::env::set_current_dir(dir.path()).unwrap();

    let relative = Path::new("brain.sqlite");
    assert_eq!(relative.parent(), Some(Path::new("")));
    let _conn = open_and_migrate(relative).unwrap();
    assert!(dir.path().join("brain.sqlite").is_file());
}

#[test]
fn bootstrap_brain_root_creates_standard_layout() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("Personal Brain");
    let paths = bootstrap_brain_root(&root).unwrap();

    assert_eq!(paths.root_path, root.canonicalize().unwrap());
    assert_eq!(paths.database_path, paths.root_path.join("brain.sqlite"));
    assert!(paths.assets_path.is_dir());
    assert!(paths.support_path.join("inbox").is_dir());
    assert!(paths.support_path.join("rejected").is_dir());
    assert!(paths.support_path.join("meta.json").is_file());

    let _conn = open_and_migrate(&paths.database_path).unwrap();
    assert!(paths.database_path.is_file());
}

#[test]
fn bootstrap_brain_root_preserves_existing_meta_json() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("Existing Brain");
    let paths = bootstrap_brain_root(&root).unwrap();
    let meta_path = paths.support_path.join("meta.json");
    let custom =
        "{\n  \"app\": \"local-brain\",\n  \"storageVersion\": 1,\n  \"custom\": true\n}\n";
    fs::write(&meta_path, custom).unwrap();

    let _ = bootstrap_brain_root(&root).unwrap();
    assert_eq!(fs::read_to_string(&meta_path).unwrap(), custom);
}

#[test]
fn resolve_db_path_prefers_brain_root_over_brain_db() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("Personal Brain");
    let exact_db = dir.path().join("override.sqlite");

    let resolved = resolve_db_path_from_env(Some(root.as_os_str()), Some(exact_db.as_os_str()));
    assert_eq!(resolved, Some(root.join("brain.sqlite")));

    let fallback = resolve_db_path_from_env(None, Some(exact_db.as_os_str()));
    assert_eq!(fallback, Some(exact_db.clone()));

    let empty_root = resolve_db_path_from_env(Some(OsStr::new("")), Some(exact_db.as_os_str()));
    assert_eq!(empty_root, Some(exact_db));

    assert_eq!(resolve_db_path_from_env(None, None), None);
    assert_eq!(resolve_brain_root_from_env(Some(OsStr::new(""))), None);
    assert_eq!(
        resolve_brain_root_from_env(Some(root.as_os_str())),
        Some(root)
    );
}

#[test]
fn sha256_hex_matches_known_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"hello"),
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
}

#[test]
fn sha256_hex_reader_matches_the_in_memory_digest_across_buffers() {
    let bytes = vec![7u8; (1 << 20) + 17];
    assert_eq!(sha256_hex_reader(&b""[..]).unwrap(), sha256_hex(b""));
    assert_eq!(sha256_hex_reader(&bytes[..]).unwrap(), sha256_hex(&bytes));
}

#[test]
fn atomic_write_bytes_creates_parents_and_replaces_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("nested/dir/data.json");

    atomic_write_bytes(&target, b"{\"v\":1}\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"{\"v\":1}\n");

    atomic_write_bytes(&target, b"{\"v\":2}\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"{\"v\":2}\n");
}

#[test]
fn validate_contained_relative_path_guards_against_traversal() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("assets");
    fs::create_dir_all(&root).unwrap();

    let ok = validate_contained_relative_path(&root, Path::new("ab/cd/file.png")).unwrap();
    assert_eq!(ok, root.join("ab/cd/file.png"));

    let cur_dir_ok = validate_contained_relative_path(&root, Path::new("./ab/file.png")).unwrap();
    assert_eq!(cur_dir_ok, root.join("ab/file.png"));

    for bad in ["", ".", "../secret", "ab/../../secret", "/etc/passwd"] {
        assert!(
            validate_contained_relative_path(&root, Path::new(bad)).is_err(),
            "expected '{bad}' to be rejected"
        );
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        let escape_dir = root.join("escape");
        symlink(&outside, &escape_dir).unwrap();

        assert!(
            validate_contained_relative_path(&root, Path::new("escape/file.txt")).is_err(),
            "symlink escaping root must be rejected"
        );

        let dangling = root.join("dangling");
        symlink(dir.path().join("missing-target"), &dangling).unwrap();
        assert!(
            validate_contained_relative_path(&root, Path::new("dangling")).is_err(),
            "dangling symlink must be rejected"
        );
    }
}

#[test]
fn brains_manifest_roundtrips_and_matches_desktop_cli_contract() {
    let dir = tempfile::tempdir().unwrap();
    let path = brains_manifest_path_for_home(dir.path());
    assert_eq!(path, dir.path().join(".agents/skills/brain/brains.json"));

    let manifest = BrainsManifest {
        version: BRAINS_MANIFEST_VERSION,
        updated_at_ms: 1_700_000_000_000,
        brains: vec![
            BrainsManifestEntry {
                root_path: "/tmp/Personal".into(),
                database_path: "/tmp/Personal/brain.sqlite".into(),
                assets_path: "/tmp/Personal/assets".into(),
                name: "Personal".into(),
                color: "indigo".into(),
                created_ms: 1,
                last_opened_ms: 2,
                is_active: true,
                schema_version: Some(6),
            },
            BrainsManifestEntry {
                root_path: "/tmp/Work".into(),
                database_path: "/tmp/Work/brain.sqlite".into(),
                assets_path: "/tmp/Work/assets".into(),
                name: "Work".into(),
                color: "teal".into(),
                created_ms: 3,
                last_opened_ms: 4,
                is_active: false,
                schema_version: None,
            },
        ],
    };

    write_brains_manifest_atomic(&path, &manifest).unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.ends_with('\n'));
    assert!(raw.contains("\"version\": 1"));
    assert!(raw.contains("\"updatedAtMs\": 1700000000000"));
    assert!(raw.contains("\"rootPath\": \"/tmp/Personal\""));
    assert!(raw.contains("\"isActive\": true"));
    assert!(raw.contains("\"schemaVersion\": null"));

    let parsed = read_brains_manifest(&path).unwrap();
    assert_eq!(parsed, manifest);
    assert_eq!(
        parsed.active_root_path(),
        Some(PathBuf::from("/tmp/Personal"))
    );

    // Legacy bare list and snake_case aliases remain readable (CLI compat).
    let legacy_path = dir.path().join("legacy.json");
    fs::write(
        &legacy_path,
        r#"[{"root_path":"/tmp/First"},{"rootPath":"/tmp/Second","isActive":true}]"#,
    )
    .unwrap();
    let legacy = read_brains_manifest(&legacy_path).unwrap();
    assert_eq!(legacy.version, BRAINS_MANIFEST_VERSION);
    assert_eq!(
        legacy.active_root_path(),
        Some(PathBuf::from("/tmp/Second"))
    );
}
