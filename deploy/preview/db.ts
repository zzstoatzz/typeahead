import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
export function database(
  dir: string,
  name: string,
  migrations = import.meta.dir,
) {
  const db = new Database(dir + "/" + name + ".db", { create: true });
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT)",
  );
  db.transaction(() => {
    for (const path of readdirSync(migrations + "/" + name + "-d1")
      .filter((x) => x.endsWith(".sql"))
      .sort()) {
      if (db.query("SELECT id FROM migrations WHERE id=?").get(path)) continue;
      db.exec(readFileSync(migrations + "/" + name + "-d1/" + path, "utf8"));
      db.query("INSERT INTO migrations VALUES(?)").run(path);
    }
  })();
  const prepare = (sql: string, args: any[] = []) => {
    const execute = () => {
      const stmt = db.prepare(sql);
      try {
        if (stmt.columnNames.length)
          return { results: stmt.all(...args), meta: { changes: 0 } };
        return { results: [], meta: { changes: stmt.run(...args).changes } };
      } finally {
        stmt.finalize();
      }
    };
    return {
      execute,
      bind: (...a: any[]) => prepare(sql, a),
      all: async () => execute(),
      run: async () => execute(),
      first: async () => execute().results[0] ?? null,
    };
  };
  const KV = {
    async get(k: string, kind?: string) {
      const row = db.query("SELECT v FROM kv WHERE k=?").get(k) as {
        v: string;
      } | null;
      return row ? (kind === "json" ? JSON.parse(row.v) : row.v) : null;
    },
    async put(k: string, v: string) {
      db.query("INSERT OR REPLACE INTO kv VALUES(?,?)").run(k, v);
    },
  };
  return {
    db,
    KV,
    prepare,
    batch: async (items: any[]) =>
      db.transaction(() => items.map((s) => s.execute()))(),
  };
}
