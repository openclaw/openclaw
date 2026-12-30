import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.env.OPENCLAW_TEST_BUN_LAUNCHER === "1").each([
  ["gives every Bun thread the same process clock", "./process-clock.bun.test-support.ts"],
  [
    "expires cross-store writes after delayed Bun worker startup without losing settlement",
    "./sqlite-source-fence.bun.test-support.ts",
  ],
  [
    "orders stock Bun checkpoints across a Linux clock correction",
    "./process-clock-linux.bun.test-support.ts",
  ],
  [
    "keeps the selected epoch without Linux FFI",
    "./process-clock-linux.bun.test-support.ts",
    "without-libc",
  ],
])("%s", (_name, fixture, mode?: string) => {
  const home = temp.make("process-clock-bun-");
  const result = spawnSync(
    process.env.BUN_BIN ?? "bun",
    [
      "--no-install",
      "--conditions=openclaw-custom",
      fileURLToPath(new URL(fixture, import.meta.url)),
      home,
      ...(mode ? [mode] : []),
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
