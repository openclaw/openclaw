import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function registerSessionMeasureSources(sourceRoot: string, sourceFiles: readonly string[]) {
  const sources = sourceFiles.map((file) => ({
    file,
    canonicalUrl: new URL(`../../${file}`, import.meta.url).href,
    replacementUrl: pathToFileURL(path.join(sourceRoot, file)),
    sha256: hash("sha256", readFileSync(path.join(sourceRoot, file)), "hex"),
    loads: 0,
  }));
  registerHooks({
    load(url, context, nextLoad) {
      const source = sources.find((entry) => entry.canonicalUrl === url);
      if (!source) {
        return nextLoad(url, context);
      }
      source.loads++;
      const loaded = nextLoad(source.replacementUrl.href, context);
      return { format: loaded.format, source: loaded.source, shortCircuit: true };
    },
  });
  function verifySources() {
    for (const source of sources) {
      assert(source.loads > 0, `Source hook did not load ${source.file}`);
      assert.equal(
        hash("sha256", readFileSync(source.replacementUrl), "hex"),
        source.sha256,
        `Source changed during measurement: ${source.file}`,
      );
    }
  }
  return { sources, verifySources };
}
