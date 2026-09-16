//! Reading the boot file (termbridge_common::boot).

pub use termbridge_common::boot::{Boot, Paths, WorkerConfig, BOOT_VERSION};

/// Read, remove and parse the boot file named by TERMBRIDGE_WORKER_BOOT. It
/// carries the initial command and extra environment, so it is gone before
/// anything else runs, parsed or not.
pub fn load() -> Result<Boot, String> {
    let file = std::env::var_os("TERMBRIDGE_WORKER_BOOT").filter(|value| !value.is_empty()).ok_or("TERMBRIDGE_WORKER_BOOT is required")?;
    let text = std::fs::read_to_string(&file);
    let _ = std::fs::remove_file(&file);
    let text = text.map_err(|error| format!("worker boot file unreadable: {error}"))?;
    let boot: Boot = serde_json::from_str(&text).map_err(|error| format!("worker boot file rejected (daemon from another build?): {error}"))?;
    if boot.boot_version != BOOT_VERSION {
        return Err(format!("worker boot file version {} is not {BOOT_VERSION} (daemon from another build?)", boot.boot_version));
    }
    if boot.id.is_empty() {
        return Err("worker boot file has an empty id".into());
    }
    Ok(boot)
}
