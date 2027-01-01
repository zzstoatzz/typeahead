import { test, expect } from "bun:test";
import { apiLimits, reserveScope, scopeSlots } from "./limits";
import { apiLimiter } from "../../src/utils";

test("a fourth scope can take the next slot without increasing concurrency", async () => {
  const slots = scopeSlots();
  for (let i = 0; i < 3; i++) expect(await slots.acquire()).toBe(true);
  const fourth = slots.acquire();
  expect(await slots.acquire()).toBe(false);
  slots.release();
  expect(await fourth).toBe(true);
  const next = slots.acquire();
  expect(await slots.acquire()).toBe(false);
  slots.release();
  expect(await next).toBe(true);
});

test("an expired scope cannot take a released slot", async () => {
  const slots = scopeSlots(1);
  for (let i = 0; i < 3; i++) expect(await slots.acquire()).toBe(true);
  expect(await slots.acquire()).toBe(false);
  slots.release();
  expect(await slots.acquire()).toBe(true);
  expect(await slots.acquire()).toBe(false);
});

test("scoped requests share a minute with ordinary reads and consume one token", async () => {
  let clock = 100;
  const env = apiLimits("192.0.2.3, 2001:db8::1", () => clock);
  for (const [key, n] of [["192.0.2.30", 60], ["192.0.2.3", 1200], ["2001:db8::1", 1200]] as const) {
    const req = new Request("https://preview.invalid/", {
      headers: { "CF-Connecting-IP": key, "X-Forwarded-For": "192.0.2.3" },
    });
    for (let i = 1; i < n; i++) {
      if (!(await apiLimiter(env, key).limit({ key })).success) throw Error("premature limit");
    }
    const permit = await reserveScope(req, env);
    expect(permit).not.toBeNull();
    const worker = apiLimiter({ ...env, ...permit }, key);
    expect(await worker.limit({ key })).toEqual({ success: true });
    expect(await worker.limit({ key })).toEqual({ success: false });
    expect(await reserveScope(req, env)).toBeNull();
    expect(await apiLimiter(env, key).limit({ key })).toEqual({ success: false });
    clock += 60000;
    expect(await reserveScope(req, env)).not.toBeNull();
  }
});

test("an unconfigured list gives ordinary limits and a permit is IP specific", async () => {
  const env = apiLimits();
  const req = new Request("https://preview.invalid/");
  const permit = await reserveScope(req, env);
  expect(await permit?.RATE_LIMITER.limit({ key: "other" })).toEqual({ success: false });
  for (let i = 1; i < 60; i++) {
    if (!(await reserveScope(req, env))) throw Error("premature limit");
  }
  expect(await reserveScope(req, env)).toBeNull();
});
