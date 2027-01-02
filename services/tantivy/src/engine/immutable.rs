//! A direct-mapped cache of immutable segment bytes. A new segment (even
//! after a merge) has a new UUID. A deletion only changes the live mask,
//! which the reader checks before consulting this cache. Never cache policy
//! decisions, eligibility or responses.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};
use tantivy::index::SegmentId;

type Key = (SegmentId, u32);
type Entry = (Key, Arc<str>);

pub(super) struct Cache(Vec<Mutex<Option<Entry>>>);
impl Cache {
    pub(super) fn new(size: usize) -> Self {
        Self((0..size).map(|_| Mutex::new(None)).collect())
    }
    pub(super) fn read(
        &self,
        key: Key,
        max_bytes: usize,
        load: impl FnOnce() -> Result<String>,
    ) -> Result<Arc<str>> {
        let mut hash = DefaultHasher::new();
        key.hash(&mut hash);
        let slot = &self.0[hash.finish() as usize % self.0.len()];
        if let Some((tag, value)) = slot.lock().unwrap().as_ref() {
            if *tag == key {
                return Ok(value.clone());
            }
        }
        // Never hold a lock across a disk read.
        let raw: Arc<str> = load()?.into();
        if raw.len() <= max_bytes {
            *slot.lock().unwrap() = Some((key, raw.clone()));
        }
        Ok(raw)
    }
}

/// Only the compile-time exclusions are immutable. Keep dynamic policy in
/// the normal candidate checks and never enumerate all actors here.
pub(super) fn exclusions(segment: &tantivy::SegmentReader, field: Field) -> Result<Arc<[u32]>> {
    use tantivy::DocSet;
    let index = segment.inverted_index(field)?;
    let mut docs = Vec::new();
    for handle in
        std::iter::once("handle.invalid").chain(QUARANTINED_HANDLES.iter().map(String::as_str))
    {
        let term = Term::from_field_text(field, &format!("e:{handle}"));
        if let Some(mut postings) = index.read_postings(&term, IndexRecordOption::Basic)? {
            while postings.doc() != TERMINATED {
                docs.push(postings.doc());
                postings.advance();
            }
        }
    }
    docs.sort_unstable();
    Ok(docs.into())
}

#[test]
fn collisions_and_oversize_values_are_misses() {
    let cache = Cache::new(1);
    let a = (SegmentId::generate_random(), 1);
    let b = (SegmentId::generate_random(), 1);
    assert_eq!(&*cache.read(a, 4, || Ok("one".into())).unwrap(), "one");
    assert_eq!(&*cache.read(a, 4, || panic!()).unwrap(), "one");
    assert_eq!(&*cache.read(b, 4, || Ok("large".into())).unwrap(), "large");
    assert!(cache.read(b, 4, || Err(Error::Deadline)).is_err());
    assert_eq!(&*cache.read(b, 4, || Ok("two".into())).unwrap(), "two");
    assert!(cache.read(a, 4, || Err(Error::Deadline)).is_err());
}
