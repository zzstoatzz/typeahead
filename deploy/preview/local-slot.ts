// Searches have their own retry policy. A profile lookup can lose the same
// admission race before scoped search even starts. Reuse its original timeout
// and allow just one extra lookup in flight across the whole gateway.
export function localSlot(origin: string, ready: () => boolean) {
  let retrying = false;
  return {
    async fetch(url: string, init: RequestInit = {}) {
      const response = await fetch(url, init);
      if (
        response.status !== 503 ||
        !url.startsWith(origin + "/actors?") ||
        (init.method ?? "GET") !== "GET" ||
        !init.signal ||
        retrying
      ) return response;

      const body = await response.clone().json().catch(() => null);
      if (body?.error !== "search admission exhausted" ||
          retrying || init.signal.aborted || !ready()) return response;
      retrying = true;
      try {
        await response.body?.cancel().catch(() => {});
        init.signal.throwIfAborted();
        const retry = await fetch(url, init);
        console.info(JSON.stringify({ event: "actor_admission_retry", status: retry.status }));
        return retry;
      } finally {
        retrying = false;
      }
    },
  };
}
