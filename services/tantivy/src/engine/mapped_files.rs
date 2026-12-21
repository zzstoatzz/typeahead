//! Keeps Tantivy's record of mapped files to the files the index still has.
//!
//! An `MmapDirectory` remembers every file it maps so that a second open
//! shares the mapping, and in 0.27.0 it forgets one only when that path is
//! opened again. A segment's name is never used twice, so each commit left
//! about 27 entries behind for good: slot B's engine held over 500 MB of them
//! after a week. `get_cache_info` is the one public call that drops the entries
//! nothing has open.
use serde::Serialize;
use std::sync::{Mutex, PoisonError};
use tantivy::directory::MmapDirectory;

/// Files each directory had mapped when the last batch was applied.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct MappedFiles {
    pub writer: usize,
    pub search: usize,
}

#[derive(Default)]
pub(super) struct Directories {
    /// The writer's and the reader's; none for an index in memory.
    open: Option<(MmapDirectory, MmapDirectory)>,
    kept: Mutex<MappedFiles>,
}

impl Directories {
    pub(super) fn new(writer: MmapDirectory, search: MmapDirectory) -> Self {
        let directories = Self { open: Some((writer, search)), kept: Mutex::default() };
        directories.forget_closed();
        directories
    }
    /// Costs a walk of the entries, which are the open files and those closed
    /// since the last call.
    pub(super) fn forget_closed(&self) {
        let Some((writer, search)) = &self.open else {
            return;
        };
        let kept = MappedFiles {
            writer: writer.get_cache_info().mmapped.len(),
            search: search.get_cache_info().mmapped.len(),
        };
        *self.kept.lock().unwrap_or_else(PoisonError::into_inner) = kept;
    }
    pub(super) fn kept(&self) -> MappedFiles {
        *self.kept.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
