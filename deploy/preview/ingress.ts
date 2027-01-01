import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { validSecret } from "./edge";
import { oneUsePermit } from "./limits";

// Only used by a gateway explicitly configured for edge-only API ingress.
export function admittedRead(request: Request, secret: string) {
  const token = request.headers.get("authorization");
  const ip = request.headers.get("x-typeahead-client-ip");
  if (!validSecret(secret) || !token?.startsWith("Bearer ") || !ip || !isIP(ip))
    return null;
  const offered = token.slice(7);
  if (
    !validSecret(offered) ||
    !timingSafeEqual(Buffer.from(offered), Buffer.from(secret))
  )
    return null;
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.delete("x-typeahead-client-ip");
  headers.set("cf-connecting-ip", ip);
  return {
    request: new Request(request, { headers }),
    permit: oneUsePermit(ip),
  };
}
