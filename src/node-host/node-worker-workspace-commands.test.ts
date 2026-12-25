import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  AUTHENTICATED_REF_REFRESH_JS,
  NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
  workerGitInspectionArgv,
} from "../worker/workspace-git-policy.js";
import { runWorkspaceCommand } from "./node-worker-workspace-commands.js";
import { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => vi.unstubAllGlobals());

it("runs internal node commands in standalone script mode", async () => {
  vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
  const root = tempDirs.make("workspace-standalone-");
  await expect(
    runWorkspaceCommand({
      workspaceDir: root,
      homeDir: root,
      argv: ["node", "-e", "process.stdout.write(process.env.BUN_BE_BUN ?? 'unset')"],
    }),
  ).resolves.toBe("1");
});

it("preserves the shipped refresh command identity", () => {
  expect(createHash("sha256").update(AUTHENTICATED_REF_REFRESH_JS).digest("hex")).toBe(
    "9635c036c565dff6e31dae6fa193319be82fa20b4cc253ff6b4a0f899e20881a",
  );
});

it("executes negotiated inspection with the node-owned runtime", async () => {
  const host = tempDirs.make("workspace-owned-inspection-");
  const runtime = new NodeWorkerWorkspaceRuntime({
    root: path.join(host, "state"),
    env: { ...process.env, HOME: host },
  });
  const identity = {
    gatewayNamespace: "gateway",
    environmentId: "environment",
    sessionId: "session",
    generation: 1,
  };
  const setup = await runtime.exec({
    ...identity,
    argv: [path.basename(process.execPath), "-e", "process.stdout.write(process.env.HOME)"],
  });
  expect(setup.code, setup.stderr).toBe(0);
  const root = setup.workspaceDir;
  const homeDir = setup.stdout;
  const git = (args: string[]) =>
    runWorkspaceCommand({
      workspaceDir: root,
      homeDir,
      argv: [
        "git",
        "-c",
        "user.name=Inspection",
        "-c",
        "user.email=inspection@test.invalid",
        ...args,
      ],
    });
  await git(["init", "--quiet"]);
  await git(["commit", "--allow-empty", "--quiet", "-m", "base"]);
  const base = (await git(["rev-parse", "HEAD"])).trim();
  if (process.platform === "win32") {
    await fs.copyFile(process.execPath, path.join(root, "git.exe"));
    await fs.copyFile(process.execPath, path.join(root, "node.exe"));
  } else {
    const bin = path.join(homeDir, ".local", "bin");
    await fs.mkdir(bin, { recursive: true });
    for (const name of ["git", "node"]) {
      await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 86\n", { mode: 0o700 });
    }
  }
  for (const operation of ["head", "staged"] as const) {
    const result = await runtime.exec({
      ...identity,
      argv: [NODE_WORKSPACE_GIT_INSPECTION_COMMAND, root, base, operation],
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(operation === "head" ? base : "");
  }
  await expect(
    runtime.exec({
      ...identity,
      argv: [NODE_WORKSPACE_GIT_INSPECTION_COMMAND, host, base, "head"],
    }),
  ).rejects.toThrow("does not match its owner");
});

it("does not resolve inspection Git from the worker checkout", async () => {
  const root = tempDirs.make("workspace-git-executable-");
  const run = (argv: string[]) => runWorkspaceCommand({ workspaceDir: root, homeDir: root, argv });
  await run(["git", "init", "--quiet"]);
  await fs.writeFile(path.join(root, "tracked.txt"), "base");
  await run(["git", "add", "."]);
  await run([
    "git",
    "-c",
    "user.name=Inspection",
    "-c",
    "user.email=inspection@test.invalid",
    "commit",
    "--quiet",
    "-m",
    "base",
  ]);
  const base = (await run(["git", "rev-parse", "HEAD"])).trim();
  if (process.platform === "win32") {
    await fs.copyFile(process.execPath, path.join(root, "git.exe"));
  } else {
    await fs.writeFile(path.join(root, "git"), "#!/bin/sh\nexit 86\n", { mode: 0o700 });
    await fs.mkdir(path.join(root, ".local", "bin"), { recursive: true });
    await fs.writeFile(path.join(root, ".local", "bin", "git"), "#!/bin/sh\nexit 86\n", {
      mode: 0o700,
    });
  }
  await withEnvAsync({ PATH: `.${path.delimiter}${process.env.PATH ?? ""}` }, async () => {
    expect((await run(["git", "rev-parse", "HEAD"])).trim()).toBe(base);
    expect((await run(workerGitInspectionArgv(root, base, "head"))).trim()).toBe(base);
    expect(await run(workerGitInspectionArgv(root, base, "staged"))).toBe("");
  });
});

it("detects staged submodule changes hidden by repository configuration", async () => {
  const root = tempDirs.make("workspace-git-submodule-");
  const run = (argv: string[]) => runWorkspaceCommand({ workspaceDir: root, homeDir: root, argv });
  const git = (args: string[]) =>
    run(["git", "-c", "user.name=Inspection", "-c", "user.email=inspection@test.invalid", ...args]);
  await git(["init", "--quiet"]);
  await git(["commit", "--allow-empty", "--quiet", "-m", "one"]);
  const first = (await git(["rev-parse", "HEAD"])).trim();
  await git(["commit", "--allow-empty", "--quiet", "-m", "two"]);
  const second = (await git(["rev-parse", "HEAD"])).trim();
  await fs.writeFile(
    path.join(root, ".gitmodules"),
    '[submodule "module"]\n\tpath = module\n\turl = ./module\n\tignore = all\n',
  );
  await git(["add", ".gitmodules"]);
  await git(["update-index", "--add", "--cacheinfo", `160000,${first},module`]);
  await git(["commit", "--quiet", "-m", "submodule"]);
  const base = (await git(["rev-parse", "HEAD"])).trim();
  await git(["config", "submodule.module.ignore", "none"]);
  await expect(run(workerGitInspectionArgv(root, base, "staged"))).resolves.toBe("");
  await git(["update-index", "--cacheinfo", `160000,${second},module`]);
  await expect(run(workerGitInspectionArgv(root, base, "staged"))).rejects.toThrow(
    "workspace transfer apply failed",
  );
});

it("rejects successful capped Git indexes, including a cut at a complete NUL record", async () => {
  const root = tempDirs.make("workspace-command-");
  const command = (args: string[], maxOutputBytes?: number) => ({
    workspaceDir: root,
    homeDir: root,
    argv: ["git", "-C", root, ...args],
    maxOutputBytes,
  });
  const git = (args: string[], maxOutputBytes?: number) =>
    runWorkspaceCommand(command(args, maxOutputBytes));
  await git(["init", "--quiet"]);
  await fs.writeFile(path.join(root, "a.bin"), Buffer.from([0, 1, 2, 0, 10]));
  await fs.writeFile(path.join(root, "z-é.txt"), "second");
  await git(["add", "."]);
  expect(await git(["show", ":a.bin"])).toBe("\0\x01\x02\0\n");
  const args = ["ls-files", "--stage", "-z"];
  const full = await git(args);
  expect(full.split("\0").map((record) => record.split("\t")[1])).toEqual([
    "a.bin",
    "z-é.txt",
    undefined,
  ]);
  const bytes = Buffer.byteLength(full);
  await expect(git(args, bytes)).resolves.toBe(full);
  for (const cap of [8, Buffer.byteLength(full.slice(full.indexOf("\0") + 1))]) {
    const actual = await runCommandWithTimeout(command(args).argv, {
      cwd: root,
      timeoutMs: 10_000,
      maxOutputBytes: cap,
    });
    expect(actual).toMatchObject({
      code: 0,
      termination: "exit",
      stdoutTruncatedBytes: bytes - cap,
    });
    expect(Buffer.byteLength(actual.stdout)).toBe(cap);
    expect(actual.stdout).toBe(Buffer.from(full).subarray(-cap).toString());
    await expect(git(args, cap)).rejects.toThrow("command output was truncated");
  }
});
