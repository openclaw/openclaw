import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isMainThread } from "node:worker_threads";

const output = process.env.OPENCLAW_ROSTER_TRACE;
if (output && isMainThread && process.argv[1] === process.env.OPENCLAW_ROSTER_ENTRY) {
  let current;
  const count = process.env.OPENCLAW_ROSTER_COUNTS === "1";
  globalThis.observeRoster = {
    metadata(fn, args) {
      const parent = current;
      const event = { hit: null, selected: false, dirs: [] };
      current = event;
      try {
        const start = performance.now();
        const result = fn(...args);
        event.ms = performance.now() - start;
        event.selected = result.byPluginId.has("bench-plugin-01");
        if (event.dirs.length) {
          appendFileSync(output, JSON.stringify(event) + "\n");
        }
        return result;
      } finally {
        current = parent;
      }
    },
    cache(snapshot) {
      if (current) {
        current.hit = Boolean(snapshot);
      }
      return snapshot;
    },
    workspaces(fn, args) {
      if (!current) {
        return fn(...args);
      }
      const entries = args[0].agents?.entries;
      const hasOwn = Object.hasOwn;
      let reads = 0;
      if (count) {
        Object.hasOwn = (target, key) => {
          if (target === entries) {
            reads++;
          }
          return hasOwn(target, key);
        };
      }
      try {
        const start = performance.now();
        const result = fn(...args);
        current.dirs.push({
          ms: performance.now() - start,
          size: result.length,
          frozen: Object.isFrozen(entries),
          reads: count ? reads : undefined,
        });
        return result;
      } finally {
        if (count) {
          Object.hasOwn = hasOwn;
        }
      }
    },
  };
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!/\/dist\/(?:workspace-dirs|io\.plugin-metadata)-[^/]+\.m?js$/u.test(url)) {
        return result;
      }
      let source =
        typeof result.source === "string"
          ? result.source
          : Buffer.from(result.source).toString("utf8");
      for (const [name, method] of [
        ["resolveConfigWidePluginMetadataSnapshot", "metadata"],
        ["listAgentWorkspaceDirs", "workspaces"],
      ]) {
        source = source.replace(
          "function " + name + "(",
          "function " +
            name +
            "(...args){return globalThis.observeRoster." +
            method +
            "(original" +
            name +
            ",args)}function original" +
            name +
            "(",
        );
      }
      source = source.replace(
        /\breadPluginMetadataSnapshotCache\(\w+\)/u,
        "globalThis.observeRoster.cache($&)",
      );
      return { ...result, source };
    },
  });
}
