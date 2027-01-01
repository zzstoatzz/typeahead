import { expect, test } from "bun:test";
import { edgeRead, paths } from "./edge";
import { admittedRead } from "./ingress";
import { apiLimits } from "./limits";
import { apiLimiter, clientIP } from "../../src/utils";

const secret = "ac".repeat(32);
const origin = "https://example.invalid";
const ingress = "https://private.invalid";
function environment() {
  return {
    ...apiLimits(" 2001:db8::1 ", () => 0),
    API_INGRESS_SECRET: secret,
    API_INGRESS_ORIGIN: ingress,
  };
}
function read(ip: string, path = paths[0]) {
  return new Request(origin + path + "?q=as&followersOf=a.test", {
    headers: {
      "cf-connecting-ip": ip,
      "x-typeahead-client-ip": "2001:db8::1",
      authorization: "Bearer fake",
      cookie: "ignore",
      "x-client": "app.test",
    },
  });
}

test("one shared edge charge across four methods, no second debit in Helsinki", async () => {
  const env = environment();
  for (const [ip, n] of [
    ["192.0.2.1", 60],
    ["2001:db8::1", 1200],
  ] as const) {
    let count = 0;
    async function receive(request: Request) {
      expect(request.redirect).toBe("manual");
      expect(request.url).toBe(
        ingress + paths[count++ % 4] + "?q=as&followersOf=a.test",
      );
      const proof = admittedRead(request, secret)!;
      expect(clientIP(proof.request)).toBe(ip);
      expect(proof.request.headers.get("x-client")).toBe("app.test");
      for (const key of ["authorization", "cookie", "x-typeahead-client-ip"])
        expect(proof.request.headers.has(key)).toBe(false);
      const limit = apiLimiter({ ...env, ...proof.permit }, ip);
      expect((await limit.limit({ key: ip })).success).toBe(true);
      expect((await limit.limit({ key: ip })).success).toBe(false);
      return new Response(null, { status: 200 });
    }
    for (let i = 0; i <= n; i++) {
      const r = await edgeRead(read(ip, paths[i % 4]), env, receive);
      expect(r!.status).toBe(i === n ? 429 : 200);
      if (i === n) expect(r!.headers.get("retry-after")).toBe("60");
    }
    expect(count).toBe(n);
  }
});

test("reject forged proof, missing IP, wrong origin or insecure configuration", async () => {
  const direct = read("192.0.2.1");
  expect(admittedRead(direct, secret)).toBeNull();
  direct.headers.set("authorization", "Bearer " + "aa".repeat(32));
  expect(admittedRead(direct, secret)).toBeNull();
  direct.headers.set("authorization", "Bearer " + secret);
  direct.headers.set("x-typeahead-client-ip", "bogus");
  expect(admittedRead(direct, secret)).toBeNull();
  const env = environment();
  const fail = () => {
    throw Error("unexpected forward");
  };
  for (const target of [origin, "http://private.invalid", ingress + "/path"]) {
    await expect(
      edgeRead(direct, { ...env, API_INGRESS_ORIGIN: target }, fail),
    ).rejects.toThrow("invalid API");
  }
  direct.headers.delete("cf-connecting-ip");
  expect((await edgeRead(direct, env, fail))?.status).toBe(403);
  expect(await edgeRead(read("192.0.2.1", "/admin"), env, fail)).toBeNull();
  expect(
    (await edgeRead(new Request(direct.url, { method: "POST" }), env, fail))
      ?.status,
  ).toBe(405);
});

