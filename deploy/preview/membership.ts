import { createServer } from "node:net";
import { chmodSync } from "node:fs";

type Check = (ids: string[]) => Promise<Set<string>>;

export async function followCheck(
  graph: string,
  did: string,
  inbound: boolean,
  signal: AbortSignal,
): Promise<{ count: number; check: Check }> {
  async function rpc(method: string, body: unknown) {
    const res = await fetch(graph + "/marco.v1.Graph/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw Error("graph");
    return res.json();
  }
  const { counts } = await rpc("Counts", { actors: [did], rels: ["follow"] });
  const row = counts[0];
  if (row.actor !== did || row.rels[0].rel !== "follow") throw Error("counts");
  const count = Number(row.rels[0][inbound ? "inActors" : "outSubjects"] ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) throw Error("count");
  const dir = inbound ? "DIR_IN" : "DIR_OUT";
  return {
    count,
    async check(actors) {
      if (!actors.length) return new Set<string>();
      // A matching memberOf drop is positive evidence. Status drops and
      // unknown identities must never count as follows.
      const result = await rpc("Filter", {
        viewer: did,
        actors,
        drop: [{ memberOf: { rel: "follow", dir, actor: did } }],
      });
      const remaining = new Set(actors);
      const hits = new Set<string>();
      for (const id of result.actors ?? []) {
        if (!remaining.delete(id)) throw Error("unexpected actor");
      }
      for (const d of result.dropped ?? []) {
        if (!remaining.delete(d.actor)) throw Error("unexpected drop");
        if (d.rel === "status") continue;
        if (d.rel !== "follow" || d.dir !== dir) throw Error("invalid rule");
        hits.add(d.actor);
      }
      if (remaining.size) throw Error("incomplete filter");
      return hits;
    },
  };
}

export async function serveMembership(path: string, check: Check) {
  const server = createServer((client) => {
    let line = "";
    client.setTimeout(3000, () => client.destroy());
    client.on("error", () => client.destroy());
    client.setEncoding("utf8");
    client.on("data", async (part) => {
      try {
        line += part;
        if (line.length > 2 ** 21) throw Error("batch too large");
        if (!line.includes("\n")) return;
        client.pause();
        const ids = JSON.parse(line);
        if (!Array.isArray(ids) || !ids.length || ids.length > 512 ||
          ids.some(id => typeof id !== "string" || !/^did:[^\s]{1,2048}$/.test(id)))
          throw Error("bad membership batch");
        const allowed = await check([...new Set<string>(ids)]);
        client.end(Buffer.from(ids.map(id => Number(allowed.has(id)))));
      } catch {
        client.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  try {
    chmodSync(path, 0o660);
  } catch (error) {
    server.close();
    throw error;
  }
  return () => server.close();
}
