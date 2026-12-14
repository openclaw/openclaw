import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveNodeRuntimeExecutable } from "openclaw/plugin-sdk/process-runtime";
import { it } from "vitest";

it("collects a settled turn while its Claude CLI process stays reusable", async () => {
  const node = resolveNodeRuntimeExecutable();
  if (!node) {
    throw new Error("The Claude CLI retention fixture requires a Node runtime.");
  }
  await promisify(execFile)(
    node,
    [
      "--expose-gc",
      "--import",
      "./scripts/tsx.mjs",
      fileURLToPath(new URL("./cli-runtime.retention.test-support.ts", import.meta.url)),
    ],
    { timeout: 45_000 },
  );
}, 50_000);
