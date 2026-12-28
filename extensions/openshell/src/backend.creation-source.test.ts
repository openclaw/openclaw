import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/sandbox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOpenShellPluginConfig } from "./config.js";
import {
  cliMocks,
  createOpenShellSandboxBackendFactory,
  installOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  sandboxMocks,
  uninstallOpenShellBackendMocks,
} from "./openshell-backend.test-support.js";
import { createOpenShellTestWorkspace } from "./openshell-fs.test-support.js";
import { createOpenShellBackendSandboxConfig } from "./openshell.test-support.js";

describe("OpenShell creation-source admission", () => {
  beforeAll(installOpenShellBackendMocks);
  afterAll(uninstallOpenShellBackendMocks);
  beforeEach(resetOpenShellBackendMocks);
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    [
      "ENOSPC",
      "SANDBOX_POLICY_STORAGE",
      "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    ],
    [
      "EACCES",
      "SANDBOX_POLICY_WRITE_ACCESS",
      "OpenShell policy staging failed. Ask the operator to restore Gateway write access to the temporary directory and retry.",
    ],
    [
      "EPERM",
      "SANDBOX_POLICY_WRITE_ACCESS",
      "OpenShell policy staging failed. Ask the operator to restore Gateway write access to the temporary directory and retry.",
    ],
  ])(
    "preserves policy staging %s without launching create or revealing the snapshot path",
    async (errno, code, remedy) => {
      await using temp = await createOpenShellTestWorkspace("workspace");
      const workspace = path.join(temp.dir, "workspace");
      await fs.mkdir(workspace);
      const policy = path.join(temp.dir, "policy.yaml");
      await fs.writeFile(policy, "operator policy", { mode: 0o600 });
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
        args.includes("--help")
          ? { code: 0, stdout: "  --detach", stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" },
      );
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({ policy, mode: "remote" }),
      });
      const backend = await factory({
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      const cause = Object.assign(new Error(errno + " /private/snapshot"), { code: errno });
      const write = fs.writeFile;
      const spy = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
        if (String(file).includes("openclaw-openshell-policy-")) {
          throw cause;
        }
        return await write(file, data, options);
      });
      try {
        await expect(
          backend.runShellCommand!({ script: "true", ...managedProbe }),
        ).rejects.toMatchObject({
          code,
          publicCreationGuidance: remedy,
          message: remedy,
          cause,
        });
        await expect(backend.runShellCommand!({ script: "true" })).rejects.toBe(cause);
        expect(
          cliMocks.runOpenShellCli.mock.calls.some(
            ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
          ),
        ).toBe(false);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    ["policy.yaml", ".yaml"],
    ["policy.CEDAR", ".cedar"],
  ])(
    "creates from operator %s and reuses the recorded runtime after restart",
    async (name, extension) => {
      await using temp = await createOpenShellTestWorkspace("creation-source");
      const operator = path.join(temp.dir, "operator");
      const workspace = path.join(temp.dir, "workspace");
      await fs.mkdir(operator);
      await fs.mkdir(workspace);
      await fs.writeFile(path.join(operator, name), "operator policy", { mode: 0o600 });
      await fs.writeFile(path.join(workspace, "policy.yaml"), "agent policy");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operator, "openclaw.json"));
      vi.stubEnv("OPENSHELL_SANDBOX_POLICY", path.join(workspace, "policy.yaml"));
      let recorded: string | undefined;
      let creations = 0;
      cliMocks.runOpenShellCli.mockImplementation(async ({ args, cwd, env }) => {
        if (args[1] === "get") {
          return recorded
            ? { code: 0, stdout: recorded, stderr: "" }
            : { code: 1, stdout: "", stderr: "sandbox not found" };
        }
        if (args.includes("--help")) {
          return { code: 0, stdout: "  --detach", stderr: "" };
        }
        if (args[1] === "create") {
          creations++;
          expect(cwd).toBe(operator);
          expect(env.OPENSHELL_SANDBOX_POLICY).toBeUndefined();
          const policyPath = args[args.indexOf("--policy") + 1];
          expect(path.extname(policyPath)).toBe(extension);
          expect(await fs.readFile(policyPath, "utf8")).toBe("operator policy");
          const [key, value] = args[args.indexOf("--annotation") + 1].split("=");
          recorded = JSON.stringify({ phase: "Ready", annotations: { [key]: value } });
        }
        return { code: 0, stdout: "", stderr: "" };
      });
      sandboxMocks.runSshSandboxCommand.mockResolvedValue({
        stdout: Buffer.from("1\n"),
        stderr: Buffer.alloc(0),
        code: 0,
      });
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({ policy: name, mode: "remote" }),
      });
      const params = {
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      };
      await (await factory(params)).runShellCommand({ script: "true" });
      await fs.rm(path.join(operator, name));
      await (await factory(params)).runShellCommand({ script: "true" });
      expect(creations).toBe(1);
    },
  );

  it.each(["./private-rootfs.tar", "./private-rootfs.tar.gz", "./private-rootfs.tgz"])(
    "redacts missing local archive %s before allocation",
    async (from) => {
      await using temp = await createOpenShellTestWorkspace("missing-archive");
      const workspace = path.join(temp.dir, "workspace");
      await fs.mkdir(workspace);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(temp.dir, "openclaw.json"));
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
        args.includes("--help")
          ? { code: 0, stdout: "  --detach", stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" },
      );
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({ mode: "remote", from }),
      });
      const backend = await factory({
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      await expect(backend.runShellCommand({ script: "true" })).rejects.toMatchObject({
        code: "SANDBOX_ROOTFS_MISSING",
        publicCreationGuidance:
          "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.",
        message:
          "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.",
        cause: expect.objectContaining({
          code: "ENOENT",
          path: expect.stringContaining(path.basename(from)),
        }),
      });
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(false);
      expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["policy", "open"],
    ["archive", "open"],
    ["policy", "lookup"],
    ["archive", "lookup"],
  ])("redacts an unreadable %s during %s before startup", async (kind, phase) => {
    await using temp = await createOpenShellTestWorkspace("unreadable-source");
    const workspace = path.join(temp.dir, "workspace");
    await fs.mkdir(workspace);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(temp.dir, "openclaw.json"));
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
      args.includes("--help")
        ? { code: 0, stdout: "  --detach", stderr: "" }
        : { code: 1, stdout: "", stderr: "sandbox not found" },
    );
    const parent = path.join(temp.dir, "private-source");
    await fs.mkdir(parent);
    const file = path.join(parent, kind === "archive" ? "private.tar" : "private.yaml");
    await fs.writeFile(file, "private", { mode: phase === "lookup" ? 0o600 : 0 });
    if (phase === "lookup") {
      await fs.chmod(parent, 0);
    }
    try {
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "remote",
          ...(kind === "archive" ? { from: file } : { policy: file }),
        }),
      });
      const backend = await factory({
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      await expect(backend.runShellCommand({ script: "true" })).rejects.toMatchObject({
        code: "SANDBOX_CREATION_SOURCE_UNREADABLE",
        publicCreationGuidance:
          "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.",
        message:
          "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.",
        cause: expect.objectContaining({
          code: "EACCES",
          path: expect.stringContaining(path.basename(file)),
        }),
      });
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(false);
      expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
    } finally {
      await fs.chmod(parent, 0o700);
    }
  });

  it.each(["Dockerfile", "directory", "missing-policy"])(
    "redacts %s first-start failures before allocation",
    async (kind) => {
      await using temp = await createOpenShellTestWorkspace("private-creation-input");
      const workspace = path.join(temp.dir, "workspace");
      const operator = path.join(temp.dir, "operator");
      await fs.mkdir(workspace);
      await fs.mkdir(operator);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operator, "openclaw.json"));
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
        args.includes("--help")
          ? { code: 0, stdout: "  --detach", stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" },
      );
      const missing = kind === "missing-policy";
      if (kind === "Dockerfile") {
        await fs.writeFile(path.join(operator, "Dockerfile"), "FROM scratch\n");
      }
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "remote",
          ...(missing
            ? { policy: path.join(operator, "missing.yaml") }
            : { from: kind === "directory" ? operator : path.join(operator, "Dockerfile") }),
        }),
      });
      const backend = await factory({
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      await expect(backend.runShellCommand({ script: "true" })).rejects.toMatchObject(
        missing
          ? {
              code: "SANDBOX_CREATION_POLICY_MISSING",
              publicCreationGuidance:
                "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.",
              message:
                "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.",
              cause: expect.objectContaining({ code: "ENOENT" }),
            }
          : {
              code: "SANDBOX_LOCAL_IMAGE_UNSUPPORTED",
              publicCreationGuidance:
                "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.",
              message:
                "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.",
            },
      );
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(false);
      expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
    },
  );

  it.each(["workspace", "symlink", "hardlink", "environment", "other-agent", "rootfs"])(
    "rejects %s-owned creation input before provider allocation",
    async (kind) => {
      await using temp = await createOpenShellTestWorkspace("unsafe-creation-source");
      const operator = path.join(temp.dir, "operator");
      const workspace = path.join(temp.dir, "workspace");
      const other = path.join(temp.dir, "other");
      await fs.mkdir(operator);
      await fs.mkdir(workspace);
      await fs.mkdir(other);
      const unsafe = path.join(
        kind === "other-agent" ? other : workspace,
        kind === "rootfs" ? "rootfs.tar" : "policy.yaml",
      );
      await fs.writeFile(unsafe, "agent bytes", { mode: 0o600 });
      let policy = unsafe;
      if (kind === "symlink" || kind === "hardlink") {
        policy = path.join(operator, "policy.yaml");
        if (kind === "symlink") {
          await fs.symlink(unsafe, policy);
        } else {
          await fs.link(unsafe, policy);
        }
      }
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operator, "openclaw.json"));
      vi.stubEnv("OPENSHELL_SANDBOX_POLICY", kind === "environment" ? policy : "");
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
        args.includes("--help")
          ? { code: 0, stdout: "  --detach", stderr: "" }
          : { code: 1, stdout: "", stderr: "sandbox not found" },
      );
      const config: OpenClawConfig = { agents: { entries: { other: { workspace: other } } } };
      const factory = createOpenShellSandboxBackendFactory({
        config,
        pluginConfig: resolveOpenShellPluginConfig({
          mode: "remote",
          ...(kind === "rootfs" ? { from: unsafe } : kind === "environment" ? {} : { policy }),
        }),
      });
      const backend = await factory({
        sessionKey: "agent:main:test",
        scopeKey: "agent:main",
        workspaceDir: workspace,
        agentWorkspaceDir: workspace,
        cfg: createOpenShellBackendSandboxConfig(),
      });
      const result = backend.runShellCommand({ script: "true" });
      await expect(result).rejects.toThrow(/operator-owned/);
      await expect(result).rejects.toMatchObject(
        kind === "hardlink"
          ? {
              code: "SANDBOX_CREATION_SOURCE_FILE",
              message:
                "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.",
            }
          : {
              code: "SANDBOX_UNTRUSTED_CREATION_SOURCE",
              publicCreationGuidance:
                "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.",
              message:
                "OpenShell creation source is not operator-owned. Move it outside agent workspaces and configure its trusted path.",
            },
      );
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(false);
      expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
    },
  );

  it("preserves an unverifiable existing runtime and gives scoped recovery guidance", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ id: "existing", phase: "Ready" }),
      stderr: "",
    });
    const backend = await createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ mode: "remote" }),
    })({
      sessionKey: "agent:main:test",
      scopeKey: "agent:main",
      workspaceDir: "/tmp/workspace",
      agentWorkspaceDir: "/tmp/workspace",
      cfg: createOpenShellBackendSandboxConfig(),
    });
    await expect(backend.runShellCommand({ script: "true" })).rejects.toThrow(
      /files have been preserved.*sandbox download.*sandbox recreate --session/,
    );
    expect(cliMocks.runOpenShellCli).toHaveBeenCalledOnce();
    expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
  });
});

const managedProbe = { diagnoseTransport: true } as const;
