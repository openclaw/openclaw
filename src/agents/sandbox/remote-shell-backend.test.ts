import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { spawnCommand } from "../../process/exec.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { createRemoteShellSandboxBackend } from "./remote-shell-backend.js";
import {
  CLEANUP_REMOTE_WORKSPACE_STAGE,
  PUBLISH_REMOTE_WORKSPACE,
  RECOVER_REMOTE_SKILLS_UPLOAD,
  PUBLISH_REMOTE_SKILLS,
  VERIFY_REMOTE_SKILLS,
} from "./remote-shell-bootstrap-python.js";
import { shellEscape } from "./remote-shell-command.js";
import {
  createRemoteShellSandboxSession,
  type RemoteShellSandboxSession,
} from "./remote-shell-transport.js";
import { describeSkillsWorkspace } from "./remote-skills-manifest.js";
import { admitSandboxSkillRuntime, canRunReleasedSkill } from "./skill-runtime.js";

type RemoteShellUploadParams = Parameters<RemoteShellSandboxSession["uploadDirectory"]>[0];

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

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
  it.each(["acquire", "verify", "upload", "publish"] as const)(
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
      } else if (phase !== "upload") {
        if (phase === "publish") {
          session.runCommand.mockResolvedValueOnce(emptyResult());
        }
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
        const uploads = phase === "acquire" || phase === "verify" ? 0 : 1;
        expect(session.runCommand).toHaveBeenCalledTimes(phase === "acquire" ? 0 : 1 + uploads);
        expect(session.uploadDirectory).toHaveBeenCalledTimes(uploads);
        expect(session.dispose).toHaveBeenCalledOnce();
      } finally {
        work.release();
        disposal.release();
        await result;
      }
    },
  );
});

it.each(["reclaimed", "full"])("ignores %s from unsuccessful skills cleanup", async (output) => {
  const { backend, session } = await createCommandCancellationFixture();
  const error = new Error("upload interrupted");
  session.uploadDirectory.mockRejectedValueOnce(error);
  session.runCommand.mockResolvedValueOnce(emptyResult());
  session.runCommand.mockResolvedValueOnce({
    ...emptyResult(),
    code: 1,
    stdout: Buffer.from(output),
  });
  await expect(run(backend)).rejects.toBe(error);
  expect(session.uploadDirectory).toHaveBeenCalledOnce();
  await run(backend);
});

it("releases a cancelled skills refresh when remote cleanup stalls", async () => {
  const { backend, session } = await createCommandCancellationFixture();
  const upload = createEnteredGate();
  const cleanup = createEnteredGate();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const controller = new AbortController();
  const until = async (gate: typeof upload, signal?: AbortSignal) => {
    signal?.addEventListener("abort", () => gate.release(), { once: true });
    await gate.wait();
    signal?.throwIfAborted();
  };
  session.uploadDirectory.mockImplementationOnce(({ signal }) => until(upload, signal));
  session.runCommand.mockResolvedValueOnce(emptyResult());
  session.runCommand.mockImplementationOnce(async ({ signal }) => {
    await until(cleanup, signal);
    return emptyResult();
  });
  const cancelled = backend
    .runShellCommand({ script: "true", signal: controller.signal })
    .catch((error: unknown) => error);
  try {
    await upload.entered;
    controller.abort(new Error("interrupt deadline"));
    await cleanup.entered;
    deadline.abort();
    expect(await cancelled).toMatchObject({ message: "interrupt deadline" });
    await run(backend);
  } finally {
    upload.release();
    cleanup.release();
    timeout.mockRestore();
    await cancelled;
  }
});

type CancellationFixture = Awaited<ReturnType<typeof createCommandCancellationFixture>>;
const publishedBeforeUpload = (first: CancellationFixture, second: CancellationFixture) =>
  first.session.runCommand.mock.invocationCallOrder[1]! <
  second.session.uploadDirectory.mock.invocationCallOrder[0]!;

