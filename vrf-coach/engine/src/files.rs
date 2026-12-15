//! Renaming a directory whose files were only just written (P6-1d).
use std::path::Path;
use std::time::{Duration, Instant};
use std::{fs, io, thread};

/// How long a rename waits for other programs to let go of the directory's files.
const PATIENCE: Duration = Duration::from_secs(10);

/// `fs::rename` for a directory of new files. Windows refuses to rename a directory while any program has a file below
/// it open, and antivirus software and the search indexer open new files right after they are written; they let go
/// within moments. So on Windows such a refusal is tried again for up to 10 s, unless `cancelled`. Every other error,
/// and every error on other systems, is returned at once.
pub fn rename_dir(from: &Path, to: &Path, cancelled: &dyn Fn() -> bool) -> io::Result<()> {
    retry(PATIENCE, cancelled, &held_open, || fs::rename(from, to))
}

/// ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION: what Windows answers while a file is in use.
fn held_open(e: &io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

fn retry(
    patience: Duration,
    cancelled: &dyn Fn() -> bool,
    again: &dyn Fn(&io::Error) -> bool,
    mut op: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    let start = Instant::now();
    let mut pause = Duration::from_millis(10);
    loop {
        match op() {
            Err(e) if again(&e) && !cancelled() && start.elapsed() < patience => {
                thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(250));
            }
            done => return done,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn busy() -> io::Error {
        io::ErrorKind::PermissionDenied.into()
    }
    fn is_busy(e: &io::Error) -> bool {
        e.kind() == io::ErrorKind::PermissionDenied
    }

    #[test]
    fn a_refused_rename_is_tried_again_until_it_works() {
        let tries = Cell::new(0);
        retry(Duration::from_secs(30), &|| false, &is_busy, || {
            tries.set(tries.get() + 1);
            if tries.get() < 4 { Err(busy()) } else { Ok(()) }
        })
        .unwrap();
        assert_eq!(tries.get(), 4);
    }

    #[test]
    fn a_rename_gives_up_on_cancel_on_another_error_and_when_its_time_is_over() {
        for (patience, cancelled, kind) in [
            (Duration::from_secs(30), true, io::ErrorKind::PermissionDenied),
            (Duration::from_secs(30), false, io::ErrorKind::NotFound),
            (Duration::ZERO, false, io::ErrorKind::PermissionDenied),
        ] {
            let tries = Cell::new(0);
            let result = retry(patience, &|| cancelled, &is_busy, || {
                tries.set(tries.get() + 1);
                Err(kind.into())
            });
            assert_eq!(result.unwrap_err().kind(), kind);
            assert_eq!(tries.get(), 1, "{kind:?}");
        }
    }

    /// The real thing: another handle holds a file below the directory for a moment, as an antivirus scan does.
    #[test]
    fn a_directory_is_renamed_once_its_open_file_is_closed() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("export"), dir.path().join("replay"));
        fs::create_dir(&from).unwrap();
        fs::write(from.join("a.parquet"), b"x").unwrap();
        let held = fs::File::open(from.join("a.parquet")).unwrap();
        if cfg!(windows) {
            // straight to stderr: the test runner does not hold it back, so the CI log shows what Windows does
            let direct = fs::rename(&from, &to);
            let _ = writeln!(io::stderr(), "windows: plain rename with a file below open: {direct:?}");
            if direct.is_ok() {
                fs::rename(&to, &from).unwrap();
            }
        }
        let closer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            drop(held);
        });
        rename_dir(&from, &to, &|| false).unwrap();
        closer.join().unwrap();
        assert_eq!(fs::read(to.join("a.parquet")).unwrap(), b"x");
        assert!(!from.exists());
    }
}
