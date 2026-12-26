import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { findNewFixedTimeouts } from "../../scripts/check-configurable-timeouts.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects new fixed runtime deadlines but permits defaults, delays and existing debt", () => {
  const root = tempDirs.make("openclaw-timeout-check-");
  const { write } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  git("init");
  const old = "request({ timeoutMs: 20 });\n";
  write("src/client.ts", old);
  git("add", ".");
  git("commit", "-m", "base");
  write("src/client.ts", old + "request({ timeoutMs: 20 });");
  write(
    "extensions/example/index.ts",
    "const LIMIT = 5 * 1_000;\nAbortSignal.timeout(\n LIMIT\n);",
  );
  write("packages/example/src/request.ts", "setTimeout(() => controller.abort(), 9000);");
  write("ui/src/request.ts", "request({ requestTimeoutMs: 3000 });");
  write("src/client.test.ts", "AbortSignal.timeout(1000);");
  git("add", ".");
  write("src/client.ts", old + "request({ timeoutMs: cfg.timeoutMs ?? 20 });");
  write(
    "extensions/example/index.ts",
    "const DEFAULT = 5000; AbortSignal.timeout(options.timeoutMs ?? DEFAULT);",
  );
  write(
    "packages/example/src/request.ts",
    'setTimeout(() => refresh("abort"), 9000); // AbortSignal.timeout(30)',
  );
  write("ui/src/request.ts", "request({ requestTimeoutMs: configured, timeout: 0 });");
  expect(findNewFixedTimeouts(root, ["--staged"])).toEqual([
    "extensions/example/index.ts:3 fixed AbortSignal.timeout: 5 * 1000",
    "packages/example/src/request.ts:1 fixed setTimeout: 9000",
    "src/client.ts:2 fixed timeoutMs: 20",
    "ui/src/request.ts:1 fixed requestTimeoutMs: 3000",
  ]);
  expect(findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  write(
    "src/extra.ts",
    "const timeoutSeconds = 30; request({ timeoutSeconds });\nraceWithTimeout(work, 200, fail);",
  );
  expect(findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([
    "src/extra.ts:1 fixed timeoutSeconds: 30",
    "src/extra.ts:2 fixed raceWithTimeout: 200",
  ]);
});
