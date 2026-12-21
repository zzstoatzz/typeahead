//! Limits how fast merges write, so that a merge leaves the disk to searches.
use std::{
    fmt,
    fs::File,
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, Lock, MmapDirectory, TerminatingWrite,
    WatchCallback, WatchHandle, WritePtr,
    error::{DeleteError, LockError, OpenReadError, OpenWriteError},
};

/// The most one write passes on before it waits. Tantivy can hand over a whole
/// segment's stored documents, gigabytes, as a single slice.
const CHUNK_BYTES: usize = 256 * 1024;
/// How much a merge writes to one file between syncs. Left to the kernel, the
/// pages pile up in memory and reach the disk in one burst.
const SYNC_BYTES: usize = 8 * 1024 * 1024;

/// Time a merge spent reading, computing and syncing counts towards the wait
/// for its next write, up to this much. Beyond it, idle time earns nothing.
const CREDIT: Duration = Duration::from_secs(1);

/// One budget of bytes a second, shared by every merge that is running.
#[derive(Debug, Default)]
pub(super) struct Pace {
    /// 0 is no limit.
    bytes_per_second: AtomicU64,
    /// Set while merges have fallen behind and may write at full speed.
    lifted: AtomicBool,
    free_at: Mutex<Option<Instant>>,
}

impl Pace {
    pub(super) fn set(&self, bytes_per_second: u64) {
        self.bytes_per_second.store(bytes_per_second, Ordering::Relaxed);
    }
    pub(super) fn bytes_per_second(&self) -> u64 {
        self.bytes_per_second.load(Ordering::Relaxed)
    }
    pub(super) fn lifted(&self) -> bool {
        self.lifted.load(Ordering::Relaxed)
    }
    /// Returns whether this changed anything.
    pub(super) fn lift(&self, lifted: bool) -> bool {
        self.lifted.swap(lifted, Ordering::Relaxed) != lifted
    }
    fn limited(&self) -> bool {
        self.bytes_per_second() > 0
    }
    /// Book `bytes` at `now` and return how long to wait before writing more.
    fn book(&self, bytes: usize, now: Instant) -> Duration {
        let rate = self.bytes_per_second();
        if rate == 0 || self.lifted() {
            return Duration::ZERO;
        }
        let mut free_at = self.free_at.lock().unwrap_or_else(PoisonError::into_inner);
        let earliest = now.checked_sub(CREDIT).unwrap_or(now);
        let until = free_at.map_or(now, |at| at.max(earliest)) + Duration::from_secs_f64(bytes as f64 / rate as f64);
        *free_at = Some(until);
        until.saturating_duration_since(now)
    }
}

/// The index directory, with the files a merge writes held to `Pace`. Commits
/// write at full speed.
#[derive(Clone)]
pub(super) struct PacedDirectory {
    root: PathBuf,
    inner: MmapDirectory,
    pace: Arc<Pace>,
}

impl PacedDirectory {
    pub(super) fn open(root: PathBuf, pace: Arc<Pace>) -> Result<Self, tantivy::directory::error::OpenDirectoryError> {
        Ok(Self { inner: MmapDirectory::open(&root)?, root, pace })
    }
    /// The directory underneath, sharing its record of mapped files.
    pub(super) fn mmap(&self) -> MmapDirectory {
        self.inner.clone()
    }
}

impl fmt::Debug for PacedDirectory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PacedDirectory({:?})", self.root)
    }
}

/// Tantivy opens every file of a merge on the merge thread, though it writes
/// the stored documents from another.
fn on_merge_thread() -> bool {
    thread::current().name().is_some_and(|name| name.starts_with("merge_thread_"))
}

