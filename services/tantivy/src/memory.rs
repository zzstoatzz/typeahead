//! What this process holds in memory, sampled on a thread of its own. The
//! heap counts come from glibc, which locks each arena and walks its free
//! chunks to answer, so no request ever takes a sample: `latest` is the one
//! last taken.

use serde::Serialize;
use std::{sync::Mutex, thread, time::Duration};

const EVERY: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Sample {
    /// Resident memory no file backs.
    pub rss_anon_kb: u64,
    /// Resident memory that maps files, the index's segments among them.
    pub rss_file_kb: u64,
    /// Bytes allocated and not freed, in every arena. A freed chunk that a
    /// thread keeps in its own cache still counts here.
    pub malloc_in_use_bytes: u64,
    /// Bytes freed and kept by malloc.
    pub malloc_free_bytes: u64,
    /// How many pieces those are in: their size says whether the free memory
    /// is scattered or whole.
    pub malloc_free_chunks: u64,
    /// Allocations large enough to be mapped by themselves. Not in
    /// `malloc_in_use_bytes`; a free returns them to the system.
    pub malloc_mapped_bytes: u64,
    pub malloc_arenas: u64,
    /// How long malloc took to answer.
    pub sample_us: u64,
}

static LATEST: Mutex<Option<Sample>> = Mutex::new(None);

/// The last sample, or none before the first or where none can be taken.
pub fn latest() -> Option<Sample> {
    LATEST.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Samples for as long as the process runs. Does nothing off glibc.
pub fn report() {
    if sample().is_none() {
        return;
    }
    let spawned = thread::Builder::new().name("memory".into()).spawn(|| {
        loop {
            if let Some(taken) = sample() {
                let mut line = serde_json::to_value(&taken).unwrap_or_default();
                line["event"] = "memory".into();
                eprintln!("{line}");
                *LATEST.lock().unwrap_or_else(|e| e.into_inner()) = Some(taken);
            }
            thread::sleep(EVERY);
        }
    });
    if let Err(error) = spawned {
        eprintln!("{}", serde_json::json!({"event":"memory_report_failed","error":error.to_string()}));
    }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn sample() -> Option<Sample> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let started = std::time::Instant::now();
    let heap = heap(&malloc_info()?)?;
    Some(Sample {
        rss_anon_kb: field(&status, "RssAnon:")?,
        rss_file_kb: field(&status, "RssFile:")?,
        malloc_in_use_bytes: heap.in_use,
        malloc_free_bytes: heap.free,
        malloc_free_chunks: heap.free_chunks,
        malloc_mapped_bytes: heap.mapped,
        malloc_arenas: heap.arenas,
        sample_us: started.elapsed().as_micros() as u64,
    })
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn sample() -> Option<Sample> {
    None
}

/// What glibc writes about its arenas. `mallinfo2` has most of the same
/// numbers but not the arenas, and asking both walks the free chunks twice.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn malloc_info() -> Option<String> {
    let mut text = std::ptr::null_mut();
    let mut len = 0;
    // SAFETY: the stream owns `text` until it is closed, after which `text`
    // holds `len` bytes that are ours to free.
    unsafe {
        let stream = libc::open_memstream(&mut text, &mut len);
        if stream.is_null() {
            return None;
        }
        let written = libc::malloc_info(0, stream);
        let closed = libc::fclose(stream);
        let xml = (written == 0 && closed == 0).then(|| {
            String::from_utf8_lossy(std::slice::from_raw_parts(text.cast::<u8>(), len)).into_owned()
        });
        libc::free(text.cast());
        xml
    }
}

#[cfg(any(test, all(target_os = "linux", target_env = "gnu")))]
#[derive(Debug, PartialEq)]
struct Heap {
    in_use: u64,
    free: u64,
    free_chunks: u64,
    mapped: u64,
    arenas: u64,
}

/// Reads the totals, which follow the last arena.
#[cfg(any(test, all(target_os = "linux", target_env = "gnu")))]
fn heap(xml: &str) -> Option<Heap> {
    let (arenas, totals) = xml.rsplit_once("</heap>")?;
    let number = |element: &str, name: &str| -> Option<u64> {
        let line = totals.lines().find_map(|line| line.strip_prefix(element))?;
        line.split_once(name)?.1.split('"').nth(1)?.parse().ok()
    };
    let fast = r#"<total type="fast""#;
    let rest = r#"<total type="rest""#;
    let free = number(fast, "size=")? + number(rest, "size=")?;
    Some(Heap {
        in_use: number(r#"<system type="current""#, "size=")?.saturating_sub(free),
        free,
        free_chunks: number(fast, "count=")? + number(rest, "count=")?,
        mapped: number(r#"<total type="mmap""#, "size=")?,
        arenas: arenas.matches("<heap nr=").count() as u64,
    })
}

#[cfg(any(test, all(target_os = "linux", target_env = "gnu")))]
fn field(status: &str, name: &str) -> Option<u64> {
    let line = status.lines().find_map(|line| line.strip_prefix(name))?;
    line.split_whitespace().next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_named_line_of_the_status_file() {
        let status = "VmRSS:\t  180332 kB\nRssAnon:\t  171004 kB\nRssFile:\t    9328 kB\n";
        assert_eq!(field(status, "RssAnon:"), Some(171004));
        assert_eq!(field(status, "RssFile:"), Some(9328));
        assert_eq!(field(status, "RssShmem:"), None);
        assert_eq!(field("RssAnon:\n", "RssAnon:"), None);
    }

    #[test]
    fn reads_the_totals_and_not_an_arena() {
        let xml = r#"<malloc version="1">
<heap nr="0">
<total type="fast" count="9" size="900"/>
<total type="rest" count="9" size="900"/>
<system type="current" size="900"/>
</heap>
<heap nr="1">
</heap>
<total type="fast" count="6" size="672"/>
<total type="rest" count="1339171" size="1913023788"/>
<total type="mmap" count="12" size="21159936"/>
<system type="current" size="3901992960"/>
<system type="max" size="3901992960"/>
</malloc>
"#;
        let want = Heap {
            in_use: 1988968500,
            free: 1913024460,
            free_chunks: 1339177,
            mapped: 21159936,
            arenas: 2,
        };
        assert_eq!(heap(xml), Some(want));
        assert_eq!(heap("<malloc version=\"1\">\n</malloc>\n"), None);
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    fn a_sample_follows_what_is_allocated_and_freed() {
        const LEN: usize = 1000;
        const COUNT: usize = 50_000;
        let before = sample().unwrap();
        let mut held: Vec<Vec<u8>> = (0..COUNT).map(|_| vec![1; LEN]).collect();
        let full = sample().unwrap();
        assert!(full.malloc_in_use_bytes >= before.malloc_in_use_bytes + (LEN * COUNT) as u64);
        assert!(full.rss_anon_kb > before.rss_anon_kb);
        assert!(full.malloc_arenas >= 1);

        // Every other one, so that no free chunk can join its neighbour.
        let mut index = 0;
        held.retain(|_| {
            index += 1;
            index % 2 == 0
        });
        let holes = sample().unwrap();
        assert!(holes.malloc_free_bytes >= full.malloc_free_bytes + (LEN * COUNT / 2) as u64);
        assert!(holes.malloc_free_chunks >= full.malloc_free_chunks + (COUNT / 4) as u64);
        assert!(holes.malloc_in_use_bytes + (LEN * COUNT / 2) as u64 <= full.malloc_in_use_bytes);
        drop(held);
    }
}
