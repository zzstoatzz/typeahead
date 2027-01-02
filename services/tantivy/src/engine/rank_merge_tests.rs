use super::*;
use std::{io::Cursor, thread};

fn row(n: usize) -> Actor {
    let local = n % 3 == 0;
    serde_json::from_value(json!({
        "did":format!("did:fixture:{n:06}"),
        "handle":if n % 64 < 2 { "needle.fixture.test".to_owned() } else if n%64==2 { "needle.fixture.test.long".to_owned() } else { format!("needle{n}.fixture.test") },
        "display_name":if n<70 {"日本 東京 本太"} else if n==70 {"名前日本太郎"} else {"Rank Needle"},
        "quality_score":if n<70 {10000.0+n as f32} else if n==70 {-100.0} else if n%64==5 || n%64==6 {16777216.0} else {((n*37)%81) as f32-40.0},
        "pds":if local {"https://local.test"} else {"https://remote.test"},
        "hidden":n%11==0,"version":100,
        "labels":if n>=70 && n%13==0 {json!([{"src":"did:plc:ar7c4by46qjdydhdevvrndac","val":"!hide"}])} else {json!([])},
    })).unwrap()
}
fn apply(engine: &Engine, rows: Vec<Actor>, policy: Option<Value>) {
    let dids = rows.iter().map(|a| a.did.clone()).collect::<Vec<_>>();
    let state = engine.source_state(dids, false).unwrap();
    let revision = state["source_observation_revision"].as_u64().unwrap();
    let request = SourceReconcile {
        actors: rows,
        expected_documents: serde_json::from_value(state["actors"].clone()).unwrap(),
        expected_source_cursor: state["source_cursor"].clone(),
        source_cursor: json!({"round":revision+1}),
        expected_observation_revision: revision,
        batch_id: format!("{revision:064x}"),
        watermark: None,
        policy_snapshot: policy,
        relay_event_at: None,
    };
    engine.reconcile_source(request).unwrap();
}
fn fixture(segments: usize) -> (tempfile::TempDir, Engine, Vec<Actor>) {
    let directory = tempfile::tempdir().unwrap();
    let empty_hash = format!("{:x}", Sha256::digest(b""));
    let input = format!(
        "{}\n{}\n",
        json!({"type":"manifest","build_id":"fixture-rank-merge","source_watermark":100,"actor_count":0,"source_actor_count":0,"partial":true}),
        json!({"type":"end","build_id":"fixture-rank-merge","actor_count":0,"actors_sha256":empty_hash})
    );
    import(
        directory.path(),
        Cursor::new(input),
        None,
        ImportOptions { writer_memory: 32 * 1024 * 1024, batch_size: 64, ..ImportOptions::default() },
        true,
    )
    .unwrap();
    let mut engine = Engine::open(directory.path(), 32 * 1024 * 1024).unwrap();
    engine.allow_partial = true;
    engine.allow_stale = true;
    engine
        .writer
        .lock()
        .unwrap()
        .writer
        .set_merge_policy(Box::new(NoMergePolicy));
    let rows = (0..segments * 64).map(row).collect::<Vec<_>>();
    let policy = json!({"schema_version":1,"source_observed_at":epoch(),"complete":true,"blocked_domains":[],"overrides":rows.iter().filter(|a|a.did[12..].parse::<usize>().unwrap()%19==0).map(|a|json!({"did":a.did,"action":"show"})).collect::<Vec<_>>()});
    for batch in rows.chunks(64) {
        apply(&engine, batch.to_vec(), Some(policy.clone()));
    }
    assert_eq!(engine.snapshot().searcher.segment_readers().len(), segments);
    (directory, engine, rows)
}
fn expected(
    rows: &[Actor],
    q: &str,
    limit: usize,
    pds: Option<&str>,
    preference: Option<&str>,
    first: bool,
    bonus: f32,
) -> Vec<String> {
    let tokens = q
        .to_ascii_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut candidates = rows
        .iter()
        .filter(|a| {
            let n = a.did[12..].parse::<usize>().unwrap();
            let hidden = if n % 19 == 0 {
                false
            } else {
                n >= 70 && n % 13 == 0
            };
            if hidden || a.deleted || pds.is_some_and(|host| a.pds != format!("https://{host}")) {
                return false;
            }
            if q == "日本太" {
                return a.display_name.contains(q);
            }
            let display = a.display_name.to_ascii_lowercase();
            let display_match = tokens
                .iter()
                .all(|t| display.split_whitespace().any(|w| w.starts_with(t)));
            display_match || (tokens.len() == 1 && a.handle.starts_with(q))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|a, b| {
        let local = |a: &Actor| preference.is_some_and(|h| a.pds == format!("https://{h}"));
        let prefix = |a: &Actor| tokens.len() == 1 && a.handle != q && a.handle.starts_with(q);
        let score = |a: &Actor| {
            f64::from(a.quality_score)
                + if local(a) { f64::from(bonus) } else { 0.0 }
                + if prefix(a) { f64::from(HANDLE_PREFIX_BONUS) } else { 0.0 }
        };
        (a.handle != q, !(first && local(a)))
            .cmp(&(b.handle != q, !(first && local(b))))
            .then_with(|| score(b).total_cmp(&score(a)))
            .then_with(|| a.did.cmp(&b.did))
    });
    candidates
        .into_iter()
        .take(limit)
        .map(|a| a.did.clone())
        .collect()
}

fn small_index(actors: &[(&str, &str, &str, f32)]) -> (tempfile::TempDir, Engine) {
    let directory = tempfile::tempdir().unwrap();
    let empty_hash = format!("{:x}", Sha256::digest(b""));
    let input = format!(
        "{}\n{}\n",
        json!({"type":"manifest","build_id":"fixture-handle-prefix","source_watermark":100,"actor_count":0,"source_actor_count":0,"partial":true}),
        json!({"type":"end","build_id":"fixture-handle-prefix","actor_count":0,"actors_sha256":empty_hash})
    );
    import(directory.path(), Cursor::new(input), None, ImportOptions::default(), true).unwrap();
    let mut engine = Engine::open(directory.path(), 32 * 1024 * 1024).unwrap();
    engine.allow_partial = true;
    engine.allow_stale = true;
    let rows = actors
        .iter()
        .map(|(did, handle, name, score)| {
            serde_json::from_value(json!({"did":did,"handle":handle,"display_name":name,"quality_score":score,
                "pds":"https://pds.test","hidden":false,"version":100,"labels":[]}))
            .unwrap()
        })
        .collect();
    let policy = json!({"schema_version":1,"source_observed_at":epoch(),"complete":true,"blocked_domains":[],"overrides":[]});
    apply(&engine, rows, Some(policy));
    (directory, engine)
}

#[test]
fn a_handle_start_wins_and_a_domain_segment_needs_a_dot() {
    let (_directory, engine) = small_index(&[
        ("did:fixture:aoc", "aoc.bsky.social", "Alexandria Ocasio-Cortez", 900.0),
        ("did:fixture:sam", "sam.test", "Sam", 300.0),
        ("did:fixture:sarah", "big.test", "Sarah", 340.0),
        ("did:fixture:sun", "sunny.test", "Sun", 100.0),
        ("did:fixture:huge", "huge.test", "Sunday Paper", 1000.0),
    ]);
    let handles = |q: &str| {
        engine
            .search(q, 10, None, None, false, None)
            .unwrap()
            .actors
            .into_iter()
            .map(|a| a.handle)
            .collect::<Vec<_>>()
    };
    // .bsky.social does not make aoc a match for "s"; sam.test starts with
    // the query and passes the bigger name match; a far bigger name match
    // still wins
    assert_eq!(handles("s"), ["huge.test", "sam.test", "big.test", "sunny.test"]);
    assert_eq!(handles("su"), ["huge.test", "sunny.test"]);
    // with a dot, the segment after it is a match again
    assert_eq!(handles("bsky.s"), ["aoc.bsky.social"]);
    // an exact handle comes first whatever its score
    assert_eq!(handles("sunny.test"), ["sunny.test"]);
}

#[test]
fn a_relaxed_long_prefix_answers_exactly_what_its_range_does() {
    let mut actors = vec![];
    let words = ["Chris", "Christopher", "Christine", "Chri", "Chrome", "Chrisw", "Wren", "Robin"];
    for n in 0..120usize {
        let handle = match n % 5 {
            0 => format!("chris{n}.example.test"),
            1 => format!("christine{n}.x.test"),
            2 => format!("chri{n}.example.test"),
            3 => format!("wren{n}.chrisw.test"),
            _ => format!("other{n}.christo.test"),
        };
        let name = format!("{} {}", words[n % words.len()], words[(n * 7 + 3) % words.len()]);
        actors.push((format!("did:fixture:{n:04}"), handle, name, ((n * 37) % 101) as f32));
    }
    let rows = actors.iter().map(|(d, h, n, s)| (d.as_str(), h.as_str(), n.as_str(), *s)).collect::<Vec<_>>();
    let (_directory, mut engine) = small_index(&rows);
    let queries = [
        "chris", "christ", "christo", "christop", "christine1", "chrisw", "chrisw.t", "chris wren", "wren chris",
        "christopher robin", "chri", "chrom", "christo.test", "example.te", "x.test", "wren1", "nomatch",
    ];
    let search = |engine: &Engine, q: &str| {
        engine.search(q, 100, None, None, false, None).unwrap().actors.into_iter().map(|a| a.did).collect::<Vec<_>>()
    };
    let ranges = queries.map(|q| search(&engine, q));
    engine.relax_after_terms = 0;
    let relaxed = queries.map(|q| search(&engine, q));
    assert_eq!(ranges, relaxed);
    assert!(!ranges[2].is_empty() && ranges[2].len() < ranges[10].len());
    assert!(ranges[16].is_empty());
    // a relaxed key that runs out of candidates falls back to its range
    engine.max_candidates = 30;
    assert!(matches!(engine.search_with("christop", 100, None, None, false, None, Some(0), None), Err(Error::Budget)));
    assert_eq!(search(&engine, "christop"), ranges[3]);
}

fn set_plan_version(data: &Path, plan: &str) {
    let index = Index::open_in_dir(data.join("index")).unwrap();
    let mut metadata = load_metadata(&index).unwrap();
    metadata.plan_version = plan.into();
    let mut writer = index.writer_with_num_threads::<TantivyDocument>(1, 15 * 1024 * 1024).unwrap();
    commit(&mut writer, &mut metadata).unwrap();
}

#[test]
fn rekey_rewrites_an_older_plan_and_keeps_its_answers() {
    let (directory, engine, rows) = fixture(3);
    let queries = ["needle", "needle12", "needle.fixture.test", "fixture.te", "rank needl", "日本"];
    let before = queries
        .map(|q| engine.search(q, 20, None, None, false, None).unwrap().actors.into_iter().map(|a| a.did).collect::<Vec<_>>());
    let documents = engine.snapshot().searcher.num_docs();
    drop(engine);
    set_plan_version(directory.path(), "complete-prefix-groups-v1");
    let options = ImportOptions { writer_memory: 32 * 1024 * 1024, batch_size: 64, ..ImportOptions::default() };
    let metadata = rekey(directory.path(), options).unwrap();
    assert_eq!(metadata.plan_version, normalizer::plan_version());
    assert!(directory.path().join("index.complete-prefix-groups-v1/meta.json").exists());
    assert!(!directory.path().join("index.rekey").exists());
    let mut engine = Engine::open(directory.path(), 32 * 1024 * 1024).unwrap();
    engine.allow_partial = true;
    engine.allow_stale = true;
    let g = engine.snapshot();
    assert_eq!(g.searcher.num_docs(), documents);
    assert_eq!(g.searcher.segment_readers().len(), 1);
    assert_eq!(g.metadata.source_cursor, metadata.source_cursor);
    assert_eq!(g.metadata.plan_version, normalizer::plan_version());
    drop(g);
    let after = queries
        .map(|q| engine.search(q, 20, None, None, false, None).unwrap().actors.into_iter().map(|a| a.did).collect::<Vec<_>>());
    assert_eq!(before, after);
    assert!(!before[1].is_empty() && !before[4].is_empty());
    apply(&engine, vec![rows[1].clone()], None);
    drop(engine);
    assert!(rekey(directory.path(), options).unwrap_err().to_string().contains("already uses this plan"));
}

#[test]
fn a_prefix_longer_than_the_indexed_prefixes_finds_the_same_accounts() {
    let (_directory, engine) = small_index(&[
        ("did:fixture:a", "zzstoatzz.io", "Nate", 500.0),
        ("did:fixture:b", "zzstoatz.example.test", "Stoat Wrangler", 400.0),
        ("did:fixture:c", "zzz.longdomain.example", "Wranglerless", 300.0),
        ("did:fixture:d", "other.test", "Wrangle", 200.0),
    ]);
    let handles = |q: &str| {
        engine
            .search(q, 10, None, None, false, None)
            .unwrap()
            .actors
            .into_iter()
            .map(|a| a.handle)
            .collect::<Vec<_>>()
    };
    // handle prefixes past the indexed four characters
    assert_eq!(handles("zzstoa"), ["zzstoatzz.io", "zzstoatz.example.test"]);
    assert_eq!(handles("zzstoatzz"), ["zzstoatzz.io"]);
    assert_eq!(handles("zzstoatz.ex"), ["zzstoatz.example.test"]);
    // a word prefix and a whole word of a display name
    assert_eq!(handles("wrangl"), ["zzstoatz.example.test", "zzz.longdomain.example", "other.test"]);
    assert_eq!(handles("wrangler"), ["zzstoatz.example.test", "zzz.longdomain.example"]);
    // the account with both words first, then those with one
    assert_eq!(
        handles("stoat wrangl"),
        ["zzstoatz.example.test", "zzz.longdomain.example", "other.test"]
    );
    // a domain suffix past four characters needs its dot, as before
    assert_eq!(handles("longdomain.ex"), ["zzz.longdomain.example"]);
    assert!(handles("longdomain").is_empty());
}

#[test]
fn independent_segment_oracle_and_ranked_hydration_work() {
    let mut evidence = Vec::new();
    for segment_count in [8, 32] {
        let (_directory, mut engine, mut rows) = fixture(segment_count);
        let mut comparisons = 0;
        for q in [
            "needle",
            "Rank Need",
            "needle.fixture.test",
            "日本太",
            "absent",
        ] {
            for limit in [1, 10, 50, 100] {
                for (scope, preferred, first, bonus) in [
                    (None, None, false, 0.0),
                    (Some("local.test"), None, false, 0.0),
                    (None, Some("local.test"), true, 0.0),
                    (None, Some("local.test"), false, 8.0),
                    (None, Some("remote.test"), false, 1000.0),
                ] {
                    let oracle = expected(&rows, q, limit, scope, preferred, first, bonus);
                    let mut previous = None;
                    for strategy in [
                        RetrievalStrategy::PerSegment,
                        RetrievalStrategy::GlobalMerge,
                    ] {
                        engine.retrieval = strategy;
                        let result = engine
                            .search(q, limit, scope, preferred, first, Some(bonus))
                            .unwrap();
                        let ids = result
                            .actors
                            .iter()
                            .map(|a| a.did.clone())
                            .collect::<Vec<_>>();
                        assert_eq!(
                            ids,
                            oracle,
                            "segments={segment_count},q={q},limit={limit},strategy={}",
                            strategy.name()
                        );
                        if let Some(old) = &previous {
                            assert_eq!(&ids, old);
                        }
                        previous = Some(ids);
                        comparisons += 1;
                    }
                }
            }
        }
        engine.retrieval = RetrievalStrategy::PerSegment;
        let baseline = engine
            .search("needle", 10, None, None, false, None)
            .unwrap();
        engine.retrieval = RetrievalStrategy::GlobalMerge;
        let merged = engine
            .search("needle", 10, None, None, false, None)
            .unwrap();
        assert!(merged.hydrated_candidates < baseline.hydrated_candidates);
        evidence.push(json!({"segments":segment_count,"actors":rows.len(),"independent_oracle_comparisons":comparisons,
            "baseline":{"visited":baseline.visited,"hydrated":baseline.hydrated_candidates,"rank_head_reads":baseline.rank_head_reads,"scorers_opened":baseline.scorers_opened},
            "global_merge":{"visited":merged.visited,"hydrated":merged.hydrated_candidates,"rank_head_reads":merged.rank_head_reads,"scorers_opened":merged.scorers_opened,"segments_visited":merged.segments_visited,"segments_hydrated":merged.segments_hydrated}}));
        // A newer document removes the matching old segment row; deleted scorers never count as accepted.
        rows[100].handle = "renamed.fixture.test".into();
        rows[100].display_name = "Renamed".into();
        rows[101].deleted = true;
        rows[101].handle = String::new();
        apply(&engine, vec![rows[100].clone(), rows[101].clone()], None);
        for strategy in [
            RetrievalStrategy::PerSegment,
            RetrievalStrategy::GlobalMerge,
        ] {
            engine.retrieval = strategy;
            assert_eq!(
                engine
                    .search("needle", 100, None, None, false, None)
                    .unwrap()
                    .actors
                    .iter()
                    .map(|a| a.did.clone())
                    .collect::<Vec<_>>(),
                expected(&rows, "needle", 100, None, None, false, 0.0)
            );
            engine.max_candidates = 5;
            assert!(matches!(
                engine.search("日本太", 10, None, None, false, None),
                Err(Error::Budget)
            ));
            engine.max_candidates = 10000;
        }
        let mut bad = row(segment_count * 64 + 1);
        bad.handle = "unsupported.fixture.test".into();
        bad.labels =
            json!([{"src":"did:plc:ar7c4by46qjdydhdevvrndac","val":"!hide","exp":"not-a-date"}]);
        apply(&engine, vec![bad], None);
        for strategy in [
            RetrievalStrategy::PerSegment,
            RetrievalStrategy::GlobalMerge,
        ] {
            engine.retrieval = strategy;
            assert!(matches!(
                engine.search("unsupported", 10, None, None, false, None),
                Err(Error::NotReady)
            ));
        }
    }
    println!(
        "RANK_MERGE_WORK={}",
        json!({"synthetic":true,"timing_claim":false,"fixtures":evidence})
    );
    if let Ok(path) = std::env::var("TA_RANK_MERGE_RECEIPT") {
        fs::write(
            path,
            serde_json::to_vec_pretty(
                &json!({"passed":true,"synthetic":true,"timing_claim":false,"fixtures":evidence}),
            )
            .unwrap(),
        )
        .unwrap();
    }
}

#[test]
fn rewritten_accounts_leave_nothing_to_read_at_the_front_of_a_list() {
    let (_directory, mut engine, mut rows) = fixture(8);
    engine.retrieval = RetrievalStrategy::GlobalMerge;
    let mut best = (0..rows.len()).collect::<Vec<_>>();
    best.sort_by(|a, b| rows[*b].quality_score.total_cmp(&rows[*a].quality_score));
    let before = engine.search("needle", 5, None, None, false, None).unwrap();
    // every account in the better half is written again, now below the others
    let rewritten = best
        .into_iter()
        .take(rows.len() / 2)
        .map(|n| {
            rows[n].quality_score = -1000.0 - n as f32;
            rows[n].clone()
        })
        .collect::<Vec<_>>();
    apply(&engine, rewritten, None);
    let after = engine.search("needle", 5, None, None, false, None).unwrap();
    assert_eq!(
        after.actors.iter().map(|a| a.did.clone()).collect::<Vec<_>>(),
        expected(&rows, "needle", 5, None, None, false, 0.0)
    );
    assert!(
        after.rank_head_reads <= before.rank_head_reads + 8,
        "{} ranks read, {} before the rewrite",
        after.rank_head_reads,
        before.rank_head_reads
    );
}

#[test]
fn global_merge_captured_generation_survives_concurrent_commits() {
    let (_directory, mut engine, _rows) = fixture(8);
    engine.retrieval = RetrievalStrategy::GlobalMerge;
    let mut atomic = row(10000);
    atomic.handle = "atomic.fixture.test".into();
    atomic.display_name = "Atomic A".into();
    apply(&engine, vec![atomic.clone()], None);
    let engine = Arc::new(engine);
    let reader = engine.clone();
    let task = thread::spawn(move || {
        for _ in 0..100 {
            let result = reader
                .search("atomic.fixture.test", 1, None, None, false, None)
                .unwrap();
            assert_eq!(result.actors.len(), 1);
            assert!(result.actors[0].display_name.starts_with("Atomic "));
        }
    });
    for n in 0..12 {
        atomic.display_name = format!("Atomic {n}");
        apply(&engine, vec![atomic.clone()], None);
    }
    task.join().unwrap();
}


#[test]
fn bulk_worker_and_segment_settings_preserve_results_and_live_updates() {
    let rows = (0..384).map(row).collect::<Vec<_>>();
    let mut body = Vec::new();
    for actor in &rows {
        serde_json::to_writer(&mut body, actor).unwrap();
        body.push(b'\n');
    }
    let hash = format!("{:x}", Sha256::digest(&body));
    let input = format!("{}\n{}{}\n",
        json!({"type":"manifest","build_id":"bulk-settings","source_watermark":100,
            "actor_count":rows.len(),"source_actor_count":rows.len(),"partial":false}),
        String::from_utf8(body).unwrap(),
        json!({"type":"end","build_id":"bulk-settings","actor_count":rows.len(),"actors_sha256":hash}));
    let policy = json!({"schema_version":1,"source_observed_at":epoch(),"complete":true,
        "blocked_domains":[],"overrides":[]});
    let mut outputs = Vec::new();
    for (threads, segments) in [(1, 1), (2, 4), (4, 8)] {
        let directory = tempfile::tempdir().unwrap();
        let options = ImportOptions {writer_memory:128*1024*1024, batch_size:64,
            indexing_threads:threads, final_segments:segments};
        let metadata = import(directory.path(), Cursor::new(&input), None, options, false).unwrap();
        assert!(metadata.import_complete && metadata.full_source);
        let mut engine = Engine::open(directory.path(), 32*1024*1024).unwrap();
        engine.allow_stale = true;
        engine.retrieval = RetrievalStrategy::GlobalMerge;
        assert!(engine.snapshot().searcher.segment_readers().len() <= segments);
        apply(&engine, Vec::new(), Some(policy.clone()));
        let queries = |engine: &Engine| {
            let mut result = Vec::new();
            for query in ["needle", "needle.fixture.test", "日本太", "rank needle", "absent"] {
                for scope in [None, Some("local.test"), Some("remote.test")] {
                    for limit in [1, 8, 32] {
                        let answer = engine.search(query, limit, scope, Some("local.test"), true, Some(7.0)).unwrap();
                        result.push(answer.actors.iter().map(|a|a.public()).collect::<Vec<_>>());
                    }
                }
            }
            result
        };
        let initial = queries(&engine);
        let mut renamed = rows[2].clone();
        renamed.display_name = "Renamed Actor".into();
        renamed.pds = "https://remote.test".into();
        renamed.version = 101;
        apply(&engine, vec![renamed.clone()], None);
        assert_eq!(engine.search("Renamed Actor", 8, Some("remote.test"), None, false, None).unwrap().actors[0].did, rows[2].did);
        assert!(engine.search("Renamed Actor", 8, Some("local.test"), None, false, None).unwrap().actors.is_empty());
        renamed.version = 102;
        renamed.deleted = true;
        apply(&engine, vec![renamed], None);
        let changed = queries(&engine);
        assert!(engine.search("Renamed Actor", 8, None, None, false, None).unwrap().actors.is_empty());
        drop(engine);
        let mut reopened = Engine::open(directory.path(), 32*1024*1024).unwrap();
        reopened.allow_stale = true;
        reopened.retrieval = RetrievalStrategy::GlobalMerge;
        assert_eq!(queries(&reopened), changed);
        outputs.push((initial, changed));
    }
    assert_eq!(outputs[0], outputs[1]);
    assert_eq!(outputs[0], outputs[2]);
}

#[test]
fn bulk_import_rejects_invalid_resource_and_segment_limits_before_writing() {
    for options in [
        ImportOptions { indexing_threads:0, ..ImportOptions::default() },
        ImportOptions { indexing_threads:9, ..ImportOptions::default() },
        ImportOptions { indexing_threads:8, writer_memory:32*1024*1024, ..ImportOptions::default() },
        ImportOptions { final_segments:0, ..ImportOptions::default() },
        ImportOptions { final_segments:33, ..ImportOptions::default() },
        ImportOptions { batch_size:1_000_001, ..ImportOptions::default() },
    ] {
        let directory = tempfile::tempdir().unwrap();
        assert!(import(directory.path(), Cursor::new(b""), None, options, false).is_err());
        assert!(!directory.path().join("index").exists());
    }
}

#[test]
fn a_new_generation_shares_the_rank_columns_of_unchanged_segments() {
    let (_directory, engine, mut rows) = fixture(8);
    let before = engine.snapshot();
    assert_eq!(before.ranks.len(), 8);
    assert!(before.ranks.iter().all(Option::is_some));
    rows[100].display_name = "Renamed".into();
    apply(&engine, vec![rows[100].clone()], None);
    let after = engine.snapshot();
    assert_eq!(after.searcher.segment_readers().len(), 9);
    assert_eq!(after.ranks.len(), 9);
    for (ordinal, segment) in after.searcher.segment_readers().iter().enumerate() {
        let old = before
            .searcher
            .segment_readers()
            .iter()
            .position(|reader| reader.segment_id() == segment.segment_id());
        let column = after.ranks[ordinal].as_ref().unwrap();
        match old {
            Some(old) => assert!(std::ptr::eq(
                column.dictionary(),
                before.ranks[old].as_ref().unwrap().dictionary()
            )),
            None => assert_eq!(column.num_rows(), 1),
        }
    }
}

#[test]
fn warming_reads_the_large_files_of_a_segment_and_skips_small_and_missing_ones() {
    let directory = tempfile::tempdir().unwrap();
    let large = vec![7u8; warm::MIN_FILE_BYTES as usize + 3];
    fs::write(directory.path().join("abc.term"), &large).unwrap();
    fs::write(directory.path().join("abc.idx"), &large[..1024]).unwrap();
    fs::write(directory.path().join("other.term"), &large).unwrap();
    let extensions = ["term".to_owned(), "idx".to_owned(), "fast".to_owned()];
    let mut files = warm::files(directory.path(), "abc", &extensions);
    assert_eq!(files, vec![directory.path().join("abc.term")]);
    files.push(directory.path().join("merged-away.term"));
    assert_eq!(warm::read(&files), 2 * large.len() as u64);
}

#[test]
fn only_alphanumeric_extensions_are_accepted_for_warming() {
    let (_directory, mut engine, _rows) = fixture(1);
    assert!(engine.warm_segment_files(vec!["../meta".into()]).is_err());
    assert!(engine.warm_segment_files(vec![String::new()]).is_err());
    engine.warm_segment_files(vec!["term".into(), "idx".into()]).unwrap();
    apply(&engine, vec![row(1000)], None);
    assert_eq!(engine.snapshot().searcher.segment_readers().len(), 2);
}

#[test]
fn a_search_past_its_deadline_stops_and_one_before_it_answers_the_same() {
    let (_directory, engine, _rows) = fixture(4);
    let run = |deadline| engine.search_until("needle", 50, None, None, false, None, deadline);
    let passed = Instant::now();
    assert!(matches!(run(Some(passed)), Err(Error::Deadline)));
    let plain = engine.search("needle", 50, None, None, false, None).unwrap();
    let timed = run(Some(Instant::now() + std::time::Duration::from_secs(60))).unwrap();
    assert!(!plain.actors.is_empty());
    assert_eq!(
        plain.actors.iter().map(|a| &a.did).collect::<Vec<_>>(),
        timed.actors.iter().map(|a| &a.did).collect::<Vec<_>>()
    );
}

#[test]
fn at_equal_scores_an_account_with_a_profile_comes_first_and_an_exact_handle_still_wins() {
    // DIDs order the profile-less hosts ahead of the people, as they do for
    // colibri.social; equal scores used to be broken by DID alone.
    let (_directory, engine) = small_index(&[
        ("did:fixture:a1", "c-1.space.test", "", 0.0),
        ("did:fixture:a2", "c-2.space.test", "", 0.0),
        ("did:fixture:a3", "c-3.space.test", "", 0.0),
        ("did:fixture:a4", "c-4.space.test", "", 0.0),
        ("did:fixture:b1", "space.test", "", 0.0),
        ("did:fixture:p1", "ari.space.test", "Ari", 0.0),
        ("did:fixture:p2", "csd.space.test", "Csd", 0.0),
        ("did:fixture:z1", "big.space.test", "", 30.0),
    ]);
    let handles = |q: &str, limit: usize| {
        engine
            .search(q, limit, None, None, false, None)
            .unwrap()
            .actors
            .into_iter()
            .map(|a| a.handle)
            .collect::<Vec<_>>()
    };
    assert_eq!(handles("space.test", 4), ["space.test", "big.space.test", "ari.space.test", "csd.space.test"]);
    // a higher score still beats a profile
    assert_eq!(handles("space.test", 2), ["space.test", "big.space.test"]);
    // an exact handle with no profile is first whatever its score
    assert_eq!(handles("c-3.space.test", 1), ["c-3.space.test"]);
    // without a profile among them, ties keep DID order
    assert_eq!(&handles("space.test", 8)[4..], ["c-1.space.test", "c-2.space.test", "c-3.space.test", "c-4.space.test"]);
}

#[test]
fn the_rank_key_orders_score_then_profile_then_did() {
    let actor = |did: &str, name: &str, score: f32| -> Actor {
        serde_json::from_value(json!({"did":did,"handle":"x.test","display_name":name,"quality_score":score,"version":1,"labels":[]})).unwrap()
    };
    let mut keys = vec![
        actor("did:fixture:b", "", 1.0).rank(),
        actor("did:fixture:a", "", 1.0).rank(),
        actor("did:fixture:c", "C", 1.0).rank(),
        actor("did:fixture:d", "", 2.0).rank(),
    ];
    keys.sort();
    let dids = keys.iter().map(|k| k.split_once('|').unwrap().1).collect::<Vec<_>>();
    assert_eq!(dids, ["did:fixture:d", "did:fixture:c", "did:fixture:a", "did:fixture:b"]);
    assert_eq!(rank_score(&keys[0]), 2.0);
    assert_eq!(rank_score(&keys[1]), 1.0);
}

#[test]
fn the_merge_write_limit_lifts_when_segments_pile_up_and_returns_once_they_are_merged() {
    let (_directory, engine, _rows) = fixture(MERGES_BEHIND - 1);
    assert!(!engine.merge_write_limit_lifted());
    apply(&engine, vec![row(5000)], None);
    assert!(engine.merge_write_limit_lifted());
    engine.pace_merges(MERGES_CAUGHT_UP);
    assert!(engine.merge_write_limit_lifted());
    engine.pace_merges(MERGES_CAUGHT_UP - 1);
    assert!(!engine.merge_write_limit_lifted());
    engine.start_pending_merges().unwrap();
    assert!(engine.merge_write_limit_lifted());
}

#[test]
fn several_words_are_answered_with_every_word_first_and_then_any() {
    let (_directory, mut engine) = small_index(&[
        ("did:fixture:both", "x1.test", "Paul Frazee", 10.0),
        ("did:fixture:paul", "x2.test", "Paul Krugman", 900.0),
        ("did:fixture:handle", "frazer.test", "Someone", 800.0),
        ("did:fixture:domain", "x3.frazer.test", "Nobody", 950.0),
        ("did:fixture:other", "x4.test", "Other", 990.0),
        ("did:fixture:hidden", "x5.test", "Paul !hide", 999.0),
        ("did:fixture:cjk", "x6.test", "日本太郎 Tokyo", 5.0),
    ]);
    let handles = |engine: &Engine, q: &str, limit: usize| {
        engine.search(q, limit, None, None, false, None).unwrap().actors.into_iter().map(|a| a.handle).collect::<Vec<_>>()
    };
    let any = ["x1.test", "x5.test", "x2.test", "frazer.test"];
    assert_eq!(handles(&engine, "paul fraz", 10), any);
    // a full answer needs no fallback
    assert_eq!(handles(&engine, "paul fraz", 1), ["x1.test"]);
    assert_eq!(handles(&engine, "paul fraz", 2), ["x1.test", "x5.test"]);
    // no account has both words
    assert_eq!(handles(&engine, "krugman zzz", 10), ["x2.test"]);
    assert_eq!(handles(&engine, "qqq zzz", 10), Vec::<String>::new());
    // a CJK run that is checked against the whole query has no fallback
    assert_eq!(handles(&engine, "日本太 paul", 10), Vec::<String>::new());
    engine.relax_after_terms = 0;
    assert_eq!(handles(&engine, "paul fraz", 10), any);
    assert_eq!(handles(&engine, "krugman zzz", 10), ["x2.test"]);
}

#[test]
fn a_fallback_that_runs_out_of_budget_leaves_the_accounts_that_match_every_word() {
    let rows = (0..50)
        .map(|n| (format!("did:fixture:{n:03}"), format!("a{n}.test"), if n == 49 { "Paul Frazee" } else { "Paul" }))
        .collect::<Vec<_>>();
    let rows = rows.iter().map(|(did, handle, name)| (did.as_str(), handle.as_str(), *name, 1.0)).collect::<Vec<_>>();
    let (_directory, mut engine) = small_index(&rows);
    assert_eq!(engine.search("paul frazee", 10, None, None, false, None).unwrap().actors.len(), 10);
    engine.max_candidates = 5;
    let answer = engine.search("paul frazee", 10, None, None, false, None).unwrap();
    assert_eq!(answer.actors[0].handle, "a49.test");
}

#[test]
fn warm_global_merge_respects_rewrites_and_quarantine() {
    let (_directory, mut engine) = small_index(&[
        ("did:fixture:good", "alexander.test", "Alexander", 42.0),
        ("did:fixture:bad", "donald.trump.com", "Alexander", 500.0),
        ("did:fixture:invalid", "handle.invalid", "Alexander", 300.0),
    ]);
    let handles = |engine: &Engine, q: &str| {
        engine.search(q, 10, None, None, false, None).unwrap()
            .actors.into_iter().map(|a| a.handle).collect::<Vec<_>>()
    };
    assert_eq!(handles(&engine, "alexand"), ["alexander.test"]);
    engine.retrieval = RetrievalStrategy::GlobalMerge;
    for _ in 0..2 {
        assert_eq!(handles(&engine, "alexand"), ["alexander.test"]);
        assert!(handles(&engine, "donald.trump.com").is_empty());
    }
    let edited = serde_json::from_value(json!({
        "did":"did:fixture:good", "handle":"renamed.test", "display_name":"Renamed",
        "quality_score":10.0, "version":200
    })).unwrap();
    apply(&engine, vec![edited], None);
    assert!(handles(&engine, "alexand").is_empty());
    assert_eq!(handles(&engine, "renamed"), ["renamed.test"]);
}
