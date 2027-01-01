// Only the redacted heartbeat leaves the host. Allow one missed minute.
export function operations(data: unknown, now: number): boolean {
  if (
    !data ||
    typeof data !== "object" ||
    !("ok" in data) ||
    data.ok !== true ||
    !("checked_at" in data) ||
    typeof data.checked_at !== "number" ||
    !Number.isSafeInteger(data.checked_at)
  )
    return false;
  const age = now - data.checked_at * 1000;
  return age >= -5000 && age < 150000;
}
