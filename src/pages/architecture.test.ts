import { expect, test } from "bun:test";
import { architecturePage } from "./architecture";

const html = architecturePage();

test("every script on the page parses", () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
  expect(scripts.length).toBeGreaterThan(1);
  for (const script of scripts) expect(() => new Function(script)).not.toThrow();
});

test("everything a step or a part lights up is on the map", () => {
  const drawn = new Set([...html.matchAll(/data-id="([^"]+)"/g)].map((match) => match[1]));
  const lit = [...html.matchAll(/"(?:lit|near)":\[([^\]]*)\]/g)].flatMap((match) => (match[1] ?? "").split(",").map((id) => id.replaceAll('"', "")));
  expect(lit.length).toBeGreaterThan(0);
  expect(lit.filter((id) => !drawn.has(id))).toEqual([]);
});

test("the parts link to what they are built with", () => {
  expect(html).toContain("https://github.com/quickwit-oss/tantivy");
  expect(html).toContain("https://tangled.org/zzstoatzz.io/zkv");
});
