import { render } from "./home";
import site from "./site.json";
await Bun.write("dist/index.html", render());
const res = await Bun.build({
  entrypoints: ["gateway.ts"],
  target: "bun",
  outdir: "dist",
  plugins: [
    {
      name: "renderer",
      setup(b) {
        b.onLoad({ filter: /\.wasm$/ }, ({ path }) => ({
          contents:
            'import {readFileSync} from "node:fs";export default new WebAssembly.Module(readFileSync(import.meta.dir+"/' +
            path.split("/").pop() +
            '"))',
          loader: "js",
        }));
        b.onLoad({ filter: /image-renderer\/og\.ts$/ }, async ({ path }) => ({
          contents: (await Bun.file(path).text()).replaceAll(
            "typeahead.waow.tech",
            new URL(site.origin).hostname,
          ),
          loader: "ts",
        }));
      },
    },
  ],
});
if (!res.success) throw res.logs;
