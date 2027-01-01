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
