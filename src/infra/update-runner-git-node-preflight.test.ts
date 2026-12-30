import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as runtimes from "../daemon/runtime-paths.js";
import * as processExec from "../process/exec.js";
import { execNodeEvalSync, resolveTestNodeExecPath } from "../test-utils/node-process.js";
import * as executables from "./executable-path.js";
import { prepareGitCandidateNodeRuntime } from "./update-runner-git-node-preflight.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const originalVersions = process.versions;
const originalExecPath = process.execPath;
const nodePath = path.resolve("fixture", "managed-node", "node");
const oldNodePath = path.resolve("fixture", "old-node", "node");
const supported = {
  status: "supported" as const,
  version: "26.12.1",
  sqliteVersion: "3.53.0",
  nodeSharedSqlite: false,
  sqliteProbe: { available: true, version: "3.53.0", text: true, blob: true, json: true },
};
let root: string;
const writeEngine = (node: string) =>
  fs.writeFile(path.join(root, "package.json"), JSON.stringify({ engines: { node } }));
const setHost = (versions: typeof process.versions, execPath = originalExecPath) => {
  Object.defineProperty(process, "versions", { value: versions });
  Object.defineProperty(process, "execPath", { value: execPath });
};
const windows = process.platform === "win32";
const executable = windows ? "node.exe" : "node";
const manager = windows ? "pnpm.cmd" : "pnpm";
const writeManager = (bin: string, unix: string, win: string) =>
  fs.writeFile(path.join(bin, manager), windows ? win : unix, { mode: 0o755 });

beforeEach(async () => {
  root = tempDirs.make("candidate-node-");
  await writeEngine(">=26.12.1");
  setHost({ ...originalVersions, bun: "1.4.3" });
  vi.spyOn(runtimes, "resolveSystemNodeInfo").mockResolvedValue(null);
  vi.spyOn(executables, "resolveExecutableFromPathEnv").mockImplementation((_name, directories) => {
    return directories[0] === path.dirname(nodePath) ? nodePath : oldNodePath;
  });
  vi.spyOn(runtimes, "resolveNodeRuntimeInfo").mockResolvedValue(supported);
});

afterEach(() => {
  setHost(originalVersions);
  vi.restoreAllMocks();
});

it.each([
  [undefined, 10_000, 5_000],
  [300, 10_000, 300],
  [8_000, 10_000, 8_000],
  [8_000, 2_000, 1_750],
] as const)(
  "limits Bun's Git preparation Node probe to %s within %i ms",
  async (configured, timeoutMs, expected) => {
    const { prepareGit } = await import("../update/prepare-git.js");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    vi.mocked(executables.resolveExecutableFromPathEnv).mockImplementation(() => {
      clock.mockReturnValue(1_250);
      return nodePath;
    });
    vi.mocked(runtimes.resolveNodeRuntimeInfo).mockRestore();
    const probe = vi.spyOn(processExec, "runExec").mockRejectedValue(new Error("no runtime"));
    const bin = path.dirname(nodePath);
    const result = await prepareGit({
      checkout: root,
      runningRoot: root,
      staging: root,
      sha: "a".repeat(40),
      node: path.join(bin, "bun"),
      env: {
        PATH: bin,
        OPENCLAW_TIMEOUTS: JSON.stringify({ "daemon.runtime-paths.runtime-probe": configured }),
      },
      timeoutMs,
    });
    expect(result).toMatchObject({ ok: false, reason: "preflight-node-runtime-incompatible" });
    expect(probe).toHaveBeenCalledWith(
      nodePath,
      expect.any(Array),
      expect.objectContaining({ timeoutMs: expected }),
    );
  },
);

it("binds the qualified system fallback when PATH has no Node", async () => {
  vi.mocked(runtimes.resolveSystemNodeInfo).mockResolvedValue({ ...supported, path: nodePath });
  const result = await prepareGitCandidateNodeRuntime(root, {});
  expect(result.env?.PATH).toBe(path.dirname(nodePath));
});

it("refuses unsafe SQLite even when the candidate engine accepts the version", async () => {
  vi.mocked(runtimes.resolveNodeRuntimeInfo).mockResolvedValue({
    ...supported,
    status: "unsupported",
  });
  const result = await prepareGitCandidateNodeRuntime(root, { PATH: path.dirname(nodePath) });
  expect(result.step).toMatchObject({ name: "preflight-node-runtime", exitCode: 1 });
  expect(result.step?.stderrTail).toContain("WAL-reset-safe SQLite");
  expect(result.env).toBeUndefined();
});

it.each([
  { runtime: "node", selectedFirst: false },
  { runtime: "bun", selectedFirst: false },
  { runtime: "node", selectedFirst: true },
])(
  "preserves scoped package tools under $runtime (selected Node first: $selectedFirst)",
  async ({ runtime, selectedFirst }) => {
    vi.mocked(runtimes.resolveNodeRuntimeInfo).mockRestore();
    vi.mocked(executables.resolveExecutableFromPathEnv).mockRestore();
    const realNode = resolveTestNodeExecPath();
    await writeEngine(">=24.22.1 <25 || >=26.12.1");
    const selectedBin = path.join(root, "selected-bin");
    const shadowBin = path.join(root, "shadow-bin");
    const scopedBin = path.join(root, "scoped-bin");
    await Promise.all([selectedBin, shadowBin, scopedBin].map((bin) => fs.mkdir(bin)));
    await fs.symlink(realNode, path.join(selectedBin, executable), "file");
    await fs.writeFile(path.join(shadowBin, executable), "not an executable", { mode: 0o755 });
    await writeManager(
      scopedBin,
      "#!/usr/bin/env node\nconsole.log(process.execPath);\n",
      '@echo off\r\nnode -p "process.execPath"\r\n',
    );
    await writeManager(
      selectedBin,
      "#!/bin/sh\necho wrong-pnpm\n",
      "@echo off\r\necho wrong-pnpm\r\n",
    );
    if (runtime === "node") {
      setHost(
        {
          ...originalVersions,
          node: execNodeEvalSync("process.stdout.write(process.versions.node)", { timeout: 5000 }),
          bun: undefined,
        },
        path.join(selectedBin, executable),
      );
    }
    const result = await prepareGitCandidateNodeRuntime(root, {
      PATH: (selectedFirst
        ? [selectedBin, scopedBin, shadowBin, selectedBin]
        : [scopedBin, shadowBin, selectedBin]
      ).join(path.delimiter),
    });
    expect(result.step).toBeUndefined();
    const observed = await processExec.runCommandWithTimeout([manager], {
      env: result.env,
      timeoutMs: 5000,
    });
    expect(observed.code).toBe(0);
    expect(observed.stdout.trim()).toBe(await fs.realpath(realNode));
  },
);

it("qualifies the actual package-tooling Node when the Node host has a custom executable name", async () => {
  setHost(
    { ...originalVersions, node: "26.12.1", bun: undefined },
    path.resolve("fixture", "node26"),
  );
  await writeEngine(">=24.22.1 <25 || >=26.12.1");
  const result = await prepareGitCandidateNodeRuntime(root, { PATH: path.dirname(nodePath) });
  expect(result.env?.PATH).toBe(path.dirname(nodePath));
});
