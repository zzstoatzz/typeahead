import { test, expect } from "bun:test";
import { sourceIcon } from "./icon";
import type { SqlDb } from "../../src/db";

const db = (known: boolean) => ({
  prepare: () => ({ bind: () => ({ first: async () => known ? { ok: 1 } : null }) }),
}) as unknown as SqlDb;

test("unknown and local domains do not trigger a request", async () => {
  const never = () => { throw Error("unexpected fetch"); };
  expect((await sourceIcon("test.example", db(false), never)).status).toBe(404);
  expect((await sourceIcon("x.internal", db(true), never)).status).toBe(404);
});

test("a known source shares requests and caches its bounded image", async () => {
  let calls = 0;
  const fetch = async (urls: string[]) => {
    calls++;
    expect(urls).toEqual(["https://icon.example/favicon.ico"]);
    await Bun.sleep(5);
    return { type: "image/png", data: new Uint8Array([7, 4]) };
  };
  const get = () => sourceIcon("icon.example", db(true), fetch);
  const batch = await Promise.all([get(), get()]);
  for (const response of [...batch, await get()]) {
    expect(response.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([7,4]);
  }
  expect(calls).toBe(1);
  expect((await sourceIcon("icon.example", db(false), fetch)).status).toBe(404);
});
