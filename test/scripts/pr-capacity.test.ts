import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("runs contributor-capacity policy through the real admission and Labeler entry points", () => {
  const result = spawnSync(
    resolveTestNodeExecPath(),
    ["--test", fileURLToPath(new URL("./pr-capacity.node.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 30000 },
  );
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
}, 35000);
