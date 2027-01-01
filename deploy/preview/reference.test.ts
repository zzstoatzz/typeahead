import { expect, test } from "bun:test";
import { reference } from "./reference";

test("preview references describe the API the gateway serves", () => {
  for (const path of ["/llms.txt", "/docs"]) {
    const page = reference.get(path)!;
    for (const phrase of ["followingOf", "followersOf", "before the result limit", "uncached", "404", "503"])
      expect(page).toContain(phrase);
    expect(page).not.toMatch(
      /edge-cached|cached for five minutes|Two slots|does not hold|manual operator failover/,
    );
  }
});
test("all interactive map steps and neighbors point to visible nodes", () => {
  const page = reference.get("/architecture")!;
  expect(page).toContain("Helsinki");
  expect(page).not.toMatch(/slot A|slot B|Fly|R2, says slot/);
  const map = JSON.parse(page.match(/var DATA = (.+);/)![1]);
  expect(map.stories.length).toBe(3);
  const ids = Object.keys(map.parts);
  for (const id of ids) {
    expect(page).toContain('data-id="' + id + '"');
    for (const near of map.parts[id].near) expect(ids).toContain(near);
  }
  for (const step of map.stories.flat()) {
    for (const id of step.lit) expect(ids).toContain(id);
    for (const path of step.paths) expect(page).toContain('class="wire" d="' + path + '"');
  }
});
