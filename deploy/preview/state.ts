import { existsSync, lstatSync } from "node:fs";

// SQLite will otherwise silently create an empty database on restart.
export function checkState(dir: string) {
  const seeded = existsSync(dir + "/initial.used");
  if (!seeded && !existsSync(dir + "/initial.json"))
    throw Error("missing initial seed or restored state");
  for (const name of ["stats.db", "control.db"]) {
    const path = dir + "/" + name;
    if (!seeded && !existsSync(path)) continue;
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size === 0)
      throw Error("restore " + name + " before restarting");
  }
}
