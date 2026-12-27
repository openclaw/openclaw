import { expect, it } from "vitest";
import { recordUpdateCompatibilityRelease } from "../../scripts/lib/update-compat-chunks.mts";
import { fixtureFiles } from "./script-fixture-files.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it.each([
  ["2026.11.33", true, true, true, 1],
  ["2026.12.1-alpha.1", true, true, true, 1],
  ["2026.12.1-beta.1", true, true, true, 0],
  ["2026.12.1", true, true, true, 0],
  ["2027.1.1", true, true, true, 0],
  ["2027.1.1", false, true, true, 1],
  ["2027.1.1", true, false, true, 1],
  ["2027.1.1", true, true, false, 1],
] as const)(
  "records %s (launcher=%s, staged=%s, retained=%s) with %s aliases",
  (version, launcher, staged, retained, count) => {
    const f = fixtureFiles(createTempDir("update-compat-retained-"));
    const schemaVersions = { state: 41, agent: 43 };
    const identity = { version, buildId: "fixture", commit: "0".repeat(40) };
    const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
    f.json("package.json", { name: "openclaw", version, openclaw: { schemaVersions } });
    f.json("dist/build-info.json", identity);
    if (launcher) {
      f.write("release-launcher-forward.mjs", "export {};\n");
    }
    if (staged) {
      f.write("dist/run.mjs", "//!src/update/run.ts\nexport function run() {}\n");
    }
    if (retained) {
      f.write(
        "dist/retain.mjs",
        "//!src/infra/update-retained-runtime-imports.ts\nexport function retainUpdateRuntimeImports() {}\n",
      );
    }
    f.write(
      "dist/command.mjs",
      '//!src/cli/update-cli/update-command.ts\nexport async function finish() { const { run } = await import("./worker-abcdefgh.mjs"); return run(); }',
    );
    f.write(
      "dist/worker-abcdefgh.mjs",
      '//!src/state/migration-worker.ts\nexport function run() { return "old"; }',
    );
    const release = recordUpdateCompatibilityRelease({ packageDir: f.root, integrity });
    expect(release).toMatchObject({ ...identity, integrity, schemaVersions });
    expect(release.chunks).toHaveLength(count);
  },
);
