//! What the engine holds must follow the files it has open, not the files it
//! has ever opened. The heap counts are the whole process's, so this runs in a
//! test binary of its own.
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{io::Cursor, path::Path};
use typeahead_tantivy::{
    actor::Actor,
    engine::{Engine, ImportOptions, MergeSettings, import},
};

const WRITER_MEMORY: usize = 32 * 1024 * 1024;

fn open(data: &Path) -> Engine {
    let input = format!(
        "{}\n{}\n",
        json!({"type":"manifest","build_id":"fixture-mapped","source_watermark":100,"actor_count":0,"source_actor_count":0,"partial":true}),
        json!({"type":"end","build_id":"fixture-mapped","actor_count":0,"actors_sha256":format!("{:x}", Sha256::digest(b""))})
    );
    let options = ImportOptions { writer_memory: WRITER_MEMORY, ..ImportOptions::default() };
    import(data, Cursor::new(input), None, options, true).unwrap();
    let mut engine = Engine::open(data, WRITER_MEMORY).unwrap();
    // the settings a slot passes (deploy/slot/fly.toml)
    engine
        .set_merge_settings(MergeSettings {
            min_segments: 3,
            level_log_size: 3.0,
            min_layer_size: 1000,
            delete_ratio: 0.2,
            max_docs: 1_000_000_000,
        })
        .unwrap();
    engine
}

/// Rewrite the same few actors, one commit for each version.
fn commit(engine: &Engine, versions: std::ops::Range<u64>) {
    for version in versions {
        let actors = (0..4)
            .map(|n| {
                serde_json::from_value::<Actor>(json!({"did":format!("did:fixture:{n}"),"handle":format!("u{n}v{version}.test"),"quality_score":1.0,"version":version})).unwrap()
            })
            .collect();
        engine.apply(actors, None, None, None).unwrap();
    }
}

/// Linux's own memory filesystem where there is one: thousands of commits wait
/// on a disk for minutes.
fn directory() -> tempfile::TempDir {
    let memory = Path::new("/dev/shm");
    if memory.is_dir() { tempfile::tempdir_in(memory) } else { tempfile::tempdir() }.unwrap()
}

#[test]
fn commits_and_merges_leave_nothing_behind_for_the_files_they_replaced() {
    let dir = directory();
    let engine = open(dir.path());
    commit(&engine, 101..601);
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // the least held over a hundred commits, since a merge in flight holds
        // a megabyte or more of its own
        let least_held = |from: u64| {
            (from..from + 100)
                .map(|version| {
                    commit(&engine, version..version + 1);
                    let sample = typeahead_tantivy::memory::sample().unwrap();
                    sample.malloc_in_use_bytes + sample.malloc_mapped_bytes
                })
                .min()
                .unwrap()
        };
        let before = least_held(601);
        commit(&engine, 701..2601);
        // 2.9 KB a commit when closed files are never forgotten
        let grown = least_held(2601).saturating_sub(before);
        assert!(grown < 2_000_000, "2000 commits left {grown} bytes behind");
    }
    // six files and a delete list for each segment, and none held by the
    // writer unless a merge is reading them
    let mapped = engine.mapped_files();
    let segments = engine.snapshot().searcher.segment_readers().len();
    assert!((1..=segments * 7).contains(&mapped.search), "{mapped:?} for {segments} segments");
    assert!(mapped.writer <= 200, "{mapped:?}");
}
