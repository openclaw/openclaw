import { describe, expect, it } from "vitest";
import { isBunRuntime, isNodeRuntime, resolveRuntimeScriptPosition } from "./runtime-binary.js";

describe("isNodeRuntime", () => {
  it("rejects non-node runtimes", () => {
    expect(isNodeRuntime("/usr/bin/bun")).toBe(false);
    expect(isNodeRuntime("/usr/bin/node-dev")).toBe(false);
    expect(isNodeRuntime("/usr/bin/nodeenv")).toBe(false);
    expect(isNodeRuntime("/usr/bin/nodemon")).toBe(false);
  });
});

describe("isBunRuntime", () => {
  it("rejects non-bun runtimes", () => {
    expect(isBunRuntime("/usr/bin/node")).toBe(false);
    expect(isBunRuntime("/usr/bin/bunx")).toBe(false);
  });
});

it.each(["-p", "--print"])("keeps Node options after %s without an expression", (flag) => {
  expect(resolveRuntimeScriptPosition(["node", flag, "--interactive", "--eval=0"])).toMatchObject({
    interactive: true,
    sourceIndices: [3],
  });
  expect(resolveRuntimeScriptPosition(["node", flag]).sourceIndices).toEqual([]);
  expect(resolveRuntimeScriptPosition(["node", flag, "42"]).sourceIndices).toEqual([2]);
});

it.each(["-i", "--interactive"])("reports an active Node %s after eval", (flag) => {
  const args = ["node-22", "--eval=0"];
  expect(resolveRuntimeScriptPosition([...args, flag])).toEqual({
    position: { kind: "other" },
    operands: [],
    sourceIndices: [1],
    interactive: true,
  });
  for (const prefix of [["--title"], ["-"], ["--"], ["value"]]) {
    expect(resolveRuntimeScriptPosition([...args, ...prefix, flag]).interactive).toBeUndefined();
  }
  expect(resolveRuntimeScriptPosition(["node", "report.js", flag]).interactive).toBeUndefined();
});

it.each([["--dns-result-order", "ipv4first"], ["--dns-result-order=ipv4first"]])(
  "locates the Node script after DNS options %j",
  (...options) => {
    const argv = ["node", ...options, "/opt/claude/cli.cjs", "-p"];
    expect(resolveRuntimeScriptPosition(argv).position).toBe(options.length + 1);
  },
);
