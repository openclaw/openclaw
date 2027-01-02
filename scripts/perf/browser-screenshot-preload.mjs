import { writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { isMainThread } from "node:worker_threads";

const builder = /function buildMediaUnderstandingRegistry\([^)]*\)\s*\{/u;
if (isMainThread) {
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!url.startsWith("file:") || !url.includes("/dist/") || !loaded.source) {
        return loaded;
      }
      const source =
        typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
      if (!builder.test(source)) {
        return loaded;
      }
      writeSync(2, "BENCH registry-hook\n");
      return {
        ...loaded,
        source: source.replace(
          builder,
          '$&process.stderr.write("BENCH registry-build "+(performance.timeOrigin+performance.now())+"\\n");',
        ),
      };
    },
  });
}
