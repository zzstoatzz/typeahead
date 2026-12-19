use std::{collections::HashMap, env, fs::File, io::{self, Read}, path::Path, sync::Arc, time::Duration};
use sha2::{Digest, Sha256};
use typeahead_tantivy::{
    Error, Result,
    engine::{Engine, ImportOptions, import, rekey, resume_import},
    server,
};
fn arguments() -> Result<(String, HashMap<String, String>)> {
    let mut args = env::args().skip(1);
    let command = args
        .next()
        .ok_or_else(|| Error::Invalid("use import,serve,query,status".into()))?;
    let mut map = HashMap::new();
    while let Some(key) = args.next() {
        if !key.starts_with("--") {
            return Err(Error::Invalid("expected --option value".into()));
        }
        let value = args
            .next()
            .ok_or_else(|| Error::Invalid(format!("missing {key} value")))?;
        map.insert(key[2..].into(), value);
    }
    Ok((command, map))
}
fn required<'a>(args: &'a HashMap<String, String>, name: &str) -> Result<&'a str> {
    args.get(name)
        .map(String::as_str)
        .ok_or_else(|| Error::Invalid(format!("missing --{name}")))
}
/// Blocking threads beyond the searches `--concurrency` admits, for the
/// admin routes.
const ADMIN_BLOCKING_THREADS: usize = 4;
fn main() {
    typeahead_tantivy::memory::bound();
    if let Err(error) = arguments().and_then(|(command, args)| {
        let concurrency = args.get("concurrency").and_then(|s| s.parse().ok()).unwrap_or(4);
        // A thread the blocking pool starts lives for as long as the process,
        // so a search never starts one once the pool has grown to its cap.
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(concurrency.min(32) + ADMIN_BLOCKING_THREADS)
            .thread_keep_alive(Duration::from_secs(u32::MAX.into()))
            .enable_all()
            .build()?
            .block_on(run(command, args, concurrency))
    }) {
        eprintln!("{}", serde_json::json!({"error":error.to_string()}));
        std::process::exit(1);
    }
}
async fn run(command: String, args: HashMap<String, String>, concurrency: usize) -> Result<()> {
    let data = Path::new(required(&args, "data")?);
    let memory = args
        .get("writer-memory-mb")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(128)
        .clamp(32, if matches!(command.as_str(), "import" | "resume-import" | "rekey") { 4096 } else { 1024 })
        * 1024
        * 1024;
    let import_options = || -> Result<ImportOptions> {
        let number = |name: &str, default: usize| -> Result<usize> {
            args.get(name).map(|s| s.parse::<usize>().map_err(|_| Error::Invalid(format!("invalid --{name}"))))
                .unwrap_or(Ok(default))
        };
        Ok(ImportOptions {
            writer_memory: memory,
            batch_size: number("batch-size", 50000)?,
            indexing_threads: number("indexing-threads", 1)?,
            final_segments: number("final-segments", 1)?,
        })
    };
    match command.as_str() {
        "initialize-statistics-offline" => {
            if args.get("acknowledge-offline").map(String::as_str) != Some("true") {
                return Err(Error::Invalid("offline acknowledgement required".into()));
            }
            let engine = Engine::open(data, memory)?;
            engine.initialize_statistics_offline()?;
            println!("{}", serde_json::json!({"statistics_initialized":true}));
        }
        "rekey" => {
            if args.get("acknowledge-offline").map(String::as_str) != Some("true") {
                return Err(Error::Invalid("offline acknowledgement required".into()));
            }
            let metadata = rekey(data, import_options()?)?;
            println!("{}", serde_json::to_string(&metadata)?);
        }
        "resume-import" => {
            let mut bytes = Vec::new();
            File::open(required(&args, "receipt")?)?.take(1024 * 1024 + 1).read_to_end(&mut bytes)?;
            if bytes.len() > 1024 * 1024
                || format!("{:x}", Sha256::digest(&bytes)) != required(&args, "receipt-sha256")?
            {
                return Err(Error::Invalid("stream receipt size or checksum differs".into()));
            }
            let receipt = serde_json::from_slice(&bytes)?;
            let metadata = resume_import(data, &receipt, import_options()?)?;
            println!("{}", serde_json::to_string(&metadata)?);
        }
        "import" => {
            let input = required(&args, "input")?;
            let build = args.get("build-id").map(String::as_str);
            let metadata = if input == "-" {
                import(
                    data,
                    io::stdin().lock(),
                    build,
                    import_options()?,
                    args.get("allow-partial").is_some_and(|s| s == "true"),
                )?
            } else {
                import(
                    data,
                    File::open(input)?,
                    build,
                    import_options()?,
                    args.get("allow-partial").is_some_and(|s| s == "true"),
                )?
            };
            println!("{}", serde_json::to_string(&metadata)?);
        }
        "serve" => {
            let mut engine = Engine::open(data, memory)?;
            engine.allow_partial = args.get("allow-partial").is_some_and(|s| s == "true");
            engine.allow_stale = args.get("allow-stale").is_some_and(|s| s == "true");
            engine.retrieval = match args
                .get("retrieval")
                .map(String::as_str)
                .unwrap_or("per-segment")
            {
                "per-segment" => typeahead_tantivy::engine::RetrievalStrategy::PerSegment,
                "global-merge" => typeahead_tantivy::engine::RetrievalStrategy::GlobalMerge,
                _ => {
                    return Err(Error::Invalid(
                        "retrieval must be per-segment or global-merge".into(),
                    ));
                }
            };
            engine.max_sync_lag_s = args
                .get("max-sync-lag-s")
                .and_then(|s| s.parse().ok())
                .unwrap_or(1800)
                .clamp(1, 86400);
            engine.max_candidates = args
                .get("max-candidates")
                .and_then(|s| s.parse().ok())
                .unwrap_or(10000)
                .clamp(100, 100000);
            let mut merge = engine.merge_settings();
            let parsed = |name: &str| -> Result<Option<f64>> {
                args.get(name)
                    .map(|s| s.parse::<f64>().map_err(|_| Error::Invalid(format!("invalid --{name}"))))
                    .transpose()
            };
            if let Some(value) = parsed("merge-min-segments")? {
                if value.fract() != 0.0 || !(0.0..=1e6).contains(&value) {
                    return Err(Error::Invalid("invalid --merge-min-segments".into()));
                }
                merge.min_segments = value as usize;
            }
            if let Some(value) = parsed("merge-level-log-size")? {
                merge.level_log_size = value;
            }
            if let Some(value) = parsed("merge-min-layer-size")? {
                if value.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&value) {
                    return Err(Error::Invalid("invalid --merge-min-layer-size".into()));
                }
                merge.min_layer_size = value as u32;
            }
            if let Some(value) = parsed("merge-delete-ratio")? {
                merge.delete_ratio = value;
            }
            if let Some(value) = parsed("merge-max-docs")? {
                if value.fract() != 0.0 || !(0.0..=1e12).contains(&value) {
                    return Err(Error::Invalid("invalid --merge-max-docs".into()));
                }
                merge.max_docs = value as usize;
            }
            engine.set_merge_settings(merge)?;
            if let Some(nice) = args.get("merge-nice") {
                let nice = nice.parse().map_err(|_| Error::Invalid("invalid --merge-nice".into()))?;
                let threads = engine.set_merge_niceness(nice)?;
                eprintln!("{}", serde_json::json!({"event":"merge_threads_reniced","threads":threads,"nice":nice}));
            }
            if let Some(rate) = args.get("merge-write-mb-s") {
                let rate: u64 = rate
                    .parse()
                    .ok()
                    .filter(|rate| (1..=10_000).contains(rate))
                    .ok_or_else(|| Error::Invalid("--merge-write-mb-s must be 1..10000".into()))?;
                engine.set_merge_write_rate(rate * 1_000_000);
            }
            if let Some(extensions) = args.get("warm-segment-files") {
                engine.warm_segment_files(extensions.split(',').map(str::to_owned).collect())?;
            }
            let listen = args
                .get("listen")
                .map(String::as_str)
                .unwrap_or("0.0.0.0:8080")
                .parse()
                .map_err(|_| Error::Invalid("invalid listen address".into()))?;
            let admin = Some(
                args.get("admin-listen")
                    .map(String::as_str)
                    .unwrap_or("127.0.0.1:8081")
                    .parse()
                    .map_err(|_| Error::Invalid("invalid admin address".into()))?,
            );
            let admission_wait = std::time::Duration::from_millis(
                args.get("admission-wait-ms")
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(250),
            );
            engine.recount_stale_coverage()?;
            engine.start_pending_merges()?;
            server::serve(Arc::new(engine), listen, admin, concurrency, admission_wait).await?;
        }
        "query" => {
            let engine = Engine::open(data, memory)?;
            let limit = args.get("limit").and_then(|s| s.parse().ok()).unwrap_or(10);
            let result = engine.search(
                required(&args, "q")?,
                limit,
                args.get("pds").map(String::as_str),
                args.get("prefer-pds").map(String::as_str),
                args.get("preference").is_some_and(|s| s == "pds_first"),
                args.get("boost").and_then(|s| s.parse().ok()),
            )?;
            println!(
                "{}",
                serde_json::json!({"actors":result.actors.iter().map(|a|a.public()).collect::<Vec<_>>(),"visited":result.visited,"build_id":result.metadata.build_id})
            );
        }
        "status" => {
            let engine = Engine::open(data, memory)?;
            println!("{}", serde_json::to_string(&engine.snapshot().metadata)?);
        }
        _ => return Err(Error::Invalid("unknown command".into())),
    }
    Ok(())
}
