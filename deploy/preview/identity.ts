// The handle belongs to one host. A preview must never claim its identity.
export function serviceDid(origin: string, identity: { host: string; did: string }) {
  return origin === "https://" + identity.host ? identity.did : undefined;
}
