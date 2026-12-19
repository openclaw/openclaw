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

it("locates the entry after compiler flags OpenClaw forwards to its children", () => {
  const argv = ["/usr/bin/node", "--no-maglev", "--no-opt", "/app/dist/index.js", "gateway"];
  expect(resolveRuntimeScriptPosition(argv).position).toBe(3);
});

describe("isBunRuntime", () => {
  it("rejects non-bun runtimes", () => {
    expect(isBunRuntime("/usr/bin/node")).toBe(false);
    expect(isBunRuntime("/usr/bin/bunx")).toBe(false);
  });
});

it.each([["--dns-result-order", "ipv4first"], ["--dns-result-order=ipv4first"]])(
  "locates the Node script after DNS options %j",
  (...options) => {
    const argv = ["node", ...options, "/opt/claude/cli.cjs", "-p"];
    expect(resolveRuntimeScriptPosition(argv).position).toBe(options.length + 1);
  },
);