describe("remote skills refresh", () => {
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
        const otherRun = run(other.backend);
        runs.push(otherRun);
        if (!shared) {
          await otherRun;
        }
        upload.release();
        await Promise.all(runs);
        expect(other.session.uploadDirectory).toHaveBeenCalledOnce();
        expect(publishedBeforeUpload(active, other)).toBe(shared);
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
      expect(publishedBeforeUpload(active, following)).toBe(true);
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
    it.each(["cancel", "lost acknowledgement", "collision"] as const)(
      "settles an interrupted bootstrap mkdir without touching another stage (%s)",
      async (mode) => {
        const root = await fs.realpath(tempDirs.make("remote-create-"));
        const workspace = path.join(root, "source");
        const remote = path.join(root, "remote");
        await writeFile(path.join(workspace, "seed"), "seeded");
        const session = sessionFor(root);
        const upload = vi.spyOn(session, "uploadDirectory");
        const dispose = vi.spyOn(session, "dispose");
        const command = session.runCommand.bind(session);
        const controller = new AbortController();
        const interrupted = new Error(mode);
        let staged = "";
        const backend = await createBackend(workspace, async () => session, {
          cfg: sandboxConfig(remote),
          skillsWorkspaceDir: undefined,
        });
        session.runCommand = async (input) => {
          if (staged || !input.remoteCommand.includes("openclaw-sandbox-stage")) {
            return command(input);
          }
          const suffix = /\.bootstrap-[a-f0-9-]+/u.exec(input.remoteCommand)?.[0];
          expect(suffix).toBeDefined();
          staged = path.dirname(backend.workdir) + suffix;
          if (mode === "collision") {
            await fs.mkdir(staged);
          }
          const result = await command(input);
          if (mode === "lost acknowledgement") {
            throw interrupted;
          }
          controller.abort(interrupted);
          expect(input.signal).toBeInstanceOf(AbortSignal);
          expect(input.signal?.aborted).toBe(false);
          return result;
        };
        const operation = backend.runShellCommand({ script: "true", signal: controller.signal });
        if (mode === "collision") {
          await expect(operation).rejects.toThrow("File exists");
          expect(await fs.readdir(staged)).toEqual([]);
        } else {
          await expect(operation).rejects.toBe(interrupted);
          expect(await fs.readdir(remote)).toEqual([]);
        }
        expect(upload).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
        await run(backend);
        await expectText(path.join(backend.workdir, "seed"), "seeded");
        expect(await fs.readdir(path.dirname(backend.workdir))).toEqual(["workspace"]);
      },
    );

    it.each([
      ["No space left on device", "No space left on device", false],
      ["Disk quota exceeded", "Disk quota exceeded", true],
      ["Permission denied", "Permission denied", false],
      ["unrecognized diagnostic", "Check the sandbox host", false],
    ] as const)(
      "reports a refused workspace mkdir without replay or private stderr (%s)",
      async (reason, expected, failClaim) => {
        const root = await fs.realpath(tempDirs.make("remote-refusal-"));
        const bin = path.join(root, "bin");
        const mkdir = path.join(bin, "mkdir");
        await writeFile(
          mkdir,
          `#!/bin/sh
${failClaim ? 'case "$2" in */.claim-*) ;; *) exec /bin/mkdir "$@" ;; esac' : ""}
echo "private detail: ${reason}" >&2
exit 1
`,
        );
        await fs.chmod(mkdir, 0o700);
        const session = sessionFor(root, undefined, {
          ...process.env,
          PATH: bin + ":" + process.env.PATH,
        });
        const command = vi.spyOn(session, "runCommand");
        const upload = vi.spyOn(session, "uploadDirectory");
        const dispose = vi.spyOn(session, "dispose");
        const backend = await createBackend(path.join(root, "source"), async () => session, {
          cfg: sandboxConfig(path.join(root, "remote")),
          skillsWorkspaceDir: undefined,
        });
        await writeFile(path.join(root, "source", "seed"), "seeded");
        const operation = run(backend);
        await expect(operation).rejects.toThrow(expected);
        await expect(operation).rejects.not.toThrow(/private detail|Inspect .*bootstrap-/u);
        expect(command).toHaveBeenCalledTimes(2);
        expect(upload).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledOnce();
        expect(await fs.readdir(path.join(root, "remote"))).toEqual([]);
        await fs.unlink(mkdir);
        await run(backend);
        await expectText(path.join(backend.workdir, "seed"), "seeded");
      },
    );

    it.each(["nonzero", "deadline", "rejected"] as const)(
      "reports the unconfirmed path when an interrupted upload cannot be cleaned up (%s)",
      async (failure) => {
        const root = await fs.realpath(tempDirs.make("remote-pending-"));
        const workspace = path.join(root, "source");
        await writeFile(path.join(workspace, "seed"), "seeded");
        const session = sessionFor(root);
        const command = session.runCommand.bind(session);
        const upload = session.uploadDirectory.bind(session);
        const dispose = vi.spyOn(session, "dispose");
        const controller = new AbortController();
        const interrupted = new Error("copy stopped");
        let stage = "";
        session.uploadDirectory = async (input) => {
          await upload(input);
          if (!stage) {
            stage = path.dirname(input.remoteDir);
            controller.abort(interrupted);
          }
        };
        const cleanup = vi.fn();
        session.runCommand = async (input) => {
          if (!input.remoteCommand.includes(shellEscape(CLEANUP_REMOTE_WORKSPACE_STAGE))) {
            return command(input);
          }
          cleanup(input.signal);
          if (failure === "nonzero") {
            return { ...emptyResult(), code: 1 };
          }
          if (failure === "deadline") {
            throw new DOMException("Timed out", "TimeoutError");
          }
          throw new Error("lost connection");
        };
        const backend = await createBackend(workspace, async () => session, {
          cfg: sandboxConfig(path.join(root, "remote")),
          skillsWorkspaceDir: undefined,
        });
        const result = backend.runShellCommand({ script: "true", signal: controller.signal });
        await expect(result).rejects.toMatchObject({
          cause: interrupted,
          message: expect.stringContaining("Inspect "),
        });
        expect(stage).toContain(".bootstrap-");
        await expect(result).rejects.toThrow(stage);
        expect(cleanup).toHaveBeenCalledOnce();
        expect(cleanup.mock.calls[0]?.[0]).toMatchObject({ aborted: false });
        expect(dispose).toHaveBeenCalledOnce();
        await expect(fs.stat(backend.workdir)).rejects.toMatchObject({ code: "ENOENT" });
        await run(backend);
        await expectText(path.join(backend.workdir, "seed"), "seeded");
        await expectText(path.join(stage, "workspace", "seed"), "seeded");
      },
    );

    it("adopts the published workspace when the publication reply is lost", async () => {
      const root = await fs.realpath(tempDirs.make("remote-published-"));
      const workspace = path.join(root, "source");
      await writeFile(path.join(workspace, "seed"), "initial");
      const session = sessionFor(root);
      const command = session.runCommand.bind(session);
      const upload = vi.spyOn(session, "uploadDirectory");
      const lost = new Error("lost publication reply");
      session.runCommand = async (input) => {
        const result = await command(input);
        if (input.remoteCommand.includes(shellEscape(PUBLISH_REMOTE_WORKSPACE))) {
          throw lost;
        }
        return result;
      };
      const backend = await createBackend(workspace, async () => session, {
        cfg: sandboxConfig(path.join(root, "remote")),
        skillsWorkspaceDir: undefined,
      });
      await expect(run(backend)).rejects.toBe(lost);
      await writeFile(path.join(workspace, "seed"), "changed");
      await run(backend);
      expect(upload).toHaveBeenCalledOnce();
      await expectText(path.join(backend.workdir, "seed"), "initial");
    });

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

    it("requires a known shared SSH source before adopting remote edits", async () => {
      const root = await fs.realpath(tempDirs.make("remote-shared-"));
      const local = path.join(root, "sandboxes", "shared");
      await writeFile(path.join(local, "seed.txt"), "seed");
      const create = (registeredRuntimeIds?: string[]) =>
        createBackend(local, async () => sessionFor(root), {
          scopeKey: "shared",
          registeredRuntimeIds,
          skillsWorkspaceDir: undefined,
          cfg: { ...sandboxConfig(path.join(root, "remote")), workspaceAccess: "none" },
        });
      const first = await create();
      await run(first);
      const file = path.join(first.workdir, "remote-only.txt");
      await writeFile(file, "edited");
      await expect(create()).rejects.toThrow(/shared.*backup|shared.*save/i);
      await run(await create([first.runtimeId]));
      await expectText(file, "edited");
    });

    it("provisions shared SSH only after the missing workspace registration is released", async () => {
      const root = await fs.realpath(tempDirs.make("remote-new-"));
      const local = path.join(root, "local");
      await writeFile(path.join(local, "seed.txt"), "seed");
      const provisioned = vi.fn();
      let workspaceClaim: string | undefined;
      const cfg = { ...sandboxConfig(path.join(root, "remote")), workspaceAccess: "none" as const };
      const create = (registeredRuntimeIds?: string[]) =>
        createBackend(
          local,
          async () => sessionFor(root),
          {
            scopeKey: "shared",
            registeredRuntimeIds,
            cfg,
            skillsWorkspaceDir: undefined,
            sharedWorkspaceV1: {
              bind: () => ({ registered: true }),
              provision: async (publish) => {
                workspaceClaim = await publish();
                provisioned();
              },
            },
          },
          { workspaceClaim },
        );
      const first = await create();
      const restart = () => create([first.runtimeId]);
      expect(provisioned).toHaveBeenCalledTimes(1);
      await fs.rename(path.dirname(first.workdir), path.join(root, "previous"));
      await expect(restart()).rejects.toThrow(/shared SSH workspace/);
      expect(provisioned).toHaveBeenCalledTimes(1);
      const previous = workspaceClaim;
      workspaceClaim = undefined;
      const fresh = await create();
      expect(workspaceClaim).not.toBe(previous);
      await run(fresh);
      expect(provisioned).toHaveBeenCalledTimes(2);
      const edit = path.join(fresh.workdir, "remote.txt");
      await writeFile(edit, "recent");
      await run(await restart());
      await expectText(edit, "recent");
      expect(provisioned).toHaveBeenCalledTimes(2);
    });

    it("preserves an unverified concurrent shared SSH publication on retry", async () => {
      const root = await fs.realpath(tempDirs.make("remote-shared-race-"));
      const local = path.join(root, "sandboxes", "shared");
      const remote = path.join(root, "remote");
      await writeFile(path.join(local, "seed.txt"), "seed");
      const create = () =>
        createBackend(
          local,
          async () => {
            const session = sessionFor(root);
            return {
              ...session,
              uploadDirectory: async (params) => {
                await session.uploadDirectory(params);
                const runtime = path.dirname(params.remoteDir).split(".bootstrap-")[0]!;
                await writeFile(path.join(runtime, "workspace", "winner.txt"), "remote edit");
              },
            };
          },
          { scopeKey: "shared", cfg: { ...sandboxConfig(remote), workspaceAccess: "none" } },
        );
      await expect(create()).rejects.toThrow(/shared SSH workspace appeared/i);
      await expect(create()).rejects.toThrow(/verify the shared SSH/i);
      const entries = await fs.readdir(remote);
      expect(entries).toHaveLength(1);
      await expectText(path.join(remote, entries[0]!, "workspace", "winner.txt"), "remote edit");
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

it.runIf(process.platform === "linux" || process.platform === "darwin").each([false, true])(
  "checks SSH helpers in the seeded workspace without uploading skills (exec prefix=%s)",
  async (configured) => {
    const root = await fs.realpath(tempDirs.make("remote-skill-probe-"));
    const workspace = path.join(root, "source");
    const skillsWorkspaceDir = path.join(root, "materialized");
    await writeFile(path.join(workspace, "seed.txt"), "seeded");
    await writeFile(path.join(skillsWorkspaceDir, "skills", "demo", "SKILL.md"), "later");
    const bootstrap = sessionFor(root);
    const seed = vi.spyOn(bootstrap, "uploadDirectory");
    const bin = configured ? path.join(root, "bin") : root;
    await fs.mkdir(bin, { recursive: true });
    const node = path.join(bin, "node");
    const session = sessionFor(root, undefined, {
      PATH: root,
      NODE_OPTIONS: "--require=/missing-probe-module.cjs",
    });
    const dispose = vi.spyOn(session, "dispose");
    const upload = vi.spyOn(session, "uploadDirectory");
    const runCommand = vi.spyOn(session, "runCommand");
    const cfg = sandboxConfig(path.join(root, "remote"));
    cfg.docker.env = { PATH: root, CHECK_ENV: "ssh-exec" };
    const createSession = vi
      .fn<() => Promise<RemoteShellSandboxSession>>()
      .mockResolvedValueOnce(bootstrap)
      .mockResolvedValue(session);
    const backend = await createBackend(workspace, createSession, { cfg, skillsWorkspaceDir });
    const stage = vi.fn();
    const params = {
      backend,
      rootIdentity: root,
      signal: new AbortController().signal,
      guestSkillsDir: "/workspace/skills",
      stage,
      pathPrepend: configured ? [bin] : undefined,
    };
    const runtime = path.join(bin, "actual-node");
    await fs.symlink(resolveTestNodeExecPath(), runtime);
    await fs.writeFile(
      node,
      [
        "#!/bin/sh",
        '[ "$CHECK_ENV" = ssh-exec ] && [ -n "$HOME" ] || exit 9',
        '[ "$PWD" = "$HOME" ] && [ -f seed.txt ] || exit 8',
        'exec "${0%/*}/actual-node" "$@"',
      ].join("\n"),
      { mode: 0o755 },
    );
    const requiredRuntime = { kind: "installed", family: "node", executable: node } as const;
    expect(await admitSandboxSkillRuntime(params)).toMatchObject(requiredRuntime);
    expect(seed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ localDir: workspace, signal: params.signal }),
    );
    await expectText(path.join(backend.workdir, "seed.txt"), "seeded");
    if (configured) {
      await fs.writeFile(
        path.join(bin, "python3"),
        '#!/bin/sh\n[ "$1 $2 $3" = "-I -B -c" ] && printf 1\n',
        { mode: 0o755 },
      );
      expect(await canRunReleasedSkill(backend, undefined, params.pathPrepend)).toBe(true);
      expect(await canRunReleasedSkill(backend)).toBe(false);
    }
    expect(await admitSandboxSkillRuntime({ ...params, requiredRuntime })).toMatchObject(
      requiredRuntime,
    );
    await fs.unlink(node);
    await fs.unlink(runtime);
    expect(await admitSandboxSkillRuntime(params)).toMatchObject({
      kind: "pending",
      reason: expect.stringContaining("non-interactive SSH"),
    });
    expect(await admitSandboxSkillRuntime({ ...params, requiredRuntime })).toMatchObject({
      kind: "pending",
    });
    expect(
      await admitSandboxSkillRuntime({
        ...params,
        requiredRuntime: { ...requiredRuntime, kind: "bundled" },
      }),
    ).toMatchObject({ kind: "pending" });
    expect(runCommand).toHaveBeenCalledTimes(configured ? 6 : 4);
    expect(dispose).toHaveBeenCalledTimes(configured ? 6 : 4);
    expect(upload).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(seed).toHaveBeenCalledOnce();
    expect(await fs.readdir(backend.workdir)).toEqual(["seed.txt"]);
  },
);

it.each([
  [undefined, 5_000],
  [0, 5_000],
  [900, 900],
  [45_000, 45_000],
] as const)(
  "bounds stalled bootstrap and recovery separately with %s ms",
  async (configured, expected) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "sandbox.remote-stage-control": configured }));
    const caller = new AbortController();
    const create = new AbortController();
    const cleanup = new AbortController();
    using timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(create.signal)
      .mockReturnValueOnce(cleanup.signal);
    const session = {
      runCommand: vi.fn<RemoteShellSandboxSession["runCommand"]>(async () => emptyResult()),
      uploadDirectory: vi.fn(),
      prepareExec: vi.fn(),
      dispose: vi.fn(async () => {}),
    };
    session.runCommand.mockResolvedValueOnce(emptyResult());
    for (const phase of [create, cleanup]) {
      session.runCommand.mockImplementationOnce(async ({ signal }) => {
        caller.abort();
        phase.abort();
        signal?.throwIfAborted();
        return emptyResult();
      });
    }
    const backend = await createBackend(tempDirs.make("remote-stage-"), async () => session);
    await expect(
      backend.runShellCommand({ script: "true", signal: caller.signal }),
    ).rejects.toThrow("Could not confirm remote workspace creation");
    expect(timeout.mock.calls).toEqual([[expected], [expected]]);
    expect(session.runCommand.mock.calls[1]?.[0].signal).toBe(create.signal);
    expect(session.runCommand.mock.calls[2]?.[0].signal).toBe(cleanup.signal);
    expect(create.signal.aborted).toBe(true);
    expect(cleanup.signal.aborted).toBe(true);
    expect(session.uploadDirectory).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  },
);

