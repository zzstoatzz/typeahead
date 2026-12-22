export type Try = { ms: number; status: number | null; error: string | null; fly_request_id: string | null };
export type Failure = { status: number | null; error: string };
export type Answer = { response: Response } | Failure;
export type Limits = { budgetMs: number; secondAskMs: number; maxTries: number; retryPauseMs: number; retryFloorMs: number };

/**
 * Bounds second asks to one in `every` searches, with up to `most` saved up. A
 * slot short of capacity is slow for everyone, and doubling those searches
 * would load it further. A refusal says it is short now, so it empties the
 * savings. Each Worker instance counts its own.
 */
export class SecondAsks {
  private searches: number;
  constructor(private readonly every: number, private readonly most: number) { this.searches = every * most; }
  earn() { this.searches = Math.min(this.searches + 1, this.every * this.most); }
  refused() { this.searches = 0; }
  take() {
    if (this.searches < this.every) return false;
    this.searches -= this.every;
    return true;
  }
}

type Asked = { stop: AbortController; answer: Promise<{ asked: Asked; answer: Answer }> };

function sleep(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); });
  return { done, cancel: () => clearTimeout(timer) };
}

/**
 * The first usable answer within the budget. An ask that fails is made again.
 * A first ask still unanswered after `secondAskMs` is left running beside a
 * second one if `seconds` allows, so a slow answer still counts, and the one
 * not used is stopped. When all fail, a refusal says more than a timeout.
 */
export async function askTwice(ask: (signal: AbortSignal) => Promise<Answer>, limits: Limits, seconds: SecondAsks): Promise<Answer> {
  seconds.earn();
  const deadline = Date.now() + limits.budgetMs;
  const open = new Set<Asked>();
  let tries = 0;
  let mayDouble = true;
  let refusal: Failure | undefined;
  const start = () => {
    tries++;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
    const asked: Asked = { stop, answer: ask(signal).then(answer => ({ asked, answer })) };
    open.add(asked);
  };
  start();
  while (true) {
    const wait = mayDouble && tries === 1 ? sleep(limits.secondAskMs) : undefined;
    const first = await Promise.race([...[...open].map(asked => asked.answer), ...(wait ? [wait.done] : [])]);
    wait?.cancel();
    if (first === null) {
      mayDouble = false;
      if (seconds.take()) start();
      continue;
    }
    open.delete(first.asked);
    if ("response" in first.answer) {
      for (const asked of open) {
        asked.stop.abort();
        void asked.answer.then(({ answer }) => "response" in answer ? answer.response.body?.cancel() : undefined).catch(() => {});
      }
      return first.answer;
    }
    if (first.answer.status !== null) {
      refusal = first.answer;
      seconds.refused();
    }
    if (open.size) continue;
    const pause = limits.retryPauseMs * tries * (0.5 + Math.random());
    if (tries >= limits.maxTries || deadline - Date.now() - pause < limits.retryFloorMs) return refusal ?? first.answer;
    await sleep(pause).done;
    start();
  }
}
