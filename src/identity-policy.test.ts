import { expect, test } from "bun:test";
import { filterIdentityBody, filterIdentityResponse } from "./identity-policy";

test("containment filters cached and fresh search/profile bodies without changing healthy bytes", async () => {
  for (const key of ["actors", "profiles"] as const) {
    const healthy = '{ "' + key + '": [{"did":"did:plc:good","handle":"valid.test"}] }';
    expect(filterIdentityBody(healthy, key)).toBe(healthy);
    const body = JSON.stringify({ [key]: [{ did: "did:plc:spam", handle: "DONALD.TRUMP.COM" }, { did: "did:plc:invalid", handle: "handle.invalid" }, { did: "did:plc:good", handle: "valid.test" }] });
    const response = await filterIdentityResponse(new Response(body, { headers: { "Server-Timing": "cache;desc=hit", "Content-Length": String(body.length), "ETag": "old" } }), key);
    expect(await response.text()).toBe(JSON.stringify({ [key]: [{ did: "did:plc:good", handle: "valid.test" }] }));
    expect(response.headers.get("Server-Timing")).toBe("cache;desc=hit");
    expect(response.headers.has("Content-Length")).toBe(false);
    expect(response.headers.has("ETag")).toBe(false);
  }
});

test("search drops nested bsky.social names and profile-less claims on a shared handle", () => {
  const body = JSON.stringify({ actors: [
    { did: "did:plc:real", handle: "christian.bsky.social", displayName: "Christian" },
    { did: "did:plc:spoof", handle: "Christian.bsky.social", displayName: null },
    { did: "did:plc:nested", handle: "illo.christian.bsky.social" },
    { did: "did:plc:custom", handle: "christian.example.com" },
    { did: "did:plc:j1", handle: "john.bsky.social" },
    { did: "did:plc:j2", handle: "john.bsky.social" },
  ] });
  expect(JSON.parse(filterIdentityBody(body, "actors")).actors.map((row: { did: string }) => row.did)).toEqual(["did:plc:real", "did:plc:custom"]);
});

test("a page with no shared handle or nested name is returned unchanged", () => {
  const body = JSON.stringify({ actors: [{ did: "did:plc:a", handle: "a.bsky.social" }, { did: "did:plc:b", handle: "b.example.com", displayName: "B" }] });
  expect(filterIdentityBody(body, "actors")).toBe(body);
});

test("profiles are not filtered for shared or nested handles", () => {
  const body = JSON.stringify({ profiles: [{ did: "did:plc:a", handle: "a.bsky.social" }, { did: "did:plc:b", handle: "a.bsky.social" }, { did: "did:plc:c", handle: "x.a.bsky.social" }] });
  expect(filterIdentityBody(body, "profiles")).toBe(body);
});
