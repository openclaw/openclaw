// Daemon runtime binary tests cover runtime executable resolution.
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

describe("resolveRuntimeScriptPosition (shell inline source)", () => {
  const longNoop = ": " + "x".repeat(260) + "/y";

  it("marks POSIX inline-command source so the workspace guard skips realpath", () => {
    expect(resolveRuntimeScriptPosition(["bash", "-lc", longNoop]).sourceIndices).toEqual([2]);
    expect(resolveRuntimeScriptPosition(["bash", "-c", longNoop]).sourceIndices).toEqual([2]);
    expect(resolveRuntimeScriptPosition(["/bin/bash", "-xc", longNoop]).sourceIndices).toEqual([2]);
    expect(resolveRuntimeScriptPosition(["zsh", "--command", longNoop]).sourceIndices).toEqual([2]);
  });

  it("marks nushell inline source", () => {
    expect(resolveRuntimeScriptPosition(["nu", "-e", longNoop]).sourceIndices).toEqual([2]);
  });

  it("leaves shell script files and positional paths subject to confinement", () => {
    expect(resolveRuntimeScriptPosition(["bash", "/tmp/script.sh"]).sourceIndices).toEqual([]);
    expect(
      resolveRuntimeScriptPosition(["bash", "-lc", "echo hi", "/outside/path"]).sourceIndices,
    ).toEqual([2]);
    expect(resolveRuntimeScriptPosition(["bash", "--", "-c", longNoop]).sourceIndices).toEqual([]);
  });

  it("keeps bash startup-option script operands confined (shared parser)", () => {
    // `-norc`/`-rcfile` are startup options; their operand is a script file, not
    // inline source. A local trailing-`-c` regex used to exempt it.
    expect(
      resolveRuntimeScriptPosition(["bash", "-norc", "/outside/script.sh"]).sourceIndices,
    ).toEqual([]);
    expect(
      resolveRuntimeScriptPosition(["bash", "-norc", "script.sh", "true"]).sourceIndices,
    ).toEqual([]);
    expect(
      resolveRuntimeScriptPosition(["bash", "-rcfile", "/outside/rc", "script.sh"]).sourceIndices,
    ).toEqual([]);
    // A real combined inline flag still resolves its source operand.
    expect(
      resolveRuntimeScriptPosition(["bash", "-norc", "-ec", longNoop]).sourceIndices,
    ).toEqual([3]);
  });

  it("does not mark source when no inline command operand is present", () => {
    expect(resolveRuntimeScriptPosition(["bash", "-lc"]).sourceIndices).toEqual([]);
    expect(resolveRuntimeScriptPosition(["echo", "-c", longNoop]).sourceIndices).toEqual([]);
  });

  it("keeps runtime eval source behavior unchanged", () => {
    expect(resolveRuntimeScriptPosition(["node", "-e", longNoop]).sourceIndices).toEqual([2]);
  });
});
