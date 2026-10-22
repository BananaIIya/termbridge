//! Stamps the binary with a hash of the sources it is built from: this crate,
//! termbridge-common, the protocol constants and the lock file. The binary
//! reports it as its build id (`--build-id`), so the daemon can tell a process
//! started from an older binary apart from the one it would start now.

use std::fs;
use std::path::{Path, PathBuf};

/// FNV-1a, 64 bit: stable across toolchains, and collisions do not matter here.
fn fnv1a(hash: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *hash ^= u64::from(*byte);
        *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

/// Only names rustc could load as a module: an identifier, so stray copies
/// such as iCloud's "lib 2.rs" or a "src 2/" directory never change the id.
fn module_name(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { return false };
    !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !module_name(&path) {
            continue;
        }
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

fn main() {
    let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    // The parent itself, not `root/..`: strip_prefix compares components, and a
    // `..` component made every crate-local path hash as an absolute one, so the
    // same sources built in two checkouts reported different build ids.
    let workspace = root.parent().expect("the crate lives inside the native workspace").to_path_buf();
    let mut files = Vec::new();
    sources(&root.join("src"), &mut files);
    sources(&workspace.join("common/src"), &mut files);
    files.extend([root.join("build.rs"), root.join("Cargo.toml"), workspace.join("common/build.rs"), workspace.join("common/Cargo.toml"), workspace.join("Cargo.lock"), workspace.join("../packages/protocol/constants.ts")]);
    files.sort();
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for file in &files {
        let relative = file.strip_prefix(&workspace).unwrap_or(file);
        fnv1a(&mut hash, relative.to_string_lossy().as_bytes());
        fnv1a(&mut hash, &fs::read(file).unwrap_or_default());
    }
    println!("cargo:rustc-env=TERMBRIDGE_BUILD_ID={hash:016x}");
    for file in &files {
        println!("cargo:rerun-if-changed={}", file.display());
    }
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rerun-if-changed=../common/src");
}
