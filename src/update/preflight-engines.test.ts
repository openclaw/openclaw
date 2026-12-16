import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

const execMock = vi.hoisted(() => ({ runCommandWithTimeout: vi.fn() }));

vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return { ...actual, runCommandWithTimeout: execMock.runCommandWithTimeout };
});

import { preflight } from "./preflight.js";

type ExecResult = { code: number | null; stdout: string; stderr: string };

function mockCommands(results: { nodeVersion: string; engines: ExecResult }): void {
  execMock.runCommandWithTimeout.mockImplementation(async (argv: string[]): Promise<ExecResult> => {
    if (argv[0] === "npm" && argv[1] === "view") {
      return results.engines;
    }
    if (argv[0] === "node" || argv[0].endsWith("/node") || argv[0].endsWith("node")) {
      return { code: 0, stdout: `v${results.nodeVersion}\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  });
}

async function runPreflight(nodeVersion: string, engines: ExecResult) {
  mockCommands({ nodeVersion, engines });
  return await withOpenClawTestState({ label: "update-preflight-engines" }, async (state) =>
    preflight({
      runningRoot: state.root,
      target: { kind: "package", spec: "openclaw@2026.12.12", version: "2026.12.12" },
      prefix: state.root,
      node: path.join(state.root, "node"),
      env: { PATH: "" },
      statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
    }),
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

it("proceeds when the target's Node requirements cannot be read from the registry", async () => {
  const result = await runPreflight("26.12.1", {
    code: 1,
    stdout: "",
    stderr:
      "npm error code E503\nnpm error 503 Service Unavailable - GET https://registry.npmjs.org/openclaw",
  });
  expect(result).toEqual({ ok: true });
});

it("still refuses when the registry reports Node requirements this runtime cannot satisfy", async () => {
  const result = await runPreflight("26.12.1", {
    code: 0,
    stdout: '{"node": ">=99"}\n',
    stderr: "",
  });
  expect(result).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
});

it("still refuses when the registry reports Node requirements that match but the runtime is older", async () => {
  const result = await runPreflight("24.0.0", {
    code: 0,
    stdout: '{"node": ">=26.12.0"}\n',
    stderr: "",
  });
  expect(result).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
});

it("accepts when the registry reports Node requirements the runtime satisfies", async () => {
  const result = await runPreflight("26.12.1", {
    code: 0,
    stdout: '{"node": ">=26.12.0"}\n',
    stderr: "",
  });
  expect(result).toEqual({ ok: true });
});
