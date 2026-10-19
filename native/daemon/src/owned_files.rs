//! Destructive operations below the configured home use directory handles.
//! Descendant symlinks are never followed, even if an entry is replaced between
//! enumeration and use. Only directories need permission repair; chmod on leaf
//! files would also change any hard-linked name outside the owned tree.

use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path};

fn name(bytes: &[u8]) -> io::Result<CString> {
    CString::new(bytes).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))
}

fn open_dir(parent: &File, name: &CStr, repair: bool) -> io::Result<File> {
    // If the owner cannot even open a directory, preserve it and report that
    // logs remain. Path-based permission repair would reintroduce the race.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let dir = unsafe { File::from_raw_fd(fd) };
    if repair {
        dir.set_permissions(std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

fn parent(root: &Path, relative: &Path) -> io::Result<(File, CString)> {
    let mut parts = relative.components().map(|part| match part {
        Component::Normal(part) => name(part.as_bytes()),
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "Expected a relative owned path")),
    }).collect::<io::Result<Vec<_>>>()?;
    let leaf = parts.pop().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Cannot remove the state root"))?;
    // The configured root may itself use an intentional symlink (/tmp on macOS
    // is one). Trust that root, then anchor every operation to the opened inode.
    let mut dir = File::open(root)?;
    for part in parts {
        dir = open_dir(&dir, &part, false)?;
    }
    Ok((dir, leaf))
}

fn unlink(parent: &File, name: &CStr, flags: i32) -> io::Result<()> {
    if unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), flags) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) }
}

struct Entries(*mut libc::DIR);
impl Drop for Entries {
    fn drop(&mut self) {
        unsafe { libc::closedir(self.0); }
    }
}

fn remove_at(parent: &File, name: &CStr) -> io::Result<()> {
    let dir = match open_dir(parent, name, true) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => return unlink(parent, name, 0),
        Err(error) => return Err(error),
    };
    let readable = open_dir(&dir, c".", false)?;
    let fd = readable.into_raw_fd();
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        let error = io::Error::last_os_error();
        unsafe { libc::close(fd); }
        return Err(error);
    }
    let entries = Entries(stream);
    loop {
        #[cfg(target_os = "macos")]
        let errno = unsafe { libc::__error() };
        #[cfg(not(target_os = "macos"))]
        let errno = unsafe { libc::__errno_location() };
        unsafe { *errno = 0; }
        let entry = unsafe { libc::readdir(entries.0) };
        if entry.is_null() {
            if unsafe { *errno } != 0 { return Err(io::Error::last_os_error()); }
            break;
        }
        let child = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if child != c"." && child != c".." {
            remove_at(&dir, child)?;
        }
    }
    unlink(parent, name, libc::AT_REMOVEDIR)
}

