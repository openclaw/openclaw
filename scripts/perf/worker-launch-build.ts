// Build only the portable worker and its owned subprocesses for worker-launch.perf.test.ts.
// OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE=1 OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=1 \
// node --import ./scripts/tsx.mjs scripts/perf/worker-launch-build.ts /absolute/bundle/root
import assert from "node:assert/strict";
import { cp, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "tsdown";
import configs from "../../tsdown.config.ts";

const root = process.argv[2];
assert(root && path.isAbsolute(root), "Pass an absolute output bundle root");
await mkdir(root, { recursive: true });
assert((await readdir(root)).length === 0, "Use an empty output bundle root");
for (const config of configs) {
  if (
    config.entry &&
    !Array.isArray(config.entry) &&
    typeof config.entry === "object" &&
    Object.keys(config.entry).some((name) => name.startsWith("worker/"))
  ) {
    const { bundles } = await build({
      ...config,
      config: false,
      outDir: path.join(root, ".build"),
      clean: false,
    });
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
}
await cp(path.join(root, ".build/worker"), root, { recursive: true });
await rm(path.join(root, ".build"), { recursive: true });
const entry = path.join(root, "worker.mjs");
await rename(entry, path.join(root, "worker-measured.mjs"));
await writeFile(
  entry,
  `import { writeFileSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
writeFileSync(path.join(process.env.TMPDIR, "worker-launch-entry"), String(performance.timeOrigin + performance.now()));
channel("net.client.socket").subscribe(({ socket }) => socket.once("connect", () => {
  writeFileSync(path.join(process.env.TMPDIR, "worker-launch-connect"), String(performance.timeOrigin + performance.now()));
}));
await import("./worker-measured.mjs");
`,
);
