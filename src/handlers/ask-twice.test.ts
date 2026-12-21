import { expect, test } from "bun:test";
import { askTwice, type Answer, type Limits } from "./ask-twice";

const LIMITS: Limits = { budgetMs: 300, secondAskMs: 100, maxTries: 3, retryPauseMs: 5, retryFloorMs: 40 };

type Plan = { ms: number; status?: number };

async function run(plans: Plan[], limits: Partial<Limits> = {}) {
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
  }, { ...LIMITS, ...limits });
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
