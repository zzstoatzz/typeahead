import type { SqlDb } from "../../src/db";
import { iconCandidates, knownSource } from "../../src/handlers/source-icon";

type Icon = { type: string; data: Uint8Array };
const cache = new Map<string, { expires: number; icon: Icon | null }>();
const pending = new Map<string, Promise<Icon | null>>();

async function load(urls: string[]): Promise<Icon | null> {
  const child = Bun.spawn(["/usr/bin/python3", "-I", import.meta.dir + "/icon.py", ...urls], {
    env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const timer = setTimeout(() => child.kill(), 4500);
  try {
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const split = bytes.indexOf(10);
    if ((await child.exited) !== 0 || split <= 0 || bytes.length <= split + 1) return null;
    return { type: new TextDecoder().decode(bytes.slice(0, split)), data: bytes.slice(split + 1) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sourceIcon(source: string, db: SqlDb, fetchImage = load) {
  const urls = source.length <= 253 ? iconCandidates(source) : [];
  if (!urls.length || !(await knownSource(db, source))) return new Response(null, { status: 404 });
  const cached = cache.get(source);
  let icon = cached?.icon;
  if (!cached || cached.expires <= Date.now()) {
    let job = pending.get(source);
    if (!job) {
      if (pending.size >= 4) return new Response(null, { status: 503 });
      job = fetchImage(urls).finally(() => pending.delete(source));
      pending.set(source, job);
    }
    icon = await job;
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(source, { icon, expires: Date.now() + (icon ? 86400 : 3600) * 1000 });
  }
  if (!icon) return new Response(null, { status: 404 });
  return new Response(icon.data, { headers: { "Content-Type": icon.type } });
}
