// Runs inside the private slot. Only the two local control reads cross the socket.
Bun.serve({
  hostname: "127.0.0.1",
  port: 18777,
  async fetch(r) {
    const u = new URL(r.url);
    if (
      r.method !== "GET" ||
      !["/slot/control/policy", "/slot/control/index-requests"].includes(
        u.pathname,
      )
    )
      return new Response("", { status: 404 });
    return fetch("http://localhost" + u.pathname + u.search, {
      unix: "/control/slot.sock",
      headers: r.headers,
      signal: AbortSignal.timeout(4000),
    });
  },
});