it.each(["installed", "released", "cancelled", "timed out"] as const)(
  "starts the SSH interpreter deadline only after the cold upload (%s)",
  async (mode) => {
    const controller = new AbortController();
    const deadline = new AbortController();
    const upload = createEnteredGate();
    const stop = new Error(mode);
    const bootstrap = {
      runCommand: vi.fn<RemoteShellSandboxSession["runCommand"]>(async () => emptyResult()),
      uploadDirectory: vi.fn<RemoteShellSandboxSession["uploadDirectory"]>(upload.wait),
      prepareExec: vi.fn(),
      dispose: vi.fn(async () => {}),
    };
    const probe = {
      ...bootstrap,
      runCommand: vi.fn<RemoteShellSandboxSession["runCommand"]>(async ({ signal }) => {
        expect(signal).not.toBe(controller.signal);
        if (mode === "timed out") {
          deadline.abort(stop);
          signal?.throwIfAborted();
        }
        const installed = {
          platform: "linux",
          supported: true,
          family: "node",
          executable: "/bin/node",
        };
        return {
          ...emptyResult(),
          stdout: Buffer.from(mode === "released" ? "ready" : JSON.stringify(installed)),
        };
      }),
      dispose: vi.fn(async () => {}),
    };
    const create = vi
      .fn<() => Promise<RemoteShellSandboxSession>>()
      .mockResolvedValueOnce(bootstrap)
      .mockResolvedValue(probe);
    const backend = await createBackend(tempDirs.make("remote-skill-seed-"), create, {
      skillsWorkspaceDir: undefined,
    });
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValue(deadline.signal);
    const operation = (
      mode === "released"
        ? canRunReleasedSkill(backend, controller.signal)
        : admitSandboxSkillRuntime({
            backend,
            signal: controller.signal,
            rootIdentity: "fixture",
            guestSkillsDir: "/workspace/skills",
          })
    ).catch((error: unknown) => error);
    try {
      await upload.waitForEntry(operation, "SSH probe skipped bootstrap");
      expect(timeout.mock.calls).toEqual([[5_000]]);
      expect(bootstrap.uploadDirectory.mock.calls[0]?.[0].signal).toBe(controller.signal);
      if (mode === "installed") {
        const joining = new AbortController();
        const interrupted = new Error("cancelled waiting for the first upload");
        const other = canRunReleasedSkill(backend, joining.signal).catch((error: unknown) => error);
        joining.abort(interrupted);
        expect(await Promise.race([other, setImmediate("still waiting")])).toBe(interrupted);
        expect(controller.signal.aborted).toBe(false);
        expect(bootstrap.dispose).not.toHaveBeenCalled();
        expect(timeout.mock.calls).toEqual([[5_000]]);
      }
      if (mode === "cancelled") {
        controller.abort(stop);
      }
      upload.release();
      const result = await operation;
      expect(bootstrap.dispose).toHaveBeenCalledOnce();
      if (mode === "cancelled") {
        expect(result).toBe(stop);
        expect(timeout.mock.calls).toEqual([[5_000], [5_000]]);
        expect(probe.runCommand).not.toHaveBeenCalled();
        expect(
          bootstrap.runCommand.mock.calls.some(([input]) =>
            input.remoteCommand.includes(shellEscape(PUBLISH_REMOTE_WORKSPACE)),
          ),
        ).toBe(false);
        expect(bootstrap.runCommand.mock.calls.at(-1)?.[0].remoteCommand).toContain(
          shellEscape(CLEANUP_REMOTE_WORKSPACE_STAGE),
        );
        return;
      }
      expect(timeout.mock.calls).toEqual([[5_000], [30_000]]);
      expect(probe.runCommand).toHaveBeenCalledOnce();
      expect(probe.dispose).toHaveBeenCalledOnce();
      if (mode === "timed out") {
        expect(result).toBe(stop);
      } else if (mode === "released") {
        expect(result).toBe(true);
      } else {
        expect(result).toMatchObject({ kind: "installed", executable: "/bin/node" });
      }
      await run(backend);
      expect(bootstrap.uploadDirectory).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledTimes(3);
    } finally {
      upload.release();
      timeout.mockRestore();
      await operation;
    }
  },
);

