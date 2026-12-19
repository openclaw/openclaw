import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createVitestCacheSlots } from "../../scripts/lib/vitest-cache-slots.mts";
import { createNodeEvalArgs } from "../../src/test-utils/node-process.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const owner = new URL("../../scripts/lib/vitest-cache-slots.mts", import.meta.url).href;

function fixture() {
  const root = fs.realpathSync(temporary.make("vitest-observation-cache-"));
  const env: NodeJS.ProcessEnv = { OPENCLAW_VITEST_OBSERVATION_DIR: path.join(root, "capture") };
  return {
    config: "test/vitest/vitest.unit-fast.config.ts",
    env,
    watchMode: false,
    cacheAssignment: { kind: "scheduler" as const, root },
  };
}

function visitInAnotherProcess(spec: ReturnType<typeof fixture>, joined = true) {
  const result = spawnSync(
    process.execPath,
    createNodeEvalArgs(`
import { createVitestCacheSlots } from ${JSON.stringify(owner)};
await createVitestCacheSlots()(${JSON.stringify(spec)}, async ({ env }) => {
  process.stdout.write(JSON.stringify(env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR ?? null));
  return { groupJoined: ${JSON.stringify(joined)} };
});
`),
    { encoding: "utf8", timeout: 15_000 },
  );
  expect(result.status, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as string | null;
}

it.skipIf(process.platform === "win32")(
  "isolates a concurrent command and refreshes native records only after the owner joins",
  async () => {
    const spec = fixture();
    let directory = "";
    await createVitestCacheSlots()(spec, async ({ env }) => {
      directory = env.OPENCLAW_VITEST_OBSERVATION_CACHE_DIR!;
      expect(directory).toBeTruthy();
      expect(env.OPENCLAW_VITEST_OBSERVATION_DIR).toBe(spec.env.OPENCLAW_VITEST_OBSERVATION_DIR);
      fs.writeFileSync(path.join(directory, "dependencies.json"), "previous native record");
      expect(visitInAnotherProcess(spec)).toBeNull();
      expect(fs.readFileSync(path.join(directory, "dependencies.json"), "utf8")).toBe(
        "previous native record",
      );
      return { groupJoined: true };
    });
    expect(visitInAnotherProcess(spec)).toBe(directory);
    expect(fs.existsSync(path.join(directory, "dependencies.json"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "retains exclusion after an owner exits with unjoined work",
  () => {
    const spec = fixture();
    const directory = visitInAnotherProcess(spec, false);
    expect(directory).toBeTruthy();
    fs.writeFileSync(path.join(directory!, "dependencies.json"), "unjoined native record");
    expect(visitInAnotherProcess(spec)).toBeNull();
    expect(fs.readFileSync(path.join(directory!, "dependencies.json"), "utf8")).toBe(
      "unjoined native record",
    );
  },
);
