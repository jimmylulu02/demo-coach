//! Cross-process ownership of the working directories an import creates in the cache (PERF-5b): `engine-job-*`
//! and a staged kept export. The App has no single-instance guard, so a second app process can sweep the same cache
//! (also through another spelling of it) while the first still imports into it, suspended overnight or stuck on a
//! slow read for hours. The owner therefore holds an OS advisory lock (`flock` on Unix, `LockFileEx` on Windows) on
//! a lock file inside each directory from right after creating it until it removes or publishes the directory; the
//! OS drops the lock when the owning process ends in any way (crash, kill, power loss), so a held lock means a live
//! owner. A sweep removes such a directory only if it can take the lock itself without waiting (`claim`).
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use fs4::fs_std::FileExt;

/// Name of the lock file inside an owned directory.
pub const LOCK_FILE: &str = "engine-owner.lock";

/// An exclusive lock on `<dir>/engine-owner.lock`. Dropping it unlocks and closes the file and leaves the file in
/// place (the owner is about to remove the directory, or a sweep is); `release_keep` also removes the file.
#[derive(Debug)]
pub struct OwnerLock {
    file: Option<File>,
    path: PathBuf,
}

impl OwnerLock {
    /// Mark a directory this process has just created as owned. None when the lock file cannot be created or the
    /// filesystem refuses the lock; the directory then has no lock file (one that was created is removed) and a
    /// sweep treats it like a directory made by an older build: by its age alone.
    pub fn acquire(dir: &Path) -> Option<OwnerLock> {
        let path = dir.join(LOCK_FILE);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .ok()?;
        match FileExt::try_lock_exclusive(&file) {
            Ok(true) => Some(OwnerLock {
                file: Some(file),
                path,
            }),
            _ => {
                drop(file);
                let _ = fs::remove_file(&path);
                None
            }
        }
    }

    /// Give up ownership of a directory that stays (its publish rename comes next). The lock file is removed while
    /// the lock is still held: removing an entry also refreshes the directory's modification time, so a sweep that
    /// takes the lock (or finds no lock file) after this moment sees a fresh directory and leaves it (`claim` is
    /// followed by a second age check). Then unlock and close, so no handle of ours is open inside the directory
    /// when it is renamed (Windows refuses to rename a directory with open files below it). If the file cannot be
    /// removed while held, the directory's time is refreshed with a short-lived marker instead and the removal is
    /// retried after closing; an error from that retry is returned and the directory keeps an unlocked lock file,
    /// which nothing reads.
    pub fn release_keep(mut self) -> io::Result<()> {
        let removed = fs::remove_file(&self.path);
        if removed.is_err() {
            if let Some(dir) = self.path.parent() {
                let touch = dir.join("engine-owner.touch");
                if fs::write(&touch, b"").is_ok() {
                    let _ = fs::remove_file(&touch);
                }
            }
        }
        self.unlock();
        match removed {
            Ok(()) => Ok(()),
            Err(_) => match fs::remove_file(&self.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            },
        }
    }

    fn unlock(&mut self) {
        if let Some(file) = self.file.take() {
            // Explicitly: Windows releases the locks of a closed handle only eventually.
            let _ = FileExt::unlock(&file);
        }
    }
}

impl Drop for OwnerLock {
    fn drop(&mut self) {
        self.unlock();
    }
}

/// What a sweep found in a leftover candidate's lock file.
#[derive(Debug)]
pub enum Claim {
    /// The lock is held: a running process owns the directory. Leave it.
    Busy,
    /// No lock file (a directory made before PERF-5b, or one whose owner could not lock): judge it by age alone.
    Unowned,
    /// The lock was free and is now held by the caller. The owner is gone, or has just given the directory up
    /// (`release_keep`): check its age again before removing it, then drop this lock before the removal.
    Claimed(OwnerLock),
}

/// Try to take a directory's lock without waiting. A lock path that is not a regular file (a symlink included) is
/// an error: the caller leaves the directory.
pub fn claim(dir: &Path) -> io::Result<Claim> {
    let path = dir.join(LOCK_FILE);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_file() => {}
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Claim::Unowned),
        Err(e) => return Err(e),
    }
    let file = match File::open(&path) {
        Ok(file) => file,
        // Removed by its owner between the two calls (`release_keep`): no lock file now.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Claim::Unowned),
        Err(e) => return Err(e),
    };
    if FileExt::try_lock_exclusive(&file)? {
        Ok(Claim::Claimed(OwnerLock {
            file: Some(file),
            path,
        }))
    } else {
        Ok(Claim::Busy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claimed(dir: &Path) -> &'static str {
        match claim(dir).unwrap() {
            Claim::Busy => "busy",
            Claim::Unowned => "unowned",
            Claim::Claimed(_) => "claimed",
        }
    }

    #[test]
    fn a_held_lock_is_busy_for_any_other_handle_and_free_once_dropped() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(claimed(dir.path()), "unowned");
        let lock = OwnerLock::acquire(dir.path()).expect("the lock");
        assert!(dir.path().join(LOCK_FILE).is_file());
        // a second handle (in this process, as from another process) cannot take it
        assert_eq!(claimed(dir.path()), "busy");
        assert!(OwnerLock::acquire(dir.path()).is_none(), "a second owner of one directory");
        drop(lock);
        assert!(dir.path().join(LOCK_FILE).is_file(), "dropping keeps the file for the remover");
        let Claim::Claimed(sweeper) = claim(dir.path()).unwrap() else { panic!("the dead owner's lock is not free") };
        assert_eq!(claimed(dir.path()), "busy", "a claim holds the lock");
        drop(sweeper);
        // after the claim is dropped, the directory (and its lock file) can be removed
        fs::remove_dir_all(dir.path()).unwrap();
    }

    #[test]
    fn release_keep_removes_the_lock_file_and_refreshes_the_directory_time() {
        let dir = tempfile::tempdir().unwrap();
        let lock = OwnerLock::acquire(dir.path()).unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(7 * 3600);
        #[cfg(unix)]
        File::open(dir.path()).unwrap().set_modified(old).unwrap();
        lock.release_keep().unwrap();
        assert!(!dir.path().join(LOCK_FILE).exists());
        assert_eq!(claimed(dir.path()), "unowned");
        let modified = fs::metadata(dir.path()).unwrap().modified().unwrap();
        assert!(modified > old + std::time::Duration::from_secs(3600), "the directory still looks old");
        // nothing of ours is open inside: the directory can be renamed (the publish step)
        let target = dir.path().with_file_name(format!("{}-published", dir.path().file_name().unwrap().to_string_lossy()));
        fs::rename(dir.path(), &target).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_lock_path_that_is_not_a_file_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join(LOCK_FILE)).unwrap();
        assert_eq!(claim(dir.path()).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }
}
