import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import * as processExec from "../process/exec.js";
import type { SpawnResult } from "../process/exec.js";
import { buildWindowsCmdExeCommandLine } from "../process/windows-command.js";
import { preparePackage } from "./prepare-package.js";

const exec = promisify(execFile);
let root: string;
const npm = requireNodeTool("npm");
const node = requireNodeTool("node");
const spec = "openclaw@2026.12.12";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw pack & retry-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function failedPack(code: string, extra: Partial<SpawnResult> = {}): SpawnResult {
  return {
    code: 1,
    signal: null,
    killed: false,
    termination: "exit",
    stdout: JSON.stringify({ error: { code } }),
    stderr: `npm error code ${code}\n`,
    ...extra,
  };
}

function prepare(onStep?: Parameters<typeof preparePackage>[0]["onStep"]) {
  return preparePackage({
    spec,
    staging: root,
    npm: [npm],
    node,
    timeoutMs: 10_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      npm_config_cache: path.join(root, "cache"),
      npm_config_offline: "true",
    },
    onStep,
  });
}

it("retries with Windows-safe destinations, discards partial bytes, and installs the archive", async () => {
  const payload = path.join(root, "payload", "package");
  await fs.mkdir(payload, { recursive: true });
  await fs.writeFile(
    path.join(payload, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.12.12" }),
  );
  const archive = path.join(root, "fixture.tar.gz");
  await exec("tar", ["-czf", archive, "-C", path.dirname(payload), "package"]);
  const run = processExec.runCommandWithTimeout;
  const downloads: string[] = [];
  const commands: string[][] = [];
  const onStep = vi.fn();
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
    if (argv[1] !== "pack") {
      return run(argv, options);
    }
    const destination = path.resolve(
      root,
      argv.find((arg) => arg.startsWith("--pack-destination="))?.split("=")[1] ?? ".",
    );
    buildWindowsCmdExeCommandLine("C:\\Program Files\\nodejs\\npm.cmd", argv.slice(1));
    downloads.push(destination);
    commands.push(argv.filter((arg) => !arg.startsWith("--pack-destination=")));
    if (downloads.length === 1) {
      await fs.writeFile(path.join(destination, "partial.tgz"), "unfinished archive");
      return failedPack("EIDLETIMEOUT");
    }
    await fs.copyFile(archive, path.join(destination, "openclaw-2026.12.12.tgz"));
    return { code: 0, signal: null, killed: false, termination: "exit", stdout: "[]", stderr: "" };
  });

  expect(await prepare(onStep)).toMatchObject({ ok: true, version: "2026.12.12" });
  expect(commands).toHaveLength(2);
  expect(commands[1]).toEqual(commands[0]);
  expect(commands[0]).toContain(spec);
  expect(downloads[1]).not.toBe(downloads[0]);
  for (const directory of downloads) {
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(
    JSON.parse(await fs.readFile(path.join(root, "openclaw", "package.json"), "utf8")).version,
  ).toBe("2026.12.12");
  expect(onStep).toHaveBeenCalledWith(
    "pack-retry",
    "in_progress",
    expect.stringContaining("EIDLETIMEOUT"),
  );
  expect(onStep).toHaveBeenCalledWith("pack-retry", "completed");
});

it.each(["EIDLETIMEOUT", "ECONNRESET"])(
  "stops after a second %s without installing",
  async (code) => {
    const run = vi.spyOn(processExec, "runCommandWithTimeout").mockResolvedValue(failedPack(code));
    expect(await prepare()).toMatchObject({ ok: false, stderrTail: expect.stringContaining(code) });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.every(([argv]) => argv[1] === "pack")).toBe(true);
  },
);

it.each([
  ["auth", failedPack("E401")],
  ["not found", failedPack("E404")],
  ["integrity", failedPack("EINTEGRITY")],
  ["permission", failedPack("EACCES")],
  [
    "message continuation",
    failedPack("E400", {
      stderr:
        "custom error heading error code E400\ncustom error heading error code EIDLETIMEOUT\n",
    }),
  ],
  ["invalid JSON", failedPack("EIDLETIMEOUT", { stdout: "not JSON" })],
  ["cancellation", failedPack("EIDLETIMEOUT", { termination: "signal", code: null })],
  ["signal", failedPack("EIDLETIMEOUT", { signal: "SIGTERM" })],
  ["killed", failedPack("EIDLETIMEOUT", { killed: true })],
  ["deadline", failedPack("EIDLETIMEOUT", { termination: "timeout" })],
  ["uncertain cleanup", failedPack("EIDLETIMEOUT", { cleanup: "uncertain" })],
  ["output limit", failedPack("EIDLETIMEOUT", { outputLimitExceeded: true })],
] as const)("does not retry %s", async (_name, result) => {
  const run = vi.spyOn(processExec, "runCommandWithTimeout").mockResolvedValue(result);
  expect(await prepare()).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not renew the preparation deadline for a retry", async () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const run = vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async () => {
    now += 4_000;
    return failedPack("ECONNRESET");
  });
  await prepare();
  expect(
    run.mock.calls.map(([, options]) =>
      typeof options === "number" ? options : options.timeoutMs,
    ),
  ).toEqual([10_000, 6_000]);
});

it("does not start a retry after the shared deadline expires", async () => {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const run = vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async () => {
    now += 10_000;
    return failedPack("EIDLETIMEOUT");
  });
  expect(await prepare()).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not retry an archive that fails validation after a successful pack", async () => {
  const run = vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
    const destination = path.resolve(
      root,
      argv.find((arg) => arg.startsWith("--pack-destination="))?.split("=")[1] ?? ".",
    );
    await fs.writeFile(path.join(destination, "invalid.tgz"), "not a tar archive");
    return { code: 0, signal: null, killed: false, termination: "exit", stdout: "[]", stderr: "" };
  });
  expect(await prepare()).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
});
