// Only for authenticated operators. A stalled store can still report its
// committed sequence. Never substitute a handed or previously cached cursor.
export async function cursorResponse(
  health: () => Promise<{ relay?: { cursor?: number } }>,
  lastAttempt: () => Promise<string | null>,
) {
  const headers = { "cache-control": "private, no-store" };
  try {
    const [store, stamp] = await Promise.all([health(), lastAttempt()]);
    const cursor = store.relay?.cursor;
    const attempt = stamp === null ? null : Number(stamp);
    if (
      cursor === undefined ||
      !Number.isSafeInteger(cursor) ||
      cursor <= 0 ||
      (attempt !== null && (!Number.isSafeInteger(attempt) || attempt <= 0))
    )
      throw Error("invalid diagnostic");
    return Response.json({ cursor, cron_last_attempt: attempt }, { headers });
  } catch {
    return Response.json(
      { error: "ServiceUnavailable" },
      { headers, status: 503 },
    );
  }
}

// A restart or delayed readiness should not skip this UTC hour. The
// scheduled handler persists the attempt before it runs the first step.
export function hourlyDue(stamp: string | null, now: number) {
  const prior = Number(stamp);
  return (
    !Number.isSafeInteger(prior) ||
    prior <= 0 ||
    prior > now ||
    Math.floor(prior / 3600000) !== Math.floor(now / 3600000)
  );
}
