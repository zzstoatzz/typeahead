// Read the collector's published history even if the public hostname moves.
import site from "./site.json";
import { Database } from "bun:sqlite";
import { HISTORY_LIMIT, INDEX_KEY, indexSchema, publishReports, readSnapshot } from "../../src/eval/archive";
import { reportSchema } from "../../src/eval/model";

export function publishedRuns(page: string) {
  const selector = page.match(/<select\b[^>]*aria-label="run"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? "";
  const ids = [...selector.matchAll(/<option value="(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g)]
    .map(match => match[1]!);
  if (!ids.length || ids.length > HISTORY_LIMIT || ids.length !== selector.split("<option").length - 1 || new Set(ids).size !== ids.length) throw Error("Check the evaluation run selector");
  return ids;
}

async function read(path: string) {
  const source = new URL(site.evaluationOrigin);
  if (source.protocol !== "https:" || source.origin !== site.evaluationOrigin ||
      source.origin === site.origin) throw Error("Invalid evaluation source");
  const response = await fetch(source.origin + "/eval" + path, {
    headers: { "X-Client": "typeahead-ops" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("Evaluation read failed " + response.status);
  return response.text();
}

export async function importRuns(db: Database, load = read) {
  db.exec("PRAGMA busy_timeout=5000");
  const get = db.query<{v:string},[string]>("SELECT v FROM kv WHERE k=?");
  const put = db.query("INSERT OR REPLACE INTO kv(k,v) VALUES(?,?)");
  const kv = {
    async get(key: string) { return get.get(key)?.v ?? null; },
    async put(key: string, value: string) {
      if (!key.startsWith("evaluation:")) throw Error("Unexpected evaluation key");
      put.run(key, value);
    },
  };
  const initial = await kv.get(INDEX_KEY);
  const known = new Set(initial ? indexSchema.parse(JSON.parse(initial)).runs.map(r => r.run) : []);
  const ids = publishedRuns(await load(""));
  const reports = [];
  for (const id of ids) {
    if (known.has(id)) continue;
    await Bun.sleep(500);
    const report = reportSchema.parse(JSON.parse(await load("/data.json?run=" + encodeURIComponent(id))));
    if (report.run !== id) throw Error("Mismatched report");
    reports.push(report);
  }
  if (await kv.get(INDEX_KEY) !== initial) throw Error("Evaluation history changed during import");
  await publishReports(kv, reports);
  for (const id of ids) {
    if (!(await readSnapshot(kv, id)).report) throw Error("Missing report");
  }
  return { imported: reports.length, verified: ids.length };
}

if (import.meta.main) {
  const db = new Database("/var/lib/ta66web/stats.db", { readwrite: true, create: false });
  try {
    const result = await importRuns(db);
    await Bun.write("/var/lib/ta66web/eval.checked", JSON.stringify(result));
    console.log(JSON.stringify(result));
  }
  finally { db.close(); }
}
