import { z } from "zod";
import quarantine from "./identity-quarantine.json";

const quarantinedHandles = new Set(quarantine);

export function isSearchExcludedHandle(handle: string): boolean {
  const normalized = handle.toLowerCase();
  return normalized === "handle.invalid" || quarantinedHandles.has(normalized);
}

const actorSchema = z.object({ did: z.string(), handle: z.string(), displayName: z.string().nullish(), avatar: z.string().nullish() }).passthrough();
type Row = z.infer<typeof actorSchema>;

const bskySocial = ".bsky.social";

/** Bluesky gives out one name under bsky.social, and its certificate covers
 *  only that level, so a nested name there never verifies. PLC spam claims
 *  them (illo.christian.bsky.social). */
function isNestedBskySocial(handle: string): boolean {
  const normalized = handle.toLowerCase();
  return normalized.endsWith(bskySocial) && normalized.slice(0, -bskySocial.length).includes(".");
}

function holdsProfile(row: Row): boolean {
  return Boolean(row.displayName) || Boolean(row.avatar);
}

/** A handle resolves to one DID. When a page holds it for several, the
 *  others are DIDs that claimed it in PLC and never verified it; the stores
 *  carry such claims from the old system's handles. Rows with no profile go;
 *  if none has one, the page cannot tell which is real and keeps none. */
function dropDuplicateClaims(rows: Row[]): Row[] {
  const holders = new Map<string, number>();
  for (const row of rows) {
    const handle = row.handle.toLowerCase();
    holders.set(handle, (holders.get(handle) ?? 0) + 1);
  }
  if (holders.size === rows.length) return rows;
  return rows.filter((row) => holders.get(row.handle.toLowerCase()) === 1 || holdsProfile(row));
}
const envelopeSchema = z.object({
  actors: z.array(actorSchema).optional(),
  profiles: z.array(actorSchema).optional(),
}).passthrough();

export function filterIdentityBody(body: string, collection: "actors" | "profiles"): string {
  const result = envelopeSchema.safeParse(JSON.parse(body));
  if (!result.success) return JSON.stringify({ [collection]: [] });
  const rows = result.data[collection];
  if (!rows) return body;
  const visible = rows.filter((row) => !isSearchExcludedHandle(row.handle));
  const filtered = collection === "actors" ? dropDuplicateClaims(visible.filter((row) => !isNestedBskySocial(row.handle))) : visible;
  if (filtered.length === rows.length) return body;
  return JSON.stringify({ ...result.data, [collection]: filtered });
}

export async function filterIdentityResponse(response: Response, collection: "actors" | "profiles"): Promise<Response> {
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  return new Response(filterIdentityBody(await response.text(), collection), { status: response.status, headers });
}
