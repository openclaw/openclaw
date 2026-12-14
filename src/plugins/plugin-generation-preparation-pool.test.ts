import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { NativeWorker } from "../infra/worker-native-handle.js";
import { closeDefaultRetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { withArtifactPreservingStateReads } from "../state/openclaw-state-db-readonly.js";
import { preparePluginGenerationArtifact } from "./plugin-generation-worker.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { writeArtifacts as writeTree } from "./public-surface.test-support.js";

vi.mock("../infra/worker-pool-sizing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/worker-pool-sizing.js")>()),
  resolveWorkerPoolSize: () => 2,
}));

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeDefaultRetainedNativeWorkerSource();
});

function pluginFixture(name: string) {
  const source = path.join(fs.realpathSync(temp.make(`plugin-preparation-${name}-`)), "source");
  writeTree(source, {
    "package.json": { name, type: "commonjs" },
    "index.js": `module.exports = ${JSON.stringify(name)};`,
  });
  return { rootDir: source, source: path.join(source, "index.js") };
}

it("prepares sibling plugins in separate workers and keeps each custody fork on its seed worker", async () => {
  const stateDir = fs.realpathSync(temp.make("plugin-preparation-state-"));
  const plugins = [pluginFixture("first"), pluginFixture("second")];
  const posts = vi.spyOn(NativeWorker.prototype, "postMessage");
  await withArtifactPreservingStateReads(() =>
    withPluginSourceCaptureStorage({ stateDir, placement: "temporary" }, async () => {
      const prepared = await Promise.all(plugins.map(preparePluginGenerationArtifact));
      try {
        for (const [index, { artifact }] of prepared.entries()) {
          const plugin = plugins[index]!;
          expect(fs.readFileSync(artifact.resolve(plugin.source), "utf8")).toContain(
            ["first", "second"][index],
          );
        }
      } finally {
        await Promise.all(prepared.map(({ artifact }) => artifact.disposeAsync()));
      }
    }),
  );
  const workersByRoot = new Map<string, Set<unknown>>();
  posts.mock.calls.forEach(([value], call) => {
    const input = isRecord(value) ? value.input : undefined;
    if (isRecord(input) && input.operation === "capture" && typeof input.rootDir === "string") {
      const workers = workersByRoot.get(input.rootDir) ?? new Set();
      workers.add(posts.mock.contexts[call]);
      workersByRoot.set(input.rootDir, workers);
    }
  });
  const [first, second] = plugins.map(({ rootDir }) => workersByRoot.get(rootDir));
  expect(first?.size).toBe(1);
  expect(second?.size).toBe(1);
  expect([...first!][0]).not.toBe([...second!][0]);
});
