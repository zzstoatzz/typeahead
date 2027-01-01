import { apiLimiter, clientIP } from "../../src/utils";

// Keep the graph work bounded even when several lookups finish together.
// Hand the next free slot directly to the sole waiter.
export function scopeSlots(waitMs = 100) {
  let active = 0;
  let waiting: (() => void) | undefined;
  return {
    async acquire(): Promise<boolean> {
      if (active < 3) {
        active++;
        return true;
      }
      if (waiting) return false;
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          waiting = undefined;
          resolve(false);
        }, waitMs);
        waiting = () => {
          clearTimeout(timer);
          waiting = undefined;
          resolve(true);
        };
      });
    },
    release() {
      if (waiting) waiting();
      else active--;
    },
  };
}

// Local fixed windows, shared by the two search and two profile routes.
export function limiter(max: number, now = Date.now) {
  const counts = new Map<string, number>();
  let reset = now() + 60000;
  return {
    async limit({ key }: { key: string }) {
      const t = now();
      if (t >= reset) {
        counts.clear();
        reset = t + 60000;
      }
      if (counts.size >= 50000 && !counts.has(key)) return { success: false };
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= max };
    },
  };
}

export function apiLimits(allowlist?: string, now = Date.now) {
  return {
    RATE_LIMITER: limiter(60, now),
    RATE_LIMITER_ALLOWED: limiter(1200, now),
    RATE_LIMITER_STRICT: limiter(10, now),
    RATE_LIMIT_ALLOWLIST: allowlist,
  };
}

// Scoped search does work before entering the Worker. Reserve the request
// here, and let that same invocation redeem its permit exactly once.
export async function reserveScope(request: Request, env: ReturnType<typeof apiLimits>) {
  const key = clientIP(request);
  const result = await apiLimiter(env, key).limit({ key });
  if (!result.success) return null;
  return oneUsePermit(key);
}

export function oneUsePermit(key: string) {
  let unused = true;
  const permit = {
    async limit(arg: { key: string }) {
      const success = unused && arg.key === key;
      unused = false;
      return { success };
    },
  };
  return { RATE_LIMITER: permit, RATE_LIMITER_ALLOWED: permit };
}