impl Directory for PacedDirectory {
    fn get_file_handle(&self, path: &Path) -> Result<Arc<dyn FileHandle>, OpenReadError> {
        self.inner.get_file_handle(path)
    }
    fn delete(&self, path: &Path) -> Result<(), DeleteError> {
        self.inner.delete(path)
    }
    fn exists(&self, path: &Path) -> Result<bool, OpenReadError> {
        self.inner.exists(path)
    }
    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        let inner = self.inner.open_write(path)?;
        if !self.pace.limited() || !on_merge_thread() {
            return Ok(inner);
        }
        let file = File::open(self.root.join(path))
            .map_err(|e| OpenWriteError::wrap_io_error(e, path.to_path_buf()))?;
        Ok(BufWriter::new(Box::new(PacedWriter { inner, file, pace: self.pace.clone(), unsynced: 0 })))
    }
    fn atomic_read(&self, path: &Path) -> Result<Vec<u8>, OpenReadError> {
        self.inner.atomic_read(path)
    }
    fn atomic_write(&self, path: &Path, data: &[u8]) -> io::Result<()> {
        self.inner.atomic_write(path, data)
    }
    fn sync_directory(&self) -> io::Result<()> {
        self.inner.sync_directory()
    }
    fn acquire_lock(&self, lock: &Lock) -> Result<DirectoryLock, LockError> {
        self.inner.acquire_lock(lock)
    }
    fn watch(&self, callback: WatchCallback) -> tantivy::Result<WatchHandle> {
        self.inner.watch(callback)
    }
}

struct PacedWriter {
    inner: WritePtr,
    /// The file `inner` writes, opened again because `inner` cannot be synced
    /// before it ends.
    file: File,
    pace: Arc<Pace>,
    unsynced: usize,
}

impl Write for PacedWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(&data[..data.len().min(CHUNK_BYTES)])?;
        self.unsynced += written;
        if self.unsynced >= SYNC_BYTES {
            self.inner.flush()?;
            self.file.sync_data()?;
            self.unsynced = 0;
        }
        thread::sleep(self.pace.book(written, Instant::now()));
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl TerminatingWrite for PacedWriter {
    fn terminate_ref(&mut self, token: AntiCallToken) -> io::Result<()> {
        self.inner.terminate_ref(token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written_by(thread_name: &str, rate: u64, bytes: usize) -> Duration {
        let root = tempfile::tempdir().unwrap();
        let pace = Arc::new(Pace::default());
        pace.set(rate);
        let directory = PacedDirectory::open(root.path().to_path_buf(), pace).unwrap();
        let data = (0..bytes).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        let path = Path::new("a.store");
        let begun = Instant::now();
        thread::scope(|scope| {
            thread::Builder::new()
                .name(thread_name.into())
                .spawn_scoped(scope, || {
                    let mut file = directory.open_write(path).unwrap();
                    // as the document store does it: opened here, written elsewhere
                    thread::scope(|other| {
                        other.spawn(|| file.write_all(&data).unwrap());
                    });
                    file.terminate().unwrap();
                })
                .unwrap();
        });
        let elapsed = begun.elapsed();
        assert!(std::fs::read(root.path().join(path)).unwrap() == data);
        elapsed
    }

    #[test]
    fn a_merge_writes_a_single_large_slice_at_the_set_rate_and_whole() {
        let bytes = SYNC_BYTES + SYNC_BYTES / 2 + 7;
        let elapsed = written_by("merge_thread_0", bytes as u64 * 2, bytes);
        assert!(elapsed >= Duration::from_millis(480), "{elapsed:?}");
    }

    #[test]
    fn only_merges_are_held_to_the_rate() {
        // at this rate the file would take over an hour
        let elapsed = written_by("thrd-tantivy-index0", 1024, 4 * 1024 * 1024);
        assert!(elapsed < Duration::from_secs(60), "{elapsed:?}");
    }

    #[test]
    fn merges_running_together_share_one_rate_and_only_a_second_of_idle_time_counts() {
        let pace = Pace::default();
        let now = Instant::now();
        assert_eq!(pace.book(1000, now), Duration::ZERO);
        pace.set(1000);
        assert_eq!(pace.book(1000, now), Duration::from_secs(1));
        assert_eq!(pace.book(500, now), Duration::from_millis(1500));
        // the 400 ms a merge then spent working are not waited for again
        let worked = now + Duration::from_millis(1900);
        assert_eq!(pace.book(1000, worked), Duration::from_millis(600));
        let later = now + Duration::from_secs(60);
        assert_eq!(pace.book(1000, later), Duration::ZERO);
        assert_eq!(pace.book(1000, later), Duration::from_secs(1));
    }

    #[test]
    fn merges_that_fell_behind_are_not_held_back_until_they_catch_up() {
        let pace = Pace::default();
        let now = Instant::now();
        pace.set(1000);
        assert!(pace.lift(true));
        assert!(!pace.lift(true));
        assert_eq!(pace.book(1_000_000, now), Duration::ZERO);
        assert!(pace.lift(false));
        assert_eq!(pace.book(1000, now), Duration::from_secs(1));
    }
}
