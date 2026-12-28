import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { spawnCommand } from "../../process/exec.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { listingScopes } from "./listing-scopes.js";
import { createRemoteShellSandboxBackend } from "./remote-shell-backend.js";
import {
  createRemoteShellSandboxSession,
  type RemoteShellSandboxSession,
} from "./remote-shell-transport.js";

type RemoteShellUploadParams = Parameters<RemoteShellSandboxSession["uploadDirectory"]>[0];

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function sandboxConfig(workspaceRoot: string, scope?: "session") {
  const sandbox = {
    mode: "all",
    backend: "ssh",
    scope,
    workspaceAccess: "rw",
    ssh: { target: "unused", workspaceRoot },
  } satisfies NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["sandbox"];
  return resolveSandboxConfigForAgent({ agents: { defaults: { sandbox } } }, "test");
}

const emptyResult = () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 });
const expectText = async (file: string, text: string) =>
  expect(await fs.readFile(file, "utf8")).toBe(text);
const run = (backend: Awaited<ReturnType<typeof createRemoteShellSandboxBackend>>) =>
  backend.runShellCommand({ script: "true" });
function waitForUpload(
  gate: ReturnType<typeof createEnteredGate>,
  operation: ReturnType<typeof run>,
) {
  return Promise.race([
    gate.entered,
    operation.then(() => {
      throw new Error("Workspace initialization finished before reaching the upload gate");
    }),
  ]);
}
async function writeFile(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
function createBackend(
  workspaceDir: string,
  createSession: () => Promise<RemoteShellSandboxSession>,
  options: Partial<Parameters<typeof createRemoteShellSandboxBackend>[0]> = {},
  backendOptions: Partial<Parameters<typeof createRemoteShellSandboxBackend>[1]> = {},
) {
  return createRemoteShellSandboxBackend(
    {
      cfg: sandboxConfig(path.join(workspaceDir, "remote")),
      scopeKey: "command-cancellation",
      sessionKey: "test",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      skillsWorkspaceDir: workspaceDir,
      ...options,
    },
    { ...backendOptions, createSession },
  );
}

async function createCommandCancellationFixture(
  workspaceDir = tempDirs.make("remote-shell-cancellation-"),
  backendOptions: Partial<Parameters<typeof createRemoteShellSandboxBackend>[1]> = {},
) {
  const session = {
    runCommand: vi.fn<RemoteShellSandboxSession["runCommand"]>(async () => ({
      ...emptyResult(),
      stdout: Buffer.from("1\n"),
    })),
    uploadDirectory: vi.fn<RemoteShellSandboxSession["uploadDirectory"]>(async () => {}),
    prepareExec: async () => {
      throw new Error("unexpected exec preparation");
    },
    dispose: vi.fn(async () => {}),
  } satisfies RemoteShellSandboxSession;
  const createSession = vi.fn(async () => session);
  const backend = await createBackend(workspaceDir, createSession, {}, backendOptions);
  await run(backend);
  session.runCommand.mockClear();
  session.uploadDirectory.mockClear();
  session.dispose.mockClear();
  createSession.mockClear();
  return { backend, session, createSession };
}

describe("remote shell command cancellation", () => {
  it.each(["acquire", "clear", "upload"] as const)(
    "cancels during %s and joins remote work and session disposal before rejecting",
    async (phase) => {
      const { backend, session, createSession } = await createCommandCancellationFixture();
      const controller = new AbortController();
      const work = createEnteredGate();
      const disposal = createEnteredGate();
      const onAbort = vi.fn();
      const onComplete = vi.fn();
      const hold = async (signal?: AbortSignal) => {
        signal?.addEventListener("abort", onAbort, { once: true });
        await work.wait();
        signal?.throwIfAborted();
      };
      if (phase === "acquire") {
        createSession.mockImplementationOnce(async () => {
          await work.wait();
          return session;
        });
      } else if (phase === "clear") {
        session.runCommand.mockImplementationOnce(async ({ signal }) => {
          await hold(signal);
          return emptyResult();
        });
      } else {
        session.uploadDirectory.mockImplementationOnce(({ signal }) => hold(signal));
      }
      session.dispose.mockImplementationOnce(disposal.wait);
      const result = backend
        .runShellCommand({ script: "touch sentinel", signal: controller.signal })
        .catch((error: unknown) => error)
        .finally(onComplete);
      try {
        await work.entered;
        controller.abort(new Error("interrupt deadline"));
        expect(onAbort).toHaveBeenCalledTimes(phase === "acquire" ? 0 : 1);
        expect(session.dispose).not.toHaveBeenCalled();
        expect(onComplete).not.toHaveBeenCalled();
        work.release();
        await disposal.entered;
        expect(onComplete).not.toHaveBeenCalled();
        disposal.release();
        expect(await result).toMatchObject({ message: "interrupt deadline" });
        expect(session.runCommand).toHaveBeenCalledTimes(phase === "acquire" ? 0 : 1);
        expect(session.uploadDirectory).toHaveBeenCalledTimes(phase === "upload" ? 1 : 0);
        expect(session.dispose).toHaveBeenCalledOnce();
      } finally {
        work.release();
        disposal.release();
        await result;
      }
    },
  );
});

describe("remote skills refresh", () => {
  it.each(["shell", "workdir"])("returns original SSH rejection for %s refresh", async (entry) => {
    const { backend, session } = await createCommandCancellationFixture();
    const original = Object.assign(
      new Error("ssh: connect to host private.example port 22: Connection refused"),
      { code: 255, stderr: Buffer.from("original") },
    );
    session.runCommand.mockRejectedValueOnce(
      Object.assign(new Error("Connection failed", { cause: original }), {
        code: 255,
        sshFailure: "SANDBOX_SSH_CONNECTION",
      }),
    );
    await expect(
      entry === "shell" ? run(backend) : backend.validateWorkdir!(backend.workdir),
    ).rejects.toBe(original);
  });
  it.each(["shell", "workdir"])("preserves raw refresh failure for %s", async (entry) => {
    const { backend, session } = await createCommandCancellationFixture();
    const error = Object.assign(new Error("unsafe remote directory component: /private/skills"), {
      code: 1,
      stderr: Buffer.from("original"),
    });
    session.runCommand.mockRejectedValueOnce(error);
    await expect(
      entry === "shell" ? run(backend) : backend.validateWorkdir!(backend.workdir),
    ).rejects.toBe(error);
  });

  it("preserves the SSH root refusal and redacts the mount for managed refresh", async () => {
    const { backend, session } = await createCommandCancellationFixture();
    const cause = Object.assign(new Error("unsafe remote root symlink: /private/root"), {
      code: 1,
    });
    session.runCommand.mockRejectedValueOnce(cause);
    await expect(
      listingScopes().get(backend.runShellCommand)!(() =>
        backend.runRemoteShellScript({ script: "true" }),
      ),
    ).rejects.toMatchObject({
      code: "SANDBOX_WORKSPACE_ROOT_SYMLINK",
      cause,
      message: "Sandbox workspace root is a symlink. Check the workspace mount.",
    });
    expect(session.runCommand).toHaveBeenCalledOnce();
    expect(session.uploadDirectory).not.toHaveBeenCalled();
    session.runCommand.mockRejectedValueOnce(cause);
    await expect(run(backend)).rejects.toBe(cause);
  });
  it("classifies a blocked skills directory before listing without disclosing its path", async () => {
    const { backend, session } = await createCommandCancellationFixture();
    const cause = Object.assign(new Error("unsafe remote directory symlink: /private/skills"), {
      code: 1,
    });
    session.runCommand.mockRejectedValueOnce(cause);
    await expect(
      listingScopes().get(backend.runShellCommand)!(() =>
        backend.runRemoteShellScript({ script: "true" }),
      ),
    ).rejects.toMatchObject({
      code: "SANDBOX_WORKSPACE_SYMLINK",
      cause,
      message:
        "Sandbox workspace preparation failed: unsafe remote directory symlink. Check the workspace mounts.",
    });
    expect(session.runCommand).toHaveBeenCalledOnce();
    expect(session.uploadDirectory).not.toHaveBeenCalled();
  });
  it("classifies a non-directory skills mount before listing without disclosing its path", async () => {
    const { backend, session } = await createCommandCancellationFixture();
    const cause = Object.assign(new Error("unsafe remote directory component: /private/skills"), {
      code: 1,
    });
    session.runCommand.mockRejectedValueOnce(cause);
    await expect(
      listingScopes().get(backend.runShellCommand)!(() =>
        backend.runRemoteShellScript({ script: "true" }),
      ),
    ).rejects.toMatchObject({
      code: "SANDBOX_WORKSPACE_COMPONENT",
      cause,
      message:
        "Sandbox workspace preparation failed: unsafe remote directory component. Check the skills mount.",
    });
    expect(session.runCommand).toHaveBeenCalledOnce();
    expect(session.uploadDirectory).not.toHaveBeenCalled();
  });
  it("shares a refresh between resolution and enumeration but not concurrent listings", async () => {
    const { backend, session } = await createCommandCancellationFixture();
    const list = () =>
      listingScopes().get(backend.runShellCommand)!(async () => {
        await backend.runRemoteShellScript({ script: "true" });
        await run(backend);
      });
    await Promise.all([list(), list()]);
    expect(session.uploadDirectory).toHaveBeenCalledTimes(2);
    await run(backend);
    expect(session.uploadDirectory).toHaveBeenCalledTimes(3);
  });
  it.each([
    {
      name: "one SSH destination",
      first: { configLabel: "ssh-a" },
      second: { configLabel: "ssh-a" },
      shared: true,
    },
    {
      name: "different SSH targets",
      first: { configLabel: "ssh-a" },
      second: { configLabel: "ssh-b" },
      shared: false,
    },
    {
      name: "different Crabbox leases",
      first: { backendId: "crabbox", runtimeId: "lease-a", configLabel: "provider/class" },
      second: { backendId: "crabbox", runtimeId: "lease-b", configLabel: "provider/class" },
      shared: false,
    },
  ])(
    "queues refreshes only for $name when sharing a remote path",
    async ({ first, second, shared }) => {
      const workspaceDir = tempDirs.make("remote-shell-skills-refresh-");
      const active = await createCommandCancellationFixture(workspaceDir, first);
      const other = await createCommandCancellationFixture(workspaceDir, second);
      const upload = createEnteredGate();
      active.session.uploadDirectory.mockImplementationOnce(upload.wait);
      const activeRun = run(active.backend);
      const runs = [activeRun];
      try {
        await upload.entered;
        runs.push(run(other.backend));
        await setImmediate();
        expect(other.session.runCommand.mock.calls[0]?.[0].remoteCommand).toEqual(
          shared ? undefined : expect.stringContaining("openclaw-sandbox-clear"),
        );
        upload.release();
        await Promise.all(runs);
        expect(other.session.uploadDirectory).toHaveBeenCalledOnce();
      } finally {
        upload.release();
        await Promise.allSettled(runs);
      }
    },
  );

  it("cancels a queued refresh promptly without letting a later writer overtake the upload", async () => {
    const workspaceDir = tempDirs.make("remote-shell-skills-cancel-");
    const active = await createCommandCancellationFixture(workspaceDir);
    const waiting = await createCommandCancellationFixture(workspaceDir);
    const following = await createCommandCancellationFixture(workspaceDir);
    const upload = createEnteredGate();
    active.session.uploadDirectory.mockImplementationOnce(upload.wait);
    waiting.session.runCommand.mockImplementationOnce(async () => {
      await upload.wait();
      return emptyResult();
    });
    const runs: Promise<unknown>[] = [run(active.backend)];
    try {
      await upload.entered;
      const controller = new AbortController();
      const reason = new Error("queued refresh interrupted");
      const cancelled = waiting.backend
        .runShellCommand({ script: "true", signal: controller.signal })
        .catch((error: unknown) => error);
      runs.push(cancelled);
      await setImmediate();
      expect(waiting.createSession).toHaveBeenCalledOnce();
      controller.abort(reason);
      expect(await Promise.race([cancelled, setImmediate("still waiting")])).toMatchObject({
        name: "AbortError",
        cause: reason,
      });
      expect(waiting.session.runCommand).not.toHaveBeenCalled();
      expect(waiting.session.dispose).toHaveBeenCalledOnce();
      const next = run(following.backend);
      runs.push(next);
      await setImmediate();
      expect(following.session.runCommand).not.toHaveBeenCalled();
      upload.release();
      await Promise.all(runs);
      expect(following.session.uploadDirectory).toHaveBeenCalledOnce();
    } finally {
      upload.release();
      await Promise.allSettled(runs);
    }
  });
});

async function createFixture() {
  const root = await fs.realpath(tempDirs.make("remote-shell-bootstrap-"));
  const remoteRoot = path.join(root, "remote");
  const partialDir = path.join(root, "partial");
  await writeFile(path.join(partialDir, "partial.txt"), "incomplete transfer");
  const cfg = sandboxConfig(remoteRoot, "session");
  const createTestBackend = async (
    label: string,
    upload?: (
      params: RemoteShellUploadParams,
      run: (params: RemoteShellUploadParams) => Promise<void>,
    ) => Promise<void>,
  ) => {
    const workspaceDir = path.join(root, label, "workspace");
    const agentWorkspaceDir = path.join(root, label, "agent");
    await writeFile(path.join(workspaceDir, "full.txt"), `${label}-primary`);
    await writeFile(path.join(agentWorkspaceDir, "full.txt"), `${label}-agent`);
    return createBackend(
      workspaceDir,
      async () => {
        const session = sessionFor(workspaceDir);
        return {
          ...session,
          uploadDirectory: (params) =>
            upload
              ? upload(params, (input) => session.uploadDirectory(input))
              : session.uploadDirectory(params),
        };
      },
      { cfg, scopeKey: "shared-scope", agentWorkspaceDir, skillsWorkspaceDir: undefined },
    );
  };
  const protectedDir = path.join(root, "protected");
  const restrictiveDirectories: string[] = [];
  const makeStageReadOnly = async (directory: string) => {
    const child = path.join(directory, "readonly");
    const nested = path.join(child, "nested");
    await writeFile(path.join(nested, "payload"), "readonly payload");
    await writeFile(path.join(protectedDir, "untouched"), "outside stage");
    await fs.chmod(protectedDir, 0o555);
    await fs.symlink(protectedDir, path.join(child, "outside"));
    restrictiveDirectories.push(directory, child, nested);
    for (const dir of [nested, child, directory]) {
      await fs.chmod(dir, 0o400);
    }
  };
  const restorePermissions = async () => {
    for (const directory of [...restrictiveDirectories, protectedDir]) {
      await fs.chmod(directory, 0o700).catch((error: unknown) => {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      });
    }
  };
  const assertProtectedUnchanged = async () => {
    expect((await fs.stat(protectedDir)).mode & 0o777).toBe(0o555);
    await expectText(path.join(protectedDir, "untouched"), "outside stage");
  };
  const pausedBackend = (
    label: string,
    pause: ReturnType<typeof createEnteredGate>,
    readOnly = false,
  ) =>
    createTestBackend(label, async (params, upload) => {
      await upload(params);
      if (path.basename(params.remoteDir) === "agent") {
        if (readOnly) {
          await makeStageReadOnly(params.remoteDir);
        }
        await pause.wait();
      }
    });
  return {
    remoteRoot,
    partialDir,
    createBackend: createTestBackend,
    pausedBackend,
    makeStageReadOnly,
    restorePermissions,
    assertProtectedUnchanged,
  };
}

describe.runIf(process.platform === "linux" || process.platform === "darwin")(
  "remote workspace initialization",
  () => {
    it.each(["workspace", "agent"])(
      "retries incomplete %s uploads without publishing a partial workspace",
      async (interrupted) => {
        const readOnly = interrupted === "agent";
        const fixture = await createFixture();
        let failed = false;
        const backend = await fixture.createBackend("source", async (params, upload) => {
          if (!failed && path.basename(params.remoteDir) === interrupted) {
            failed = true;
            await upload({ ...params, localDir: fixture.partialDir });
            if (readOnly) {
              await fixture.makeStageReadOnly(params.remoteDir);
            }
            throw new Error("interrupted initial upload");
          }
          await upload(params);
        });
        try {
          const root = path.dirname(backend.workdir);
          await expect(run(backend)).rejects.toThrow("interrupted initial upload");
          await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await fs.readdir(fixture.remoteRoot)).toEqual([]);
          if (readOnly) {
            await fixture.assertProtectedUnchanged();
          }
          await run(backend);
          await expectText(path.join(backend.workdir, "full.txt"), "source-primary");
          await expectText(path.join(root, "agent", "full.txt"), "source-agent");
          expect(await fs.readdir(backend.workdir)).toEqual(["full.txt"]);
          expect(await fs.readdir(fixture.remoteRoot)).toEqual([path.basename(root)]);
        } finally {
          await fixture.restorePermissions();
        }
      },
    );

    it.each(["emptied", "edited"])(
      "keeps a concurrently published %s workspace",
      async (winner) => {
        const readOnlyLoser = winner === "edited";
        const fixture = await createFixture();
        const firstGate = createEnteredGate();
        const secondGate = createEnteredGate();
        const first = await fixture.pausedBackend("first", firstGate);
        const second = await fixture.pausedBackend("second", secondGate, readOnlyLoser);
        const one = run(first);
        const two = run(second);
        try {
          await Promise.all([waitForUpload(firstGate, one), waitForUpload(secondGate, two)]);
          firstGate.release();
          await one;
          const runtimeRoot = path.dirname(first.workdir);
          if (winner === "emptied") {
            await fs.rm(first.workdir, { recursive: true });
            await fs.rm(path.join(runtimeRoot, "agent"), { recursive: true });
          } else {
            await fs.writeFile(path.join(first.workdir, "full.txt"), "remote user edit");
          }
          secondGate.release();
          await two;
          if (winner === "emptied") {
            expect(await fs.readdir(runtimeRoot)).toEqual([]);
          } else {
            await expectText(path.join(first.workdir, "full.txt"), "remote user edit");
            await expectText(path.join(runtimeRoot, "agent", "full.txt"), "first-agent");
          }
          if (readOnlyLoser) {
            await fixture.assertProtectedUnchanged();
          }
          expect(await fs.readdir(fixture.remoteRoot)).toEqual([path.basename(runtimeRoot)]);
        } finally {
          firstGate.release();
          secondGate.release();
          await Promise.allSettled([one, two]);
          await fixture.restorePermissions();
        }
      },
    );

    it("validates real workspace and agent directories without creating missing paths", async () => {
      const fixture = await createFixture();
      const backend = await fixture.createBackend("source one");
      await run(backend);
      for (const root of [backend.workdir, path.join(path.dirname(backend.workdir), "agent")]) {
        const workdir = path.join(root, "src");
        await fs.mkdir(workdir);
        await expect(backend.validateWorkdir?.(workdir)).resolves.toBe(await fs.realpath(workdir));
      }
      const missing = path.join(backend.workdir, "missing");
      await expect(backend.validateWorkdir?.(missing)).resolves.toBeNull();
      await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("adopts existing unmarked remote workspaces without reseeding them", async () => {
      const fixture = await createFixture();
      const backend = await fixture.createBackend("source");
      await writeFile(path.join(backend.workdir, "full.txt"), "existing remote edit");
      await run(backend);
      await expectText(path.join(backend.workdir, "full.txt"), "existing remote edit");
      await expect(
        fs.stat(path.join(path.dirname(backend.workdir), "agent")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("creates a private workspace root and repairs writable roots it owns", async () => {
      const fixture = await createFixture();
      const backend = await fixture.createBackend("first");
      await run(backend);
      const runtimeRoot = path.dirname(backend.workdir);
      expect((await fs.stat(fixture.remoteRoot)).mode & 0o777).toBe(0o700);
      await fs.chmod(fixture.remoteRoot, 0o777);
      await fs.chmod(runtimeRoot, 0o775);
      await fs.writeFile(path.join(backend.workdir, "full.txt"), "remote edit");
      await run(await fixture.createBackend("second"));
      expect((await fs.stat(fixture.remoteRoot)).mode & 0o777).toBe(0o755);
      expect((await fs.stat(runtimeRoot)).mode & 0o777).toBe(0o755);
      await expectText(path.join(backend.workdir, "full.txt"), "remote edit");
    });

    it.each(["writable ancestor", "linked runtime"])(
      "refuses a remote workspace with a %s",
      async (unsafe) => {
        const fixture = await createFixture();
        const backend = await fixture.createBackend("source");
        const ancestor = path.dirname(fixture.remoteRoot);
        if (unsafe === "writable ancestor") {
          await fs.chmod(ancestor, 0o777);
        } else {
          const target = path.join(ancestor, "elsewhere");
          await writeFile(path.join(target, "workspace", "full.txt"), "preplanted");
          await fs.mkdir(fixture.remoteRoot);
          await fs.symlink(target, path.dirname(backend.workdir));
        }
        try {
          await expect(run(backend)).rejects.toThrow("unsafe remote sandbox workspace path");
          expect(await fs.readdir(fixture.remoteRoot).catch(() => [])).toHaveLength(
            unsafe === "writable ancestor" ? 0 : 1,
          );
        } finally {
          await fs.chmod(ancestor, 0o700);
        }
      },
    );

    it("checks a concurrent publication winner before adopting it", async () => {
      const fixture = await createFixture();
      const publish = createEnteredGate();
      const backend = await fixture.pausedBackend("source", publish);
      const pending = run(backend);
      try {
        await waitForUpload(publish, pending);
        const runtimeRoot = path.dirname(backend.workdir);
        await writeFile(path.join(backend.workdir, "full.txt"), "concurrent edit");
        await fs.chmod(runtimeRoot, 0o777);
        publish.release();
        await pending;
        expect((await fs.stat(runtimeRoot)).mode & 0o777).toBe(0o755);
        await expectText(path.join(backend.workdir, "full.txt"), "concurrent edit");
        expect(await fs.readdir(fixture.remoteRoot)).toEqual([path.basename(runtimeRoot)]);
      } finally {
        publish.release();
        await pending;
      }
    });
  },
);

const sessionFor = (
  root: string,
  argv = (command: string) => ["/bin/sh", "-c", command],
  env = process.env,
) =>
  createRemoteShellSandboxSession({
    buildCommand: ({ remoteCommand }) => ({ argv: argv(remoteCommand), env, cwd: root }),
  });

async function uploadFixture(prefix: string, payload: string | Buffer) {
  const root = await fs.realpath(tempDirs.make(prefix));
  const localDir = path.join(root, "local");
  const remoteDir = path.join(root, "remote");
  await fs.mkdir(localDir);
  await fs.writeFile(path.join(localDir, "payload"), payload);
  return { root, localDir, remoteDir, remoteRootDir: root };
}

describe.runIf(process.platform !== "win32")("provider-owned remote shell transport", () => {
  it("keeps uploads, private exec staging, execution, and cleanup behind the command owner", async () => {
    const payload = Buffer.from([0, 1, 2, 255]);
    const upload = await uploadFixture("remote-shell-owner-", payload);
    const { root, localDir, remoteDir } = upload;
    const claimFile = path.join(root, "claim");
    const providerFile = path.join(root, "provider.cjs");
    await fs.writeFile(claimFile, "original");
    await fs.writeFile(
      providerFile,
      `
      const fs = require("node:fs");
      const { spawnSync } = require("node:child_process");
      if (fs.readFileSync(${JSON.stringify(claimFile)}, "utf8") !== "original") {
        process.stderr.write("provider owner changed");
        process.exit(42);
      }
      if (process.env.PROVIDER_LOCAL_ONLY !== "synthetic-provider-auth") process.exit(43);
      const child = spawnSync("/bin/sh", ["-c", process.argv[2]], {
        stdio: "inherit", env: { PATH: process.env.PATH },
      });
      process.exit(child.status ?? 1);
    `,
    );
    const session = sessionFor(root, (command) => [process.execPath, providerFile, command], {
      ...process.env,
      PROVIDER_LOCAL_ONLY: "synthetic-provider-auth",
    });
    await session.uploadDirectory(upload);
    expect(await fs.readFile(path.join(remoteDir, "payload"))).toEqual(payload);

    const prepared = await session.prepareExec({
      remoteCommand: 'printf "%s:%s" "$EXEC_PRIVATE" "${PROVIDER_LOCAL_ONLY-unset}"',
      env: { EXEC_PRIVATE: "synthetic-exec-private" },
    });
    try {
      expect(prepared.argv.join(" ")).not.toContain("synthetic-exec-private");
      expect(prepared.cwd).toBe(root);
      await fs.writeFile(claimFile, "transferred");
      const execute = (reject = true) =>
        spawnCommand(prepared.argv, {
          baseEnv: prepared.env,
          cwd: prepared.cwd,
          reject,
        });
      const refused = await execute(false);
      expect(refused).toMatchObject({ exitCode: 42, stdout: "" });
      await fs.writeFile(path.join(localDir, "payload"), "changed after claim transfer");
      await expect(session.uploadDirectory(upload)).rejects.toThrow();
      expect(await fs.readFile(path.join(remoteDir, "payload"))).toEqual(payload);
      await fs.writeFile(claimFile, "original");
      await expect(execute()).resolves.toMatchObject({ stdout: "synthetic-exec-private:unset" });
    } finally {
      await fs.writeFile(claimFile, "original");
      await prepared.cleanup();
      await session.dispose();
    }
  });

  it("drains archive padding after the remote extractor finishes", async () => {
    const upload = await uploadFixture("remote-shell-padding-", "payload");
    const bin = path.join(upload.root, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, "tar"),
      '#!/bin/sh\nPATH="${PATH#*:}" tar "$@" && head -c 1048576 /dev/zero\n',
      { mode: 0o700 },
    );
    const originalPath = process.env.PATH ?? "";
    const session = sessionFor(upload.root, undefined, { ...process.env });
    vi.stubEnv("PATH", [bin, originalPath].join(path.delimiter));
    try {
      await session.uploadDirectory(upload);
      await expectText(path.join(upload.remoteDir, "payload"), "payload");
    } finally {
      vi.unstubAllEnvs();
      await session.dispose();
    }
  });

  it("rejects an upload when the remote shell dies from a signal without a status", async () => {
    const upload = await uploadFixture("remote-shell-signal-", "payload-bytes");
    const session = sessionFor(upload.root, () => [
      "/bin/sh",
      "-c",
      'cat >/dev/null; kill -TERM "$$"',
    ]);
    await expect(session.uploadDirectory(upload)).rejects.toThrow(
      "remote exited from signal SIGTERM",
    );
    await session.dispose();
  });

  it("settles an upload aborted while the remote side is not reading", async () => {
    const upload = await uploadFixture("remote-shell-abort-", Buffer.alloc(1024 * 1024, 0x61));
    const session = sessionFor(upload.root, () => ["/bin/sh", "-c", "exec sleep 30"]);
    const controller = new AbortController();
    const uploaded = session.uploadDirectory({ ...upload, signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    await expect(uploaded).rejects.toThrow();
    await session.dispose();
  }, 5000);
});
