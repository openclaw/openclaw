import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  cliMocks,
  createOpenShellBackendFixture,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  sandboxMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import {
  createOpenShellTestWorkspace,
  expectFiles,
  expectPathMissing,
  writeFiles,
} from "./openshell-fs.test-support.js";
import { trustedOpenShellRuntimeOutput } from "./openshell.test-support.js";

beforeAll(installOpenShellBackendMocks);
afterAll(uninstallOpenShellBackendMocks);
beforeEach(resetOpenShellBackendMocks);

it.runIf(process.platform !== "win32").each([".openclaw/sandbox-skills", "nested/agent"])(
  "keeps a host write to %s during mirror publication",
  async (shadow) => {
    await using host = await createOpenShellTestWorkspace("host");
    await using agent = await createOpenShellTestWorkspace("agent");
    await using remote = await createOpenShellTestWorkspace("remote");
    sandboxMocks.remoteRoot = remote.dir;
    await writeFiles(host.dir, { [shadow + "/existing"]: "host" });
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[1] === "download") {
        await writeFiles(expectDefined(args[4], "OpenShell download destination"), {
          changed: "sandbox",
          [shadow + "/existing"]: "sandbox shadow",
        });
      }
      return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: host.dir,
      agentWorkspaceDir: agent.dir,
      remoteAgentWorkspaceDir: "/sandbox/nested/agent",
      mode: "mirror",
    });
    const spec = await backend.buildExecSpec({ command: "true", env: {}, usePty: false });
    const copy = fs.copyFile;
    using saveDuringCopy = vi.spyOn(fs, "copyFile");
    saveDuringCopy.mockImplementation(async (...args) => {
      if (path.basename(String(args[0])) === "changed") {
        await writeFiles(host.dir, { [shadow + "/user-note"]: "host save" });
      }
      return copy(...args);
    });
    await backend.finalizeExec?.({
      status: "completed",
      exitCode: 0,
      timedOut: false,
      token: spec.finalizeToken,
    });
    await expectFiles(host.dir, {
      changed: "sandbox",
      [shadow + "/existing"]: "host",
      [shadow + "/user-note"]: "host save",
    });
  },
);

it.runIf(process.platform !== "win32").each([false, true])(
  "reconciles edits against the uploaded workspace (overlap: %s)",
  async (overlap) => {
    await using host = await createOpenShellTestWorkspace("host");
    await using remote = await createOpenShellTestWorkspace("remote");
    sandboxMocks.remoteRoot = remote.dir;
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      const [, op] = args;
      if (op === "download") {
        await fs.cp(remote.dir, expectDefined(args[4], "OpenShell download destination"), {
          recursive: true,
        });
      } else if (op === "upload") {
        const file = expectDefined(args[4], "OpenShell upload source");
        await fs.cp(file, path.join(remote.dir, path.basename(file)), { recursive: true });
      }
      return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
    });
    await writeFiles(host.dir, {
      "dir/a": "base",
      "local-delete": "base",
      ".openclaw/cache.txt": "base",
      ".openclaw/sandbox-skills/note.txt": "protected host note",
    });
    const backend = await createOpenShellBackendFixture({ workspaceDir: host.dir, mode: "mirror" });
    const spec = await backend.buildExecSpec({ command: "true", env: {}, usePty: false });
    await writeFiles(host.dir, { "dir/a": "host", "dir/b": "host new" });
    await fs.unlink(path.join(host.dir, "local-delete"));
    await writeFiles(remote.dir, {
      "dir/c": "sandbox new",
      ...(overlap ? { "dir/a": "sandbox" } : {}),
    });
    await fs.rm(path.join(remote.dir, ".openclaw"), { recursive: true });
    const publication = backend.finalizeExec?.({
      status: "completed",
      exitCode: 0,
      timedOut: false,
      token: spec.finalizeToken,
    });
    if (overlap) {
      const error: unknown = await publication?.catch((reason: unknown) => reason);
      expect(String(error)).toContain('OpenShell mirror conflict at "dir/a"');
      const savedPath = /sandbox version was saved at (.+)\.$/u.exec(String(error))?.[1];
      expect(savedPath).toBeDefined();
      if (savedPath) {
        try {
          await expect(fs.readFile(savedPath, "utf8")).resolves.toBe("sandbox");
        } finally {
          await fs.rm(path.dirname(savedPath), { recursive: true });
        }
      }
    } else {
      await publication;
    }
    await expectFiles(host.dir, {
      "dir/a": "host",
      "dir/b": "host new",
      "dir/c": "sandbox new",
      ".openclaw/sandbox-skills/note.txt": "protected host note",
    });
    await expectPathMissing(path.join(host.dir, "local-delete"));
    await expectPathMissing(path.join(host.dir, ".openclaw/cache.txt"));
  },
);