it("disposes the SSH probe session on cancellation before the command starts", async () => {
  const controller = new AbortController();
  const stop = new Error("cancelled probe");
  const session = {
    runCommand: vi.fn(),
    uploadDirectory: vi.fn(),
    prepareExec: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const backend = await createBackend(tempDirs.make("remote-skill-cancel-"), async () => {
    controller.abort(stop);
    return session;
  });
  await expect(
    admitSandboxSkillRuntime({
      backend,
      rootIdentity: "fixture",
      guestSkillsDir: "/workspace/skills",
      signal: controller.signal,
    }),
  ).rejects.toBe(stop);
  expect(session.runCommand).not.toHaveBeenCalled();
  expect(session.uploadDirectory).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledOnce();
});

async function createSkillsFixture() {
  const root = await fs.realpath(tempDirs.make("remote-shell-skills-"));
  const workspaceDir = path.join(root, "workspace");
  const skillsWorkspaceDir = path.join(root, "materialized");
  const skillFile = path.join(skillsWorkspaceDir, "skills", "demo", "SKILL.md");
  await fs.mkdir(workspaceDir);
  await writeFile(skillFile, "first version");
  const cfg = sandboxConfig(path.join(root, "remote"));
  const createTestBackend = (overrides: Partial<RemoteShellSandboxSession> = {}) =>
    createBackend(workspaceDir, async () => ({ ...sessionFor(root), ...overrides }), {
      cfg,
      skillsWorkspaceDir,
    });
  const backend = await createTestBackend();
  await run(backend);
  const live = path.join(backend.workdir, ".openclaw", "sandbox-skills");
  return {
    backend,
    createBackend: createTestBackend,
    live,
    liveSkillFile: path.join(live, "skills", "demo", "SKILL.md"),
    localSession: sessionFor(root),
    root,
    skillFile,
    skillsWorkspaceDir,
    staging: path.join(live, ".staging"),
    scriptArgs: (stageName: string) => [path.dirname(backend.workdir), live, stageName],
    readSkill: (reader: typeof backend) =>
      reader.createFsBridge!({
        sandbox: {
          workspaceDir,
          agentWorkspaceDir: workspaceDir,
          skillsWorkspaceDir,
          workspaceAccess: "rw",
          containerWorkdir: backend.workdir,
          containerName: "test",
          docker: cfg.docker,
        } as Parameters<NonNullable<typeof backend.createFsBridge>>[0]["sandbox"],
      }).readFile({ filePath: path.join(live, "skills", "demo", "SKILL.md") }),
  };
}

const runPython = async (script: string, ...args: string[]) =>
  await spawnCommand(["python3", "-c", script, ...args], { timeout: 10_000, reject: false });
const verifyLater = async (seconds: number, args: string[]) => {
  const clock = `import time\nstarted = time.time()\ntime.time = lambda: started + ${seconds}`;
  const result = await spawnCommand(
    ["python3", "-c", `${clock}\n${VERIFY_REMOTE_SKILLS}`, ...args],
    { input: "{}", timeout: 10_000 },
  );
  return result.stdout.trim();
};

describe.runIf(process.platform === "linux" || process.platform === "darwin")(
  "remote skills publication",
  () => {
    it("keeps skills readable while another session is still uploading them", async () => {
      const fixture = await createSkillsFixture();
      const upload = createEnteredGate();
      const refresher = await fixture.createBackend({
        uploadDirectory: async (params) => {
          await upload.wait();
          await fixture.localSession.uploadDirectory(params);
        },
      });
      let refreshing: ReturnType<typeof run> | undefined;
      const reader = await fixture.createBackend({
        runCommand: async (params) => {
          if (params.remoteCommand.includes("python_script=")) {
            await fs.writeFile(fixture.skillFile, "second version");
            refreshing = run(refresher);
            await waitForUpload(upload, refreshing);
          }
          return fixture.localSession.runCommand(params);
        },
      });
      try {
        expect((await fixture.readSkill(reader)).toString()).toBe("first version");
      } finally {
        upload.release();
        await refreshing;
      }
    });

    it("leaves unchanged skills in place and repairs modified ones", async () => {
      const fixture = await createSkillsFixture();
      const skills = path.join(fixture.live, "skills");
      await fs.chmod(fixture.skillFile, 0o666);
      await fs.chmod(path.dirname(fixture.skillFile), 0o2755);
      await fs.symlink("SKILL.md", path.join(path.dirname(fixture.skillFile), "alias.md"));
      await fs.link(fixture.skillFile, path.join(path.dirname(fixture.skillFile), "linked.md"));
      await run(fixture.backend);
      const before = await fs.stat(skills);
      const uploadDirectory = vi.fn(async () => {});
      const repeated = await fixture.createBackend({ uploadDirectory });
      await run(repeated);
      expect(uploadDirectory).not.toHaveBeenCalled();
      expect((await fs.stat(skills)).ino).toBe(before.ino);

      await fs.writeFile(fixture.liveSkillFile, "FIRST VERSION");
      await run(fixture.backend);
      await expectText(fixture.liveSkillFile, "first version");

      const { mode } = await fs.stat(fixture.liveSkillFile);
      for (const drifted of [0o666, 0o600]) {
        await fs.chmod(fixture.liveSkillFile, drifted);
        await run(fixture.backend);
        expect((await fs.stat(fixture.liveSkillFile)).mode).toBe(mode);
      }
    });

    it("retires the previous skills when they are edited and removed", async () => {
      const fixture = await createSkillsFixture();
      const removed = path.join(fixture.skillsWorkspaceDir, "skills", "old", "SKILL.md");
      await writeFile(removed, "removed later");
      await run(fixture.backend);
      const [root, reader] = await Promise.all([
        fs.stat(fixture.live),
        fs.stat(path.join(fixture.live, "skills")),
      ]);
      await fs.rm(path.dirname(removed), { recursive: true });
      await fs.writeFile(fixture.skillFile, "second version");
      await run(fixture.backend);

      await expectText(fixture.liveSkillFile, "second version");
      expect((await fs.stat(fixture.live)).ino).toBe(root.ino);
      expect(await fs.readdir(path.join(fixture.live, "skills"))).toEqual(["demo"]);
      const retired = (await fs.readdir(fixture.staging)).map((name) =>
        path.join(fixture.staging, name, "skills"),
      );
      const inodes = await Promise.all(retired.map(async (dir) => (await fs.stat(dir)).ino));
      const held = retired[inodes.indexOf(reader.ino)]!;
      await expectText(path.join(held, "demo", "SKILL.md"), "first version");
      await expectText(path.join(held, "old", "SKILL.md"), "removed later");
      const uploadDirectory = vi.fn(async () => {});
      await run(await fixture.createBackend({ uploadDirectory }));
      expect(uploadDirectory).not.toHaveBeenCalled();
      expect(await fs.readdir(path.join(fixture.live, "skills"))).toEqual(["demo"]);
    });

    it("removes remote skills when the local copy is gone", async () => {
      const fixture = await createSkillsFixture();
      await fs.rm(fixture.skillsWorkspaceDir, { recursive: true });
      await run(fixture.backend);
      expect(await fs.readdir(fixture.live)).toEqual([".staging"]);
    });

    it.each([true, false])(
      "never removes live skills on a full disk (replaced copy to free: %s)",
      async (replaced) => {
        const fixture = await createSkillsFixture();
        await fs.writeFile(fixture.skillFile, "second version");
        if (replaced) {
          await fs.mkdir(path.join(fixture.staging, "retired-recent"));
        }
        const fullDisk = path.join(fixture.root, "full-disk");
        await writeFile(
          path.join(fullDisk, "sitecustomize.py"),
          [
            "import errno, os",
            "def write(*args):",
            "    raise OSError(errno.ENOSPC, 'full')",
            "os.write = write",
          ].join("\n"),
        );
        const env = { ...process.env, PYTHONPATH: fullDisk };
        const fullSession = sessionFor(fixture.root, undefined, env);
        const live: string[] = [];
        const full = await fixture.createBackend({
          runCommand: (params) => fullSession.runCommand(params),
          uploadDirectory: async (params) => {
            live.push(await fs.readFile(fixture.liveSkillFile, "utf8"));
            if (live.length === 1) {
              await fs.mkdir(params.remoteDir);
              throw new Error("upload failed");
            }
            await fixture.localSession.uploadDirectory(params);
          },
        });
        if (replaced) {
          await run(full);
          expect(live).toEqual(["first version", "first version"]);
          await expectText(fixture.liveSkillFile, "second version");
          expect(await fs.readdir(fixture.staging)).not.toContain("retired-recent");
        } else {
          await expect(run(full)).rejects.toThrow("no disk space to update changed skills");
          await expectText(fixture.liveSkillFile, "first version");
          expect(await fs.readdir(fixture.staging)).toEqual([]);
        }
      },
    );

    it.runIf(process.platform === "linux")("compares large files in bounded memory", async () => {
      const fixture = await createSkillsFixture();
      await fs.truncate(fixture.skillFile, 300_000_000);
      await run(fixture.backend);
      const limited = [
        "import resource",
        "resource.setrlimit(resource.RLIMIT_AS, (200_000_000, 200_000_000))",
      ].join("\n");
      const args = fixture.scriptArgs("upload-current");
      const expected = JSON.stringify(await describeSkillsWorkspace(fixture.skillsWorkspaceDir));
      const verified = await spawnCommand(
        ["python3", "-c", `${limited}\n${VERIFY_REMOTE_SKILLS}`, ...args],
        { input: expected, timeout: 30_000 },
      );
      expect(verified.stdout.trim()).toBe("unchanged");
      await fs.cp(
        path.join(fixture.live, "skills"),
        path.join(fixture.staging, args[2]!, "skills"),
        {
          recursive: true,
        },
      );
      const before = await fs.stat(path.join(fixture.live, "skills"));
      const published = await runPython(`${limited}\n${PUBLISH_REMOTE_SKILLS}`, ...args);
      expect(published.exitCode).toBe(0);
      expect((await fs.stat(path.join(fixture.live, "skills"))).ino).toBe(before.ino);
    });

    it("stops hashing a large skill file when cancelled", async () => {
      const fixture = await createSkillsFixture();
      await fs.truncate(fixture.skillFile, 2 ** 40);
      const controller = new AbortController();
      const described = describeSkillsWorkspace(fixture.skillsWorkspaceDir, controller.signal);
      setTimeout(() => controller.abort(), 50);
      await expect(described).rejects.toThrow("aborted");
    });

    it("leaves copies behind a replaced runtime root alone", async () => {
      const fixture = await createSkillsFixture();
      const [runtimeRoot] = fixture.scriptArgs("upload-current") as [string, string, string];
      await fs.mkdir(path.join(fixture.staging, "retired-old"));
      await fs.rename(runtimeRoot, `${runtimeRoot}-moved`);
      await fs.symlink(`${runtimeRoot}-moved`, runtimeRoot);
      const args = fixture.scriptArgs("upload-current");
      expect(await verifyLater(1200, args)).toBe("changed");
      const recovered = await runPython(RECOVER_REMOTE_SKILLS_UPLOAD, ...args, "reclaim");
      expect(recovered.exitCode).not.toBe(0);
      expect(await fs.readdir(fixture.staging)).toEqual(["retired-old"]);
    });

    it("refuses a symlinked staging directory without touching its target", async () => {
      const fixture = await createSkillsFixture();
      const outside = path.join(fixture.root, "outside");
      await fs.mkdir(path.join(outside, "retired-old"), { recursive: true });
      await fs.rm(fixture.staging, { recursive: true });
      await fs.symlink(outside, fixture.staging);
      await fs.truncate(fixture.skillFile, 1024 * 1024);
      await expect(run(fixture.backend)).rejects.toThrow("unsafe remote directory symlink");
      await fs.rm(fixture.skillsWorkspaceDir, { recursive: true });
      await expect(run(fixture.backend)).rejects.toThrow("unsafe remote directory symlink");
      const args = fixture.scriptArgs("upload-current");
      expect(await verifyLater(1200, args)).toBe("changed");
      for (const script of [RECOVER_REMOTE_SKILLS_UPLOAD, PUBLISH_REMOTE_SKILLS]) {
        expect((await runPython(script, ...args, "reclaim")).exitCode).not.toBe(0);
      }
      expect(await fs.readdir(outside)).toEqual(["retired-old"]);
      await expectText(fixture.liveSkillFile, "first version");
    });

    it("keeps the live skills and drops the stage when an upload fails halfway", async () => {
      const fixture = await createSkillsFixture();
      await fs.writeFile(fixture.skillFile, "second version");
      const interrupted = await fixture.createBackend({
        uploadDirectory: async (params) => {
          await fixture.localSession.uploadDirectory(params);
          await fs.rm(path.join(params.remoteDir, "skills", "demo"), { recursive: true });
          throw new Error("connection lost");
        },
      });
      await expect(run(interrupted)).rejects.toThrow("connection lost");
      await expectText(fixture.liveSkillFile, "first version");
      expect(await fs.readdir(fixture.staging)).toEqual([]);
    });

    it.each(process.platform === "linux" ? [0o555, 0o111] : [0o555])(
      "refreshes when the directories above the skills have mode %o",
      async (mode) => {
        const fixture = await createSkillsFixture();
        await fs.writeFile(fixture.skillFile, "second version");
        const parents = [path.dirname(fixture.live), path.dirname(fixture.backend.workdir)];
        await Promise.all(parents.map((dir) => fs.chmod(dir, mode)));
        try {
          await run(fixture.backend);
          await expectText(fixture.liveSkillFile, "second version");
        } finally {
          await Promise.all(parents.map((dir) => fs.chmod(dir, 0o755)));
        }
      },
    );

    it("replaces skills by rename when the atomic exchange is unavailable", async () => {
      const fixture = await createSkillsFixture();
      await writeFile(
        path.join(fixture.staging, "upload-current", "skills", "demo", "SKILL.md"),
        "second version",
      );
      const script = `import ctypes\nctypes.CDLL = lambda *args, **kwargs: object()\n${PUBLISH_REMOTE_SKILLS}`;
      const result = await runPython(script, ...fixture.scriptArgs("upload-current"));
      expect(result.exitCode).toBe(0);
      await expectText(fixture.liveSkillFile, "second version");
      const retired = path.join(fixture.staging, "retired-upload-current", ".replaced-skills");
      await expectText(path.join(retired, "demo", "SKILL.md"), "first version");
    });

    it.each(["", ".staging"])("stays inside the opened skills/%s when replaced", async (part) => {
      const fixture = await createSkillsFixture();
      const outside = path.join(fixture.root, "outside");
      const replaced = path.join(fixture.live, part);
      await writeFile(path.join(outside, "skills", "keep.txt"), "keep");
      await fs.mkdir(path.join(outside, "upload-current"));
      const stage = path.join(fixture.staging, "upload-current");
      await writeFile(path.join(stage, "skills", "demo", "SKILL.md"), "second version");
      const script = [
        "import ctypes, os",
        "load = ctypes.CDLL",
        "def replace_live(*args, **kwargs):",
        `    os.rename(${JSON.stringify(replaced)}, ${JSON.stringify(`${fixture.live}-moved`)})`,
        `    os.symlink(${JSON.stringify(outside)}, ${JSON.stringify(replaced)})`,
        "    return load(*args, **kwargs)",
        "ctypes.CDLL = replace_live",
        PUBLISH_REMOTE_SKILLS,
      ].join("\n");
      const result = await runPython(script, ...fixture.scriptArgs("upload-current"));
      expect(result.exitCode).toBe(0);
      expect((await fs.readdir(outside)).toSorted()).toEqual(["skills", "upload-current"]);
      await expectText(path.join(outside, "skills", "keep.txt"), "keep");
      const live = part ? fixture.live : `${fixture.live}-moved`;
      await expectText(path.join(live, "skills", "demo", "SKILL.md"), "second version");
    });

    it("restores the previous skills when the fallback rename fails", async () => {
      const fixture = await createSkillsFixture();
      await writeFile(
        path.join(fixture.staging, "upload-current", "skills", "demo", "SKILL.md"),
        "second version",
      );
      const script = [
        "import ctypes, os",
        "ctypes.CDLL = lambda *args, **kwargs: object()",
        "rename = os.rename",
        "def fail_install(source, target, **kwargs):",
        "    if source == target:",
        "        raise OSError(5, 'install failed')",
        "    rename(source, target, **kwargs)",
        "os.rename = fail_install",
        PUBLISH_REMOTE_SKILLS,
      ].join("\n");
      const result = await runPython(script, ...fixture.scriptArgs("upload-current"));
      expect(result.exitCode).not.toBe(0);
      await expectText(fixture.liveSkillFile, "first version");
    });

    it("collects expired copies without touching recent uploads", async () => {
      const fixture = await createSkillsFixture();
      const args = fixture.scriptArgs("upload-current");
      const presentAfter = async (seconds: number) => {
        await verifyLater(seconds, args);
        return (await fs.readdir(fixture.staging)).toSorted();
      };
      for (const name of ["retired-old", "upload-slow", "unrelated"]) {
        await fs.mkdir(path.join(fixture.staging, name));
      }
      expect(await presentAfter(300)).toEqual(["retired-old", "unrelated", "upload-slow"]);
      expect(await presentAfter(1200)).toEqual(["unrelated", "upload-slow"]);
      expect(await presentAfter(172_800)).toEqual(["unrelated"]);
    });
  },
);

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
