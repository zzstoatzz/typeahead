import { ogTags } from "./theme";
import { WRAPPED_2026_HTML } from "./wrapped-2026";
import { WRAPPED_2026_OG_PNG_BASE64 } from "./wrapped-2026-og";

export const WRAPPED_OG_PATH = "/wrapped/og.png";

const TITLE = "<title>typeahead wrapped 2026</title>";

export function wrappedPage(): string {
  return WRAPPED_2026_HTML.replace(TITLE, ogTags({
    title: "typeahead wrapped 2026",
    description: "a year of actor search for atproto apps: 1.6M searches, 466 apps, 14.1M accounts.",
    path: "/wrapped",
    image: {
      path: WRAPPED_OG_PATH,
      alt: "typeahead wrapped 2026: 1,626,496 searches, 466 apps, 14.1M accounts",
    },
  }));
}

export function wrappedOgPng(): Uint8Array {
  return Uint8Array.from(atob(WRAPPED_2026_OG_PNG_BASE64), (c) => c.charCodeAt(0));
}