pub fn remove(root: &Path, relative: &Path) -> io::Result<()> {
    match parent(root, relative) {
        Ok((dir, leaf)) => remove_at(&dir, &leaf),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub fn remove_file(root: &Path, relative: &Path) -> io::Result<()> {
    match parent(root, relative) {
        Ok((dir, leaf)) => unlink(&dir, &leaf, 0),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub fn write(root: &Path, relative: &Path, bytes: &[u8]) -> io::Result<()> {
    let (dir, leaf) = parent(root, relative)?;
    let temp = name(format!(".cleanup-{}", termbridge_common::paths::random_hex(12)).as_bytes())?;
    let fd = unsafe { libc::openat(dir.as_raw_fd(), temp.as_ptr(), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o600) };
    if fd < 0 { return Err(io::Error::last_os_error()); }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let result = file.write_all(bytes).and_then(|()| {
        if unsafe { libc::renameat(dir.as_raw_fd(), temp.as_ptr(), dir.as_raw_fd(), leaf.as_ptr()) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    });
    let _ = unlink(&dir, &temp, 0);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("tb-owned-{}", termbridge_common::paths::random_hex(8)));
            fs::create_dir_all(root.join("home/state/logs/t/1")).unwrap();
            fs::create_dir_all(root.join("outside")).unwrap();
            fs::set_permissions(root.join("outside"), fs::Permissions::from_mode(0o755)).unwrap();
            fs::write(root.join("outside/script"), b"unchanged").unwrap();
            fs::set_permissions(root.join("outside/script"), fs::Permissions::from_mode(0o755)).unwrap();
            Self(root)
        }
        fn check_outside(&self) {
            assert_eq!(fs::metadata(self.0.join("outside")).unwrap().permissions().mode() & 0o777, 0o755);
            assert_eq!(fs::read(self.0.join("outside/script")).unwrap(), b"unchanged");
            assert_eq!(fs::metadata(self.0.join("outside/script")).unwrap().permissions().mode() & 0o777, 0o755);
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn deletion_unlinks_symlinks_and_hardlinks_without_chmod_on_targets() {
        let f = Fixture::new();
        let dir = f.0.join("home/state/logs/t/1");
        symlink(f.0.join("outside"), dir.join("directory-link")).unwrap();
        symlink(f.0.join("outside/script"), dir.join("file-link")).unwrap();
        fs::hard_link(f.0.join("outside/script"), dir.join("hard-link")).unwrap();
        remove(&f.0.join("home"), Path::new("state/logs/t")).unwrap();
        assert!(!f.0.join("home/state/logs/t").exists());
        f.check_outside();
        for target in [f.0.join("outside"), f.0.join("missing")] {
            symlink(target, f.0.join("home/state/logs/t")).unwrap();
            remove(&f.0.join("home"), Path::new("state/logs/t")).unwrap();
            assert!(fs::symlink_metadata(f.0.join("home/state/logs/t")).is_err());
            f.check_outside();
        }
    }

    #[test]
    fn unsafe_ancestors_and_traversal_fail_closed_for_removal_and_index_writes() {
        let f = Fixture::new();
        symlink(f.0.join("outside"), f.0.join("home/state/commands")).unwrap();
        assert!(remove(&f.0.join("home"), Path::new("state/commands/script")).is_err());
        assert!(write(&f.0.join("home"), Path::new("state/commands/script"), b"changed").is_err());
        assert!(remove(&f.0.join("home"), Path::new("../outside")).is_err());
        f.check_outside();
    }

    #[test]
    fn deletion_repairs_directory_permissions_and_accepts_an_aliased_home() {
        let f = Fixture::new();
        let dir = f.0.join("home/state/logs/t/1");
        fs::write(dir.join("readonly"), b"data").unwrap();
        fs::set_permissions(dir.join("readonly"), fs::Permissions::from_mode(0o400)).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        symlink(f.0.join("home"), f.0.join("alias")).unwrap();
        let result = remove(&f.0.join("alias"), Path::new("state/logs/t"));
        // Restore permission even on failure so the test fixture is removable.
        if dir.exists() { let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)); }
        result.unwrap();
        f.check_outside();
    }

    #[test]
    fn inaccessible_directories_are_preserved_instead_of_chmod_by_path() {
        let f = Fixture::new();
        let dir = f.0.join("home/state/logs/t/1");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o000)).unwrap();
        let result = remove(&f.0.join("home"), Path::new("state/logs/t"));
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        f.check_outside();
    }

    #[test]
    fn replacing_a_directory_with_a_link_during_cleanup_never_reaches_outside() {
        let f = Fixture::new();
        let root = f.0.clone();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = stop.clone();
        let attacker = std::thread::spawn(move || {
            let target = root.join("home/state/logs/t/race");
            while !done.load(std::sync::atomic::Ordering::Relaxed) {
                let _ = fs::create_dir_all(&target);
                let _ = fs::remove_dir(&target);
                let _ = symlink(root.join("outside"), &target);
                let _ = fs::remove_file(&target);
            }
        });
        for _ in 0..200 {
            let _ = remove(&f.0.join("home"), Path::new("state/logs/t/race"));
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        attacker.join().unwrap();
        f.check_outside();
    }
}
