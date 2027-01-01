// Optional adapter for the existing Worker. No Worker route is installed here.
import type { Env } from "../../src/types";
import { apiLimiter, clientIP, rateLimited } from "../../src/utils";

export const searchPaths = [
  "/xrpc/tech.waow.typeahead.searchActors",
  "/xrpc/app.bsky.actor.searchActorsTypeahead",
];
export const paths = [
  ...searchPaths,
  "/xrpc/app.bsky.actor.getProfile",
  "/xrpc/app.bsky.actor.getProfiles",
];

export type Edge = Pick<
  Env,
  "RATE_LIMITER" | "RATE_LIMITER_ALLOWED" | "RATE_LIMIT_ALLOWLIST"
> & {
  API_INGRESS_SECRET: string;
  API_INGRESS_ORIGIN: string;
};

export function validSecret(value: string | undefined): value is string {
  return !!value && /^[a-f0-9]{64}$/.test(value);
}

// Only the trusted edge reads CF-Connecting-IP. Never forward caller-supplied
// authorization, forwarding headers, cookies, or an arbitrary destination.
export async function edgeRead(
  request: Request,
  env: Edge,
  send: (request: Request) => Promise<Response> = fetch,
) {
  const url = new URL(request.url);
  if (request.method !== "GET" || !paths.includes(url.pathname)) return null;
  const origin = new URL(env.API_INGRESS_ORIGIN);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== env.API_INGRESS_ORIGIN ||
    origin.hostname === url.hostname ||
    !validSecret(env.API_INGRESS_SECRET)
  ) {
    throw Error("invalid API ingress configuration");
  }
  const ip = clientIP(request);
  if (ip === "unknown") return new Response(null, { status: 403 });
  if (!(await apiLimiter(env, ip).limit({ key: ip })).success)
    return rateLimited();
  const headers = new Headers({
    authorization: "Bearer " + env.API_INGRESS_SECRET,
    "x-typeahead-client-ip": ip,
  });
  for (const name of [
    "x-client",
    "origin",
    "referer",
    "accept",
    "user-agent",
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return send(
    new Request(origin.origin + url.pathname + url.search, {
      headers,
      redirect: "manual",
      signal: request.signal,
    }),
  );
}