test("moderation requires its own credential and strips operator headers", async () => {
  const admin = "cd".repeat(32);
  const moderation = "ef".repeat(32);
  const env = {
    ...environment(),
    ADMIN_SECRET: admin,
    MODERATION_INGRESS_SECRET: moderation,
  };
  const request = (token: string) =>
    new Request(origin + "/admin/domain-block", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "192.0.2.42",
        authorization: "Bearer " + token,
        cookie: "private",
        "x-typeahead-client-ip": "192.0.2.3",
      },
      body: JSON.stringify({ domain: "example.invalid" }),
    });
  const reject = () => {
    throw Error("unexpected forward");
  };
  expect((await edgeRead(request(admin), environment(), reject))?.status).toBe(
    404,
  );
  for (const forged of [secret, moderation, "undefined", "invalid"])
    expect((await edgeRead(request(forged), env, reject))?.status).toBe(401);
  for (const reused of [secret, admin])
    await expect(
      edgeRead(
        request(admin),
        { ...env, MODERATION_INGRESS_SECRET: reused },
        reject,
      ),
    ).rejects.toThrow("invalid moderation");
  let count = 0;
  const result = await edgeRead(request(admin), env, async (r) => {
    count++;
    expect(r.url).toBe(ingress + "/admin/domain-block");
    expect(r.redirect).toBe("manual");
    expect(r.headers.has("cookie")).toBe(false);
    expect(r.headers.get("authorization")).toBe("Bearer " + moderation);
    expect(admittedRead(r, secret)).toBeNull();
    const forwarded = admittedRead(r, moderation)!.request;
    expect(forwarded.headers.has("authorization")).toBe(false);
    expect(clientIP(forwarded)).toBe("192.0.2.42");
    expect(await forwarded.text()).toBe(
      JSON.stringify({ domain: "example.invalid" }),
    );
    return new Response(null, { status: 200 });
  });
  expect(result?.status).toBe(200);
  expect(count).toBe(1);
});

test("cursor is restricted to the operator link and uses committed position", async () => {
  const { cursorResponse } = await import("./cursor");
  const env = {
    ...environment(),
    ADMIN_SECRET: "operator",
    MODERATION_INGRESS_SECRET: "cd".repeat(32),
  };
  const url = origin + "/admin/cursor";
  const request = (auth: string) =>
    new Request(url, {
      headers: {
        "cf-connecting-ip": "192.0.2.1",
        authorization: "Bearer " + auth,
      },
    });
  const reject = async () => {
    throw Error("must not forward");
  };
  expect((await edgeRead(request(secret), env, reject))?.status).toBe(401);
  expect(
    (await edgeRead(request("operator"), environment(), reject))?.status,
  ).toBe(404);
  const res = await edgeRead(request("operator"), env, async (req) => {
    expect(admittedRead(req, secret)).toBeNull();
    expect(admittedRead(req, env.MODERATION_INGRESS_SECRET)).not.toBeNull();
    return cursorResponse(
      async () => ({ relay: { cursor: 42, handed_cursor: 80 } }),
      async () => "123",
    );
  });
  expect(res?.headers.get("cache-control")).toContain("no-store");
  expect<unknown>(await res?.json()).toEqual({ cursor: 42, cron_last_attempt: 123 });
  for (const value of [undefined, 0, -1, 2 ** 54]) {
    const bad = await cursorResponse(
      async () => ({ relay: { cursor: value } }),
      async () => null,
    );
    expect(bad.status).toBe(503);
  }
  expect((await cursorResponse(reject, async () => null)).status).toBe(503);
  const first = await cursorResponse(
    async () => ({ relay: { cursor: 1 } }),
    async () => null,
  );
  expect<unknown>(await first.json()).toEqual({ cursor: 1, cron_last_attempt: null });
});

test("hourly maintenance survives restarts and late readiness", async () => {
  const { hourlyDue } = await import("./cursor");
  const now = Date.UTC(2027, 0, 1, 10, 23);
  for (const prior of [
    null,
    "bad",
    String(now + 1),
    String(Date.UTC(2027, 0, 1, 9, 59, 59)),
  ])
    expect(hourlyDue(prior, now)).toBe(true);
  expect(hourlyDue(String(now), now + 1000)).toBe(false);
  expect(hourlyDue(String(now), Date.UTC(2027, 0, 1, 11))).toBe(true);
});
