import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

const assets = new URL("../../extensions/antigravity-native/assets/", import.meta.url);
const fixtures = [
  "local-service.test.mjs",
  "local-service-verification.test.mjs",
  "verification-guard/handoff.test.mjs",
];
const fullFixture = fileURLToPath(new URL("full-runner.test.py", assets));

it.skipIf(process.platform !== "linux" || !process.getuid?.())(
  "runs the standalone Antigravity service and browser guard suites with node:test",
  () => {
    execFileSync(
      resolveTestNodeExecPath(),
      ["--test", ...fixtures.map((file) => fileURLToPath(new URL(file, assets)))],
      { timeout: 45_000, encoding: "utf8", stdio: "pipe" },
    );
  },
  60_000,
);

it.skipIf(process.platform !== "linux" || !process.getuid?.())(
  "runs the offline Antigravity Full transport fixture with Python",
  () => {
    execFileSync("/usr/bin/python3", ["-I", "-B", fullFixture], {
      timeout: 30_000,
      encoding: "utf8",
      stdio: "pipe",
    });
  },
  40_000,
);
