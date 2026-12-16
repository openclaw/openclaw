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

  it("creates a private operator working directory before launching from a fresh home", async () => {
    await using temp = await createOpenShellTestWorkspace("fresh-home");
    const operator = path.join(temp.dir, "fresh-home", ".openclaw");
    const workspace = path.join(temp.dir, "workspace");
    await fs.mkdir(workspace);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(operator, "openclaw.json"));
    vi.stubEnv("OPENSHELL_SANDBOX_POLICY", "");
    let launches = 0;
    cliMocks.runOpenShellCli.mockImplementation(async ({ args, cwd }) => {
      if (args.includes("--help")) {
        return { code: 0, stdout: "  --detach", stderr: "" };
      }
      if (args[1] === "create") {
        launches++;
        expect(cwd).toBe(operator);
        const directory = await fs.stat(cwd);
        expect(directory.isDirectory()).toBe(true);
        if (process.platform !== "win32") {
          expect(directory.mode & 0o777).toBe(0o700);
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "sandbox not found" };
    });
    sandboxMocks.runSshSandboxCommand.mockResolvedValue({
      stdout: Buffer.from("1\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });
    const backend = await createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ mode: "remote" }),
    })({
      sessionKey: "agent:main:test",
      scopeKey: "agent:main",
      workspaceDir: workspace,
      agentWorkspaceDir: workspace,
      cfg: createOpenShellBackendSandboxConfig(),
    });
    await backend.runShellCommand({ script: "true" });
    expect(launches).toBe(1);
  });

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
      await expect(backend.runShellCommand({ script: "true" })).rejects.toThrow(/operator-owned/);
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
