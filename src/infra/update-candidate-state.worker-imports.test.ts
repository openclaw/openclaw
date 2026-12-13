import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { execNodeEvalSync } from "../test-utils/node-process.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

const worker = vi.hoisted(() => ({ serve: vi.fn() }));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  parentPort: {},
}));
vi.mock("./worker-task-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-task-server.js")>()),
  serveWorkerTasks: worker.serve,
}));
// mock-isolation: Throw at the forbidden import boundary instead of loading the snapshot graph into a file worker.
vi.mock("./update-candidate-state.js", () => {
  throw new Error("file workers must not load state snapshot modules");
});
// mock-isolation: Loading the real diagnostics module would defeat the forbidden-import regression.
vi.mock("./update-candidate-state.diagnostics.js", () => {
  throw new Error("file workers must not load subprocess diagnostics");
});

it("starts the file worker without loading the subprocess-only snapshot graph", async () => {
  await import("./update-candidate-state.worker.js");
  expect(worker.serve).toHaveBeenCalledOnce();
});

it.each([undefined, "committed", "paired"])(
  "reads %s database generations without loading snapshot discovery",
  (generationFormat) => {
    const stateDir = fs.realpathSync(dirs.make("generation-worker-imports-"));
    const file = path.join(stateDir, "source.sqlite");
    const missing = path.join(stateDir, "missing.sqlite");
    using database = new DatabaseSync(file);
    database.exec("CREATE TABLE retained(value); INSERT INTO retained VALUES (7);");
    database.close();
    const output = execNodeEvalSync(
      `import { registerHooks } from "node:module";
       registerHooks({ load(url, context, nextLoad) {
         if (url.endsWith("/update-candidate-state.ts")) {
           throw new Error("generation reads must not load snapshot discovery");
         }
         return nextLoad(url, context);
       }});
       await import(${JSON.stringify(new URL("./update-candidate-state.worker.ts", import.meta.url).href)});`,
      {
        imports: [new URL("../../scripts/tsx.mjs", import.meta.url).href],
        input: JSON.stringify({
          mode: "database-generations",
          paths: [file, missing],
          stateDir,
          generationFormat,
        }),
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        timeout: 30_000,
      },
    );
    const generations = { [file]: expect.any(String), [missing]: null };
    expect(JSON.parse(output)).toEqual(
      generationFormat === "paired"
        ? {
            committed: generations,
            physical: generations,
            emptyReaderAlternates: { [file]: expect.any(String) },
            rebuiltIndexAlternates: {},
          }
        : generations,
    );
  },
);
