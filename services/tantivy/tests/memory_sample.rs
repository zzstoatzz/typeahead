//! The heap counts are the whole process's, so this runs in a test binary of
//! its own: another test freeing memory at the same time would move them.

#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn a_sample_follows_what_is_allocated_and_freed() {
    use typeahead_tantivy::memory::sample;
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
