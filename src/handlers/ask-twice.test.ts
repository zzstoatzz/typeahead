import { expect, test } from "bun:test";
import { askTwice, SecondAsks, type Answer, type Limits } from "./ask-twice";

const LIMITS: Limits = { budgetMs: 300, secondAskMs: 100, maxTries: 3, retryPauseMs: 5, retryFloorMs: 40 };

type Plan = { ms: number; status?: number };

async function run(plans: Plan[], limits: Partial<Limits> = {}, seconds = new SecondAsks(20, 3)) {
  const asked: { at: number; stopped: boolean }[] = [];
  const start = Date.now();
  const answer = await askTwice(signal => {
    const plan = plans[asked.length];
    const seen = { at: Date.now() - start, stopped: false };
    asked.push(seen);
    return new Promise<Answer>(resolve => {
      const timer = setTimeout(() => {
        const status = plan.status ?? 200;
        resolve(status === 200 ? { response: new Response(String(plan.ms)) } : { status, error: "refused" });
      }, plan.ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        seen.stopped = true;
        resolve({ status: null, error: "SearchTimeout" });
      });
    });
  }, { ...LIMITS, ...limits }, seconds);
  return { asked, ms: Date.now() - start, body: "response" in answer ? await answer.response.text() : answer.error };
}

test("a search answered before the second ask is asked once", async () => {
  expect((await run([{ ms: 60 }])).asked).toHaveLength(1);
});

test("a stalled first ask is answered by the second, and then stopped", async () => {
  const { asked, body, ms } = await run([{ ms: 9999 }, { ms: 20 }]);
  expect(body).toBe("20");
  expect(asked).toHaveLength(2);
  expect(asked[0].stopped).toBe(true);
  expect(asked[1].at).toBeGreaterThanOrEqual(95);
  expect(ms).toBeLessThan(250);
});

test("a slow first ask is not cut off and still answers", async () => {
  const { asked, body } = await run([{ ms: 160 }, { ms: 9999 }]);
  expect(body).toBe("160");
  expect(asked.map(ask => ask.stopped)).toEqual([false, true]);
});

test("a refused second ask leaves the first to answer", async () => {
  const { asked, body } = await run([{ ms: 180 }, { ms: 10, status: 503 }]);
  expect(body).toBe("180");
  expect(asked).toHaveLength(2);
});

test("a refusal is the reported cause when the other ask times out", async () => {
  expect((await run([{ ms: 150, status: 503 }, { ms: 9999 }])).body).toBe("refused");
});

test("no more than the most second asks are saved up", () => {
  const seconds = new SecondAsks(20, 3);
  for (let search = 0; search < 1000; search++) seconds.earn();
  expect([1, 2, 3, 4].map(() => seconds.take())).toEqual([true, true, true, false]);
});

test("two stalled asks end at the budget with no third", async () => {
  const { asked, body, ms } = await run([{ ms: 9999 }, { ms: 9999 }]);
  expect(body).toBe("SearchTimeout");
  expect(asked).toHaveLength(2);
  expect(ms).toBeLessThan(400);
});

test("quick refusals are asked again up to the limit, one at a time", async () => {
  const { asked, body } = await run([{ ms: 5, status: 503 }, { ms: 5, status: 503 }, { ms: 5, status: 503 }]);
  expect(body).toBe("refused");
  expect(asked).toHaveLength(3);
});

test("an ask made after a refusal is not doubled", async () => {
  const { asked, body } = await run([{ ms: 5, status: 503 }, { ms: 150 }]);
  expect(body).toBe("150");
  expect(asked).toHaveLength(2);
});

test("second asks stop at one in twenty searches once the saved ones are spent", async () => {
  const seconds = new SecondAsks(20, 3);
  let asked = 0;
  for (let search = 0; search < 200; search++) asked += (await run([{ ms: 3 }, { ms: 0 }], { secondAskMs: 1 }, seconds)).asked.length - 1;
  expect(asked).toBeLessThanOrEqual(13);
  expect(asked).toBeGreaterThanOrEqual(12);
});

test("without a second ask left, a slow first one still has the whole budget", async () => {
  const none = new SecondAsks(20, 0);
  expect((await run([{ ms: 200 }], {}, none)).body).toBe("200");
  const stalled = await run([{ ms: 9999 }], {}, none);
  expect(stalled.asked).toHaveLength(1);
  expect(stalled.body).toBe("SearchTimeout");
  expect(stalled.ms).toBeLessThan(400);
});

test("a refusal spends every second ask, and a timeout does not", async () => {
  const seconds = new SecondAsks(20, 3);
  await run([{ ms: 5, status: 503 }, { ms: 5 }], {}, seconds);
  expect((await run([{ ms: 160 }, { ms: 5 }], {}, seconds)).asked).toHaveLength(1);
  const other = new SecondAsks(20, 3);
  await run([{ ms: 9999 }, { ms: 9999 }], {}, other);
  expect((await run([{ ms: 160 }, { ms: 5 }], {}, other)).asked).toHaveLength(2);
});
