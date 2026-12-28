import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { disposeSshSandboxSession, shellEscape } from "openclaw/plugin-sdk/sandbox";
import type { TempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenShellSshSession, runOpenShellCli } from "./cli.js";
import { resolveOpenShellPluginConfig } from "./config.js";
import {
  cliMocks,
  sandboxMocks,
  createOpenShellSandboxBackendFactory,
  createOpenShellSandboxBackendManager,
  installOpenShellBackendMocks,
  uninstallOpenShellBackendMocks,
  resetOpenShellBackendMocks,
  finalizeMirror,
  createOpenShellBackendFixture,
} from "./openshell-backend.test-support.js";
import {
  createMirrorBackendMock,
  createMirrorFsBridgeFixture,
  createOpenShellTestWorkspace,
  expectFiles,
  expectPathMissing,
  writeFiles,
} from "./openshell-fs.test-support.js";
import {
  createOpenShellBackendSandboxConfig,
  createOpenShellRuntimeEntryFixture,
  trustedOpenShellRuntimeOutput,
} from "./openshell.test-support.js";

describe("openshell cli helpers", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "distinguishes unsearchable cwd from nonexecutable CLI",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      const cwd = path.join(workspace.dir, "private");
      await fs.mkdir(cwd, { mode: 0o600 });
      const command = path.join(workspace.dir, "not-executable");
      await fs.writeFile(command, "test", { mode: 0o600 });
      const context = { sandboxName: "demo", config: resolveOpenShellPluginConfig({ command }) };
      try {
        await expect(runOpenShellCli({ context, args: ["--version"], cwd })).resolves.toMatchObject(
          { launchFailure: "SANDBOX_OPENSHELL_WORKDIR" },
        );
        await expect(
          runOpenShellCli({ context, args: ["--version"], cwd: workspace.dir }),
        ).resolves.toMatchObject({ launchFailure: "SANDBOX_OPENSHELL_LAUNCH" });
      } finally {
        await fs.chmod(cwd, 0o700);
      }
    },
  );
  it("distinguishes silent CLI timeouts from provider failures", async () => {
    const context = {
      sandboxName: "demo",
      config: resolveOpenShellPluginConfig({ command: process.execPath }),
    };
    await expect(
      runOpenShellCli({ context, args: ["-e", "setInterval(()=>{},1000)"], timeoutMs: 200 }),
    ).resolves.toMatchObject({
      launchFailure: "SANDBOX_OPENSHELL_TIMEOUT",
      stderr: "command timed out after 200ms",
    });
  });
  it("distinguishes a missing cwd from a missing executable during startup", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    const context = {
      sandboxName: "demo",
      config: resolveOpenShellPluginConfig({ command: process.execPath }),
    };
    await expect(
      runOpenShellCli({ context, args: ["--version"], cwd: path.join(workspace.dir, "missing") }),
    ).resolves.toMatchObject({ launchFailure: "SANDBOX_OPENSHELL_WORKDIR" });
  });
  it("keeps local executable failures separate from SSH config provider failures", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    const context = {
      sandboxName: "demo",
      config: resolveOpenShellPluginConfig({
        command: path.join(workspace.dir, "missing-openshell"),
      }),
    };
    await expect(createOpenShellSshSession({ context })).rejects.toMatchObject({
      code: "SANDBOX_OPENSHELL_CLI_MISSING",
    });
  });
  it("distinguishes local launch failure from provider stderr", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    await expect(
      runOpenShellCli({
        context: {
          sandboxName: "demo",
          config: resolveOpenShellPluginConfig({
            command: path.join(workspace.dir, "missing-openshell"),
          }),
        },
        args: ["sandbox", "get", "demo"],
      }),
    ).resolves.toMatchObject({ launchErrorCode: "ENOENT" });
  });
  it("passes direct gateway endpoints to openshell commands without registration", async () => {
    const calls: string[][] = [];
    const openshellCommand = await makeExecutable({
      name: "openshell",
      script: ["#!/bin/sh", `printf '%s\\n' "$*" >> "__LOG__"`, "exit 0"].join("\n"),
    });

    await runOpenShellCli({
      context: {
        sandboxName: "demo",
        config: resolveOpenShellPluginConfig({
          command: openshellCommand,
          gateway: "alice",
          gatewayEndpoint: "http://openshell.openshell-alice.svc.cluster.local:8080",
          workspace: "research",
        }),
      },
      args: ["sandbox", "get", "demo"],
    });

    const log = await fs.readFile(process.env.OPEN_SHELL_CLI_TEST_LOG as string, "utf8");
    for (const line of log.trim().split("\n")) {
      calls.push(line.split(" "));
    }
    expect(calls[0]).toEqual([
      "--gateway",
      "alice",
      "--gateway-endpoint",
      "http://openshell.openshell-alice.svc.cluster.local:8080",
      "--workspace",
      "research",
      "sandbox",
      "get",
      "demo",
    ]);
  });

  it("preserves the ambient workspace when workspace is not configured", async () => {
    process.env.OPENSHELL_WORKSPACE = "ambient";
    const openshellCommand = await makeExecutable({
      name: "openshell",
      script: ["#!/bin/sh", `printf '%s\\n' "$OPENSHELL_WORKSPACE|$*" >> "__LOG__"`, "exit 0"].join(
        "\n",
      ),
    });

    await runOpenShellCli({
      context: {
        sandboxName: "demo",
        config: resolveOpenShellPluginConfig({ command: openshellCommand }),
      },
      args: ["sandbox", "get", "demo"],
    });

    await expect(fs.readFile(process.env.OPEN_SHELL_CLI_TEST_LOG as string, "utf8")).resolves.toBe(
      "ambient|sandbox get demo\n",
    );
  });

  it.runIf(process.platform !== "win32")(
    "preserves workspace selection when adding a direct gateway endpoint",
    async () => {
      const configText = [
        "Host openshell-demo.research",
        "    User sandbox",
        "    ProxyCommand /usr/local/bin/openshell ssh-proxy --gateway-name alice --name demo --workspace research",
        "",
      ].join("\n");

      await expect(
        readOpenShellSshConfig({
          configText,
          gatewayEndpoint: "http://openshell.openshell-alice.svc.cluster.local:8080",
          workspace: "research",
        }),
      ).resolves.toContain(
        "ProxyCommand /usr/local/bin/openshell ssh-proxy --gateway-name alice --name demo --workspace research --server 'http://openshell.openshell-alice.svc.cluster.local:8080'",
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "leaves ssh proxy configs with an explicit endpoint unchanged",
    async () => {
      const configText =
        "Host openshell-demo\n    ProxyCommand openshell ssh-proxy --gateway-name alice --name demo --server 'http://existing'\n";

      await expect(
        readOpenShellSshConfig({
          configText,
          gatewayEndpoint: "http://replacement",
        }),
      ).resolves.toContain(
        "ProxyCommand openshell ssh-proxy --gateway-name alice --name demo --server 'http://existing'",
      );
    },
  );
});

describe("openshell backend manager", () => {
  beforeAll(installOpenShellBackendMocks);
  afterAll(uninstallOpenShellBackendMocks);
  beforeEach(resetOpenShellBackendMocks);

  it("builds deterministic OpenShell-compatible sandbox names", async () => {
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ command: "openshell" }),
    });
    const createBackend = async (scopeKey: string, registeredRuntimeIds?: readonly string[]) =>
      await factory({
        sessionKey: `${scopeKey}:turn`,
        scopeKey,
        ...(registeredRuntimeIds ? { registeredRuntimeIds } : {}),
        workspaceDir: "/tmp/workspace",
        agentWorkspaceDir: "/tmp/workspace",
        cfg: createOpenShellBackendSandboxConfig(),
      });

    const first = await createBackend("agent:main");
    const repeated = await createBackend("agent:main");
    const other = await createBackend("agent:other");
    const workspaceScoped = await createBackend(`agent:main:workspace:${"a".repeat(32)}`);
    const legacyRuntimeId = "openclaw-agent-main-25bffc4d";
    const adoptedLegacy = await createBackend("agent:main", [legacyRuntimeId]);
    const punctuationLegacyRuntimeId = "openclaw-agent-foo-bar-baz-ab401a99";
    const adoptedPunctuationLegacy = await createBackend("agent:foo_bar.baz", [
      punctuationLegacyRuntimeId,
    ]);
    const ignoresUnknown = await createBackend("agent:main", ["unrelated-runtime"]);
    const prefersCurrent = await createBackend("agent:main", [legacyRuntimeId, first.runtimeId]);

    expect(first.runtimeId).toMatch(/^oc-[a-f0-9]{16}$/u);
    expect(first.runtimeId).toHaveLength(19);
    expect(repeated.runtimeId).toBe(first.runtimeId);
    expect(other.runtimeId).not.toBe(first.runtimeId);
    expect(workspaceScoped.runtimeId).toMatch(/^oc-[a-z0-9]{16}$/u);
    expect(workspaceScoped.runtimeId).toHaveLength(19);
    expect(workspaceScoped.runtimeId).not.toBe(first.runtimeId);
    expect(adoptedLegacy.runtimeId).toBe(legacyRuntimeId);
    expect(adoptedPunctuationLegacy.runtimeId).toBe(punctuationLegacyRuntimeId);
    expect(ignoresUnknown.runtimeId).toBe(first.runtimeId);
    expect(prefersCurrent.runtimeId).toBe(first.runtimeId);
  });

  it("reports legacy lookup access failures without suggesting migration", async () => {
    const scopeKey = "agent:main'$(touch /tmp/pwn)";
    const legacyRuntimeId = "openclaw-agent-main-touch-tmp-pwn-87608e6a";
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: "gateway credentials expired: private.example",
    });
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ command: "openshell", mode: "remote" }),
    });
    const backend = await factory({
      sessionKey: `${scopeKey}:turn`,
      scopeKey,
      registeredRuntimeIds: [legacyRuntimeId],
      workspaceDir: "/tmp/workspace",
      agentWorkspaceDir: "/tmp/workspace",
      cfg: createOpenShellBackendSandboxConfig(),
    });

    const unavailable = backend.runShellCommand({ script: "true" });
    await expect(unavailable).rejects.toMatchObject({
      code: "SANDBOX_PROVIDER_LOOKUP",
      message: "gateway credentials expired: private.example",
    });
    await expect(unavailable).rejects.not.toThrow(/recreate|migrate/i);
    expect(cliMocks.runOpenShellCli).toHaveBeenCalledTimes(1);
    expect(cliMocks.runOpenShellCli.mock.calls[0]?.[0].args.slice(0, 2)).toEqual([
      "sandbox",
      "get",
    ]);
    expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
  });

  it("does not recreate an unreachable registered legacy sandbox name", async () => {
    const scopeKey = "agent:main'$(touch /tmp/pwn)";
    const legacyRuntimeId = "openclaw-agent-main-touch-tmp-pwn-87608e6a";
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 1,
      stdout: "",
      stderr: "sandbox not found",
    });
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ command: "openshell", mode: "remote" }),
    });
    const backend = await factory({
      sessionKey: `${scopeKey}:turn`,
      scopeKey,
      registeredRuntimeIds: [legacyRuntimeId],
      workspaceDir: "/tmp/workspace",
      agentWorkspaceDir: "/tmp/workspace",
      cfg: createOpenShellBackendSandboxConfig(),
    });

    const unavailable = backend.runShellCommand({ script: "true" });
    await expect(unavailable).rejects.toMatchObject({ code: "SANDBOX_LEGACY_RUNTIME_UNAVAILABLE" });
    await expect(unavailable).rejects.toThrow(
      `Run \`openclaw sandbox recreate --session ${shellEscape(scopeKey)}\` to migrate this scope`,
    );
    expect(cliMocks.runOpenShellCli).toHaveBeenCalledTimes(1);
    expect(cliMocks.runOpenShellCli).not.toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.arrayContaining(["create"]),
      }),
    );
  });

  it.each(["capability", "create"])("keeps a local CLI launch refusal during %s", async (phase) => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    const factory = createOpenShellSandboxBackendFactory({
      config: {},
      pluginConfig: resolveOpenShellPluginConfig({ mode: "remote", command: "openshell-" + phase }),
    });
    const backend = await factory({
      sessionKey: "agent:main:turn",
      scopeKey: "agent:main",
      workspaceDir: workspace.dir,
      agentWorkspaceDir: workspace.dir,
      cfg: createOpenShellBackendSandboxConfig(),
    });
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
      if (args[1] === "get") {
        return { code: 1, stdout: "", stderr: "sandbox not found" };
      }
      if (phase === "create" && args.includes("--help")) {
        return { code: 0, stdout: "  --detach", stderr: "" };
      }
      return {
        code: 1,
        stdout: "",
        stderr: "spawn /private/tool ENOENT",
        launchFailure: "SANDBOX_OPENSHELL_CLI_MISSING" as const,
      };
    });
    await expect(
      backend.runShellCommand!({ script: "true", diagnoseTransport: true }),
    ).rejects.toMatchObject({ code: "SANDBOX_OPENSHELL_CLI_MISSING" });
    expect(cliMocks.runOpenShellCli.mock.calls.at(-1)?.[0].args.includes("--help")).toBe(
      phase === "capability",
    );
    expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
  });
  it.each(["lookup", "create", "lookup-throw", "create-throw"])(
    "classifies first-start provider %s failures before guest execution",
    async (phase) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      const lookup = phase.startsWith("lookup");
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
        if (args.includes("--help")) {
          return { code: 0, stdout: "  --detach", stderr: "" };
        }
        if (!lookup && args[1] === "get") {
          return { code: 1, stdout: "", stderr: "sandbox not found" };
        }
        const diagnostic = "private.registry /secret/provider";
        if (phase.endsWith("-throw")) {
          throw new Error(diagnostic);
        }
        return { code: 1, stdout: "", stderr: diagnostic };
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "remote",
      });
      await expect(
        backend.runRemoteShellScript!({ script: "true", allowFailure: true }),
      ).rejects.toMatchObject({
        code: lookup ? "SANDBOX_PROVIDER_LOOKUP" : "SANDBOX_PROVIDER_CREATE",
        message: "private.registry /secret/provider",
      });
      expect(
        cliMocks.runOpenShellCli.mock.calls.some(
          ([call]) => call.args[1] === "create" && !call.args.includes("--help"),
        ),
      ).toBe(!lookup);
      expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["gateway authentication expired", "gateway authentication expired"],
    ["", "openshell sandbox get failed"],
  ])(
    "does not create a sandbox after a failed control-plane lookup: %s",
    async (stderr, expected) => {
      cliMocks.runOpenShellCli.mockResolvedValue({ code: 1, stdout: "", stderr });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: "/tmp/workspace",
        mode: "remote",
      });

      await expect(backend.runShellCommand({ script: "true" })).rejects.toThrow(expected);
      expect(cliMocks.runOpenShellCli).toHaveBeenCalledOnce();
    },
  );

  it.each<[string, string, string | undefined]>([
    ["Ready", trustedOpenShellRuntimeOutput(), undefined],
    ["Error", trustedOpenShellRuntimeOutput("Error"), 'OpenShell reports phase "Error".'],
    [
      "missing phase",
      trustedOpenShellRuntimeOutput(""),
      "OpenShell did not report a lifecycle phase for this sandbox.",
    ],
    ["malformed detail", "not json", "has no verified creation-source provenance"],
  ])(
    "checks a registered legacy sandbox lifecycle from get: %s",
    async (_name, stdout, message) => {
      const legacyRuntimeId = "openclaw-agent-main-25bffc4d";
      cliMocks.runOpenShellCli.mockResolvedValueOnce({ code: 0, stdout, stderr: "" });
      sandboxMocks.runSshSandboxCommand.mockResolvedValue({
        code: 0,
        stdout: Buffer.from("ready"),
        stderr: Buffer.alloc(0),
      });
      const factory = createOpenShellSandboxBackendFactory({
        config: {},
        pluginConfig: resolveOpenShellPluginConfig({ command: "openshell", mode: "remote" }),
      });
      const backend = await factory({
        sessionKey: "agent:main:turn",
        scopeKey: "agent:main",
        registeredRuntimeIds: [legacyRuntimeId],
        workspaceDir: "/tmp/workspace",
        agentWorkspaceDir: "/tmp/workspace",
        cfg: createOpenShellBackendSandboxConfig(),
      });

      if (message) {
        const result = backend.runShellCommand({ script: "printf ready" });
        await expect(result).rejects.toThrow(message);
        if (_name === "malformed detail") {
          await expect(result).rejects.toMatchObject({
            code: "SANDBOX_UNVERIFIED_RUNTIME",
            message: expect.stringContaining("Verify the backup, stop the OpenClaw Gateway"),
          });
        }
        expect(cliMocks.createOpenShellSshSession).not.toHaveBeenCalled();
      } else {
        await expect(backend.runShellCommand({ script: "printf ready" })).resolves.toMatchObject({
          code: 0,
        });
        expect(cliMocks.createOpenShellSshSession).toHaveBeenCalled();
      }
      expect(cliMocks.runOpenShellCli).toHaveBeenCalledOnce();
      expect(cliMocks.runOpenShellCli).toHaveBeenCalledWith({
        context: expect.objectContaining({ sandboxName: legacyRuntimeId }),
        args: ["sandbox", "get", legacyRuntimeId, "--output", "json"],
        cwd: "/tmp/workspace",
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "clears the materialized skills directory through the remote backend boundary",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      const workspaceDir = workspace.dir;
      await using skillsWorkspace = await createOpenShellTestWorkspace("skills");
      const skillsWorkspaceDir = skillsWorkspace.dir;
      await using remoteWorkspace = await createOpenShellTestWorkspace("remote");
      sandboxMocks.remoteRoot = remoteWorkspace.dir;
      await using remoteAgentWorkspace = await createOpenShellTestWorkspace("agent-remote");
      sandboxMocks.remoteAgentRoot = remoteAgentWorkspace.dir;
      const materializedDir = path.join(sandboxMocks.remoteRoot, ".openclaw", "sandbox-skills");
      await fs.mkdir(materializedDir, { recursive: true });
      await fs.writeFile(path.join(materializedDir, "stale.txt"), "stale", "utf8");
      await fs.writeFile(path.join(skillsWorkspaceDir, "SKILL.md"), "# Skill\n", "utf8");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });

      const backend = await createOpenShellBackendFixture({
        workspaceDir,
        skillsWorkspaceDir,
        mode: "remote",
      });
      if (!backend.runRemoteShellScript) {
        throw new Error("Expected OpenShell remote script boundary");
      }

      const result = await backend.runRemoteShellScript({
        script: 'test -d "$1"',
        args: ["/sandbox/.openclaw/sandbox-skills"],
      });

      expect(result?.code).toBe(0);
      await expectPathMissing(path.join(materializedDir, "stale.txt"));
      await expect(fs.stat(materializedDir)).resolves.toBeDefined();
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects symlinked materialized skills parents through the remote backend boundary",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      const workspaceDir = workspace.dir;
      await using skillsWorkspace = await createOpenShellTestWorkspace("skills");
      const skillsWorkspaceDir = skillsWorkspace.dir;
      await using remoteWorkspace = await createOpenShellTestWorkspace("remote");
      sandboxMocks.remoteRoot = remoteWorkspace.dir;
      await using remoteAgentWorkspace = await createOpenShellTestWorkspace("agent-remote");
      sandboxMocks.remoteAgentRoot = remoteAgentWorkspace.dir;
      await using outsideWorkspace = await createOpenShellTestWorkspace("outside");
      const outsideDir = outsideWorkspace.dir;
      await fs.symlink(outsideDir, path.join(sandboxMocks.remoteRoot, ".openclaw"));
      await fs.writeFile(path.join(skillsWorkspaceDir, "SKILL.md"), "# Skill\n", "utf8");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });

      const backend = await createOpenShellBackendFixture({
        workspaceDir,
        skillsWorkspaceDir,
        mode: "remote",
      });
      if (!backend.runRemoteShellScript) {
        throw new Error("Expected OpenShell remote script boundary");
      }

      const result = backend.runRemoteShellScript({ script: "true", diagnoseTransport: true });
      await expect(result).rejects.toMatchObject({ code: "SANDBOX_WORKSPACE_SYMLINK" });
      await expect(result).rejects.toThrow("unsafe remote directory symlink");
      await expect(fs.readdir(outsideDir)).resolves.toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves the blocking file and reports the skills mount without its private path",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      await using skills = await createOpenShellTestWorkspace("skills");
      await using remote = await createOpenShellTestWorkspace("remote");
      await using agent = await createOpenShellTestWorkspace("agent-remote");
      sandboxMocks.remoteRoot = remote.dir;
      sandboxMocks.remoteAgentRoot = agent.dir;
      const file = path.join(remote.dir, ".openclaw", "sandbox-skills");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "unchanged");
      await fs.writeFile(path.join(skills.dir, "SKILL.md"), "# Skill");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        skillsWorkspaceDir: skills.dir,
        mode: "remote",
      });
      await expect(
        backend.runRemoteShellScript!({ script: "true", diagnoseTransport: true }),
      ).rejects.toMatchObject({
        code: "SANDBOX_WORKSPACE_COMPONENT",
        message:
          "Sandbox workspace preparation failed: unsafe remote directory component. Check the skills mount.",
      });
      expect(await fs.readFile(file, "utf8")).toBe("unchanged");
    },
  );
  it.runIf(process.platform !== "win32")(
    "reports a symlinked workspace root without disclosing the path or writing through it",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      await using skills = await createOpenShellTestWorkspace("skills");
      await using remote = await createOpenShellTestWorkspace("remote");
      await using agent = await createOpenShellTestWorkspace("agent-remote");
      await using outside = await createOpenShellTestWorkspace("outside");
      sandboxMocks.remoteRoot = path.join(remote.dir, "linked");
      await fs.symlink(outside.dir, sandboxMocks.remoteRoot);
      sandboxMocks.remoteAgentRoot = agent.dir;
      await fs.writeFile(path.join(skills.dir, "SKILL.md"), "# Skill");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        skillsWorkspaceDir: skills.dir,
        mode: "remote",
      });
      await expect(
        backend.runRemoteShellScript!({ script: "true", diagnoseTransport: true }),
      ).rejects.toMatchObject({
        code: "SANDBOX_WORKSPACE_ROOT_SYMLINK",
        message: "Sandbox workspace root is a symlink. Check the workspace mount.",
      });
      expect(await fs.readdir(outside.dir)).toEqual([]);
    },
  );
  it("retains the original temporary SSH config permission error for operators", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const cause = Object.assign(new Error("EACCES /private/config"), { code: "EACCES" });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(cause);
    const request = backend.runRemoteShellScript!({ script: "true" });
    await expect(request).rejects.toBe(cause);
    await expect(request).rejects.toMatchObject({
      code: "EACCES",
      sandboxSetupFailure: "SANDBOX_TEMP_ACCESS",
    });
    expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
  });
  it.each(["setup", "publication"])(
    "preserves original first-start %s failures for ordinary commands",
    async (phase) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "remote",
      });
      const cause = Object.assign(new Error("private.example /secret"), {
        code: phase === "setup" ? "ENOENT" : "EIO",
      });
      if (phase === "publication") {
        cliMocks.runOpenShellCli.mockResolvedValueOnce({
          code: 1,
          stdout: "",
          stderr: "sandbox not found",
        });
        sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(cause);
      } else {
        cliMocks.createOpenShellSshSession.mockRejectedValueOnce(cause);
      }
      await expect(backend.runShellCommand({ script: "true", allowFailure: true })).rejects.toBe(
        cause,
      );
    },
  );
  it.each(["exec", "workdir", "command"])(
    "preserves the original first workspace failure for %s",
    async (entry) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "remote",
      });
      cliMocks.runOpenShellCli.mockResolvedValueOnce({
        code: 1,
        stdout: "",
        stderr: "sandbox not found",
      });
      const error = Object.assign(new Error("unsafe remote directory component: /private/skills"), {
        code: 1,
        stderr: Buffer.from("original"),
      });
      sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(error);
      const operation =
        entry === "exec"
          ? backend.buildExecSpec({ command: "true", env: {}, usePty: false })
          : entry === "workdir"
            ? backend.validateWorkdir!("/sandbox")
            : backend.runShellCommand({ script: "true" });
      await expect(operation).rejects.toBe(error);
    },
  );
  it.each(["mirror", "remote"] as const)(
    "keeps %s exec preparation failures intact",
    async (mode) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({ workspaceDir: workspace.dir, mode });
      const error = Object.assign(
        new Error(
          mode === "mirror"
            ? "ENOSPC /private/config"
            : "ssh: connect to host private.example port 22: Connection refused",
        ),
        { code: mode === "mirror" ? "ENOSPC" : 255, stderr: Buffer.from("original") },
      );
      if (mode === "mirror") {
        cliMocks.createOpenShellSshSession.mockRejectedValueOnce(error);
      } else {
        sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(
          Object.assign(new Error("Connection failed", { cause: error }), {
            code: 255,
            sshFailure: "SANDBOX_SSH_CONNECTION",
          }),
        );
      }
      await expect(backend.buildExecSpec({ command: "true", env: {}, usePty: false })).rejects.toBe(
        error,
      );
    },
  );
  it("preserves SSH setup ENOSPC during first mirror write publication", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "mirror",
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
        containerWorkdir: "/sandbox",
      },
    });
    const bridge = backend.createFsBridge!({ sandbox });
    cliMocks.runOpenShellCli.mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr: "sandbox not found",
    });
    const error = Object.assign(new Error("ENOSPC /private/config"), { code: "ENOSPC" });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(error);
    await expect(bridge.writeFile({ filePath: "first.txt", data: "saved" })).rejects.toBe(error);
    expect(await fs.readFile(path.join(workspace.dir, "first.txt"), "utf8")).toBe("saved");
  });
  it("preserves ENOSPC while staging a workspace before publication", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    await fs.writeFile(path.join(workspace.dir, "report.txt"), "report");
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }) =>
      args[1] === "get"
        ? { code: 1, stdout: "", stderr: "sandbox not found" }
        : { code: 0, stdout: "", stderr: "" },
    );
    const cause = Object.assign(new Error("ENOSPC /private/upload"), { code: "ENOSPC" });
    const copy = fs.copyFile;
    const spy = vi.spyOn(fs, "copyFile").mockImplementation(async (source, target, flags) => {
      if (String(target).includes("openclaw-openshell-upload-")) {
        throw cause;
      }
      return await copy(source, target, flags);
    });
    try {
      const result = backend.runShellCommand({ script: "true", diagnoseTransport: true });
      await expect(result).rejects.toBe(cause);
      await expect(result).rejects.toMatchObject({ sandboxSetupFailure: "SANDBOX_UPLOAD_STORAGE" });
    } finally {
      spy.mockRestore();
    }
  });
  it("keeps original ENOSPC on ordinary setup", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const error = Object.assign(new Error("ENOSPC /private/config"), { code: "ENOSPC" });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(error);
    await expect(backend.runShellCommand({ script: "true" })).rejects.toBe(error);
  });
  it.each(["probe", "publication"])("preserves local SSH failure across %s", async (phase) => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    for (const managed of [true, false]) {
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "remote",
      });
      if (phase === "publication") {
        cliMocks.runOpenShellCli.mockResolvedValueOnce({
          code: 1,
          stdout: "",
          stderr: "sandbox not found",
        });
      }
      const cause = Object.assign(new Error("spawn /private/ssh ENOENT"), { code: "ENOENT" });
      sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(cause);
      const result = backend.runShellCommand({
        script: "true",
        allowFailure: true,
        diagnoseTransport: managed,
      });
      if (!managed) {
        await expect(result).rejects.toBe(cause);
        continue;
      }
      await expect(result).rejects.toMatchObject({
        code: "SANDBOX_SSH_LAUNCH",
        message:
          "Local SSH client could not start. Ask the operator to check the Gateway SSH client and command path.",
        cause,
      });
    }
  });
  it("preserves a local SSH launch rejection unless the directory probe opts in", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    await backend.runShellCommand({ script: "true" });
    const cause = Object.assign(new Error("spawn /private/ssh ENOENT"), { code: "ENOENT" });
    sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(cause).mockRejectedValueOnce(cause);
    const params = { script: "true", allowFailure: true };
    await expect(backend.runShellCommand(params)).rejects.toBe(cause);
    const managed = backend.runShellCommand({ ...params, diagnoseTransport: true });
    await expect(managed).rejects.toMatchObject({
      code: "SANDBOX_SSH_LAUNCH",
      message:
        "Local SSH client could not start. Ask the operator to check the Gateway SSH client and command path.",
      cause,
    });
    await expect(managed).rejects.toHaveProperty("cause", cause);
    await expect(managed).rejects.not.toThrow(/private|ENOENT/);
  });
  it("does not tag nested SSH commands as OpenShell transport probes", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    await backend.runShellCommand({ script: "true", diagnoseTransport: true });
    expect(sandboxMocks.runSshSandboxCommand.mock.calls.at(-1)?.[0]).toMatchObject({
      diagnoseTransport: true,
    });
    const raw = {
      code: 255,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("nested@guest: Permission denied (publickey)."),
    };
    sandboxMocks.runSshSandboxCommand.mockResolvedValueOnce(raw);
    await expect(
      backend.runShellCommand({ script: "ssh nested", allowFailure: true }),
    ).resolves.toEqual(raw);
    expect(sandboxMocks.runSshSandboxCommand.mock.calls.at(-1)?.[0]).not.toMatchObject({
      diagnoseTransport: true,
    });
  });
  it("retains provider SSH config diagnostics for the operator", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const error = Object.assign(new Error("expired access private.example"), {
      code: "SANDBOX_SSH_CONFIG_PROVIDER",
    });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(error);
    await expect(backend.runShellCommand({ script: "true" })).rejects.toBe(error);
    expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
  });
  it("reports temporary storage exhaustion before SSH without disclosing its path", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const cause = Object.assign(new Error("ENOSPC /private/config"), { code: "ENOSPC" });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(cause);
    await expect(
      backend.runRemoteShellScript!({ script: "true", diagnoseTransport: true }),
    ).rejects.toMatchObject({
      code: "SANDBOX_SETUP_STORAGE",
      message:
        "OpenShell SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
      cause,
    });
    expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
  });
  it("classifies setup failures before a guest result without exposing SSH diagnostics", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "mirror",
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
        containerWorkdir: "/sandbox",
      },
    });
    const bridge = backend.createFsBridge!({ sandbox });
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(
      new Error("sandbox ssh-config: private.example /secret"),
    );
    await expect(
      bridge.resolveDirectoryReadPolicyPath!({ filePath: "subdir" }),
    ).rejects.toMatchObject({
      code: "SANDBOX_BACKEND_SETUP",
      message: "Sandbox backend setup failed",
    });
  });

  it("preserves SSH host verification guidance when the initial managed roots probe throws", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const failure = Object.assign(
      new Error(
        "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.",
        { cause: new Error("private.example /secret") },
      ),
      { code: "SANDBOX_SSH_HOST_KEY" },
    );
    sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(failure);
    await expect(
      backend.runRemoteShellScript!({ script: "true", allowFailure: true }),
    ).rejects.toBe(failure);
    expect(sandboxMocks.runSshSandboxCommand).toHaveBeenCalledTimes(1);
    expect(sandboxMocks.runSshSandboxCommand.mock.calls[0]?.[0]?.allowFailure).toBeUndefined();
  });

  it.each(["ssh-config", "upload"])(
    "preserves managed startup timeout during %s",
    async (phase) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      await fs.writeFile(path.join(workspace.dir, "note"), "test");
      const ok = { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
      cliMocks.runOpenShellCli.mockResolvedValue(ok);
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "remote",
      });
      if (phase === "ssh-config") {
        cliMocks.createOpenShellSshSession.mockRejectedValueOnce(
          Object.assign(new Error("private /config"), { code: "SANDBOX_OPENSHELL_TIMEOUT" }),
        );
      } else {
        cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
          if (args[1] === "get") {
            return { code: 1, stdout: "", stderr: "sandbox not found" };
          }
          if (args[1] === "upload") {
            return {
              code: 1,
              stdout: "",
              stderr: "command timed out after 200ms",
              launchFailure: "SANDBOX_OPENSHELL_TIMEOUT" as const,
            };
          }
          return ok;
        });
      }
      await expect(
        backend.runRemoteShellScript!({
          script: "true",
          allowFailure: true,
          diagnoseTransport: true,
        }),
      ).rejects.toMatchObject({ code: "SANDBOX_OPENSHELL_TIMEOUT" });
    },
  );
  it.skipIf(process.platform === "win32")(
    "aborts a live ssh-config process and releases mirror preparation",
    async () => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "mirror",
      });
      const params = { script: "true", diagnoseTransport: true, allowFailure: true };
      await backend.runRemoteShellScript(params);
      const marker = path.join(workspace.dir, "pid");
      const command = path.join(workspace.dir, "fake-openshell");
      await fs.writeFile(
        command,
        [
          "#!/bin/sh",
          'test "$2" = ssh-config || exit 2',
          "echo $$ > " + shellEscape(marker),
          "exec sleep 10",
        ].join("\n"),
        { mode: 0o700 },
      );
      cliMocks.createOpenShellSshSession.mockImplementationOnce(({ signal }) =>
        createOpenShellSshSession({
          signal,
          context: {
            sandboxName: "test",
            config: resolveOpenShellPluginConfig({ command }),
            timeoutMs: 12000,
          },
        }),
      );
      const controller = new AbortController();
      const pending = backend
        .runRemoteShellScript({ ...params, signal: controller.signal })
        .catch((error: unknown) => error);
      try {
        await vi.waitFor(async () => expect(await fs.readFile(marker, "utf8")).toMatch(/^\d+/));
        const pid = Number(await fs.readFile(marker, "utf8"));
        controller.abort();
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
        expect(await pending).toBe(controller.signal.reason);
        await expect(backend.runRemoteShellScript(params)).resolves.toMatchObject({ code: 0 });
      } finally {
        controller.abort();
      }
    },
  );
  it("classifies remote initial workspace publication before listing", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    cliMocks.runOpenShellCli.mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr: "sandbox not found",
    });
    sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(new Error("private.example /secret"));
    await expect(
      backend.runRemoteShellScript!({
        script: "true",
        allowFailure: true,
        diagnoseTransport: true,
      }),
    ).rejects.toMatchObject({
      code: "SANDBOX_WORKSPACE_PREPARATION",
      message:
        "Sandbox workspace preparation failed. Retry or ask the operator to check workspace publication.",
    });
  });

  it.each(["config", "command", "publication"] as const)(
    "retains the mirror %s failure phase",
    async (phase) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode: "mirror",
      });
      if (phase === "publication") {
        cliMocks.runOpenShellCli.mockResolvedValueOnce({
          code: 1,
          stdout: "",
          stderr: "sandbox not found",
        });
      }
      if (phase === "config") {
        cliMocks.createOpenShellSshSession.mockRejectedValueOnce(
          new Error("Failed to parse SSH config output."),
        );
      } else {
        sandboxMocks.runSshSandboxCommand.mockRejectedValueOnce(
          new Error("private.example /secret"),
        );
      }
      const result = backend.runRemoteShellScript!({
        script: "true",
        allowFailure: true,
        diagnoseTransport: true,
      });
      const expected = {
        config: [
          "SANDBOX_SSH_CONFIG",
          "Failed to parse SSH config output. Ask the operator to check the sandbox SSH Host entry.",
        ],
        command: [
          "SANDBOX_GUEST_COMMAND",
          "Sandbox guest command failed. Retry or ask the operator to check the sandbox runtime.",
        ],
        publication: [
          "SANDBOX_WORKSPACE_PREPARATION",
          "Sandbox workspace preparation failed. Retry or ask the operator to check workspace publication.",
        ],
      }[phase];
      await expect(result).rejects.toMatchObject({ code: expected[0], message: expected[1] });
    },
  );

  it("classifies remote SSH setup failure before the guest command without exposing diagnostics", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "remote",
    });
    const cause = new Error("sandbox ssh-config: private.example /secret");
    cliMocks.createOpenShellSshSession.mockRejectedValueOnce(cause);
    sandboxMocks.runSshSandboxCommand.mockClear();
    await expect(
      backend.runRemoteShellScript!({
        script: "true",
        allowFailure: true,
        diagnoseTransport: true,
      }),
    ).rejects.toMatchObject({
      code: "SANDBOX_BACKEND_SETUP",
      message: "Sandbox backend setup failed",
      cause,
    });
    expect(sandboxMocks.runSshSandboxCommand).not.toHaveBeenCalled();
  });

  it("checks runtime status with config override from OpenClaw config", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });

    const manager = createOpenShellSandboxBackendManager({
      pluginConfig: resolveOpenShellPluginConfig({
        command: "openshell",
        from: "openclaw",
      }),
    });

    const result = await manager.describeRuntime({
      entry: createOpenShellRuntimeEntryFixture("openclaw-session-1234", "custom-source"),
      config: {
        plugins: {
          entries: {
            openshell: {
              enabled: true,
              config: {
                command: "openshell",
                from: "custom-source",
              },
            },
          },
        },
      },
    });

    expect(result).toEqual({
      running: true,
      actualConfigLabel: "custom-source",
      configLabelMatch: true,
    });
    const expectedConfig = resolveOpenShellPluginConfig({
      command: "openshell",
      from: "custom-source",
    });
    expect(cliMocks.runOpenShellCli).toHaveBeenCalledWith({
      context: {
        sandboxName: "openclaw-session-1234",
        config: expectedConfig,
      },
      args: ["sandbox", "get", "openclaw-session-1234", "--output", "json"],
    });
  });

  it("does not report a provisioning OpenShell runtime as running", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput("Provisioning"),
      stderr: "",
    });
    const manager = createOpenShellSandboxBackendManager({
      pluginConfig: resolveOpenShellPluginConfig({ command: "openshell" }),
    });

    await expect(
      manager.describeRuntime({
        entry: createOpenShellRuntimeEntryFixture("openclaw-session-1234"),
        config: {},
      }),
    ).resolves.toMatchObject({ running: false });
  });

  it("removes runtimes using the current OpenShell control-plane configuration", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: "",
      stderr: "",
    });

    const manager = createOpenShellSandboxBackendManager({
      pluginConfig: resolveOpenShellPluginConfig({
        command: "/usr/local/bin/openshell",
        gateway: "lab",
      }),
    });

    await manager.removeRuntime({
      entry: createOpenShellRuntimeEntryFixture("openclaw-session-5678"),
      config: {},
    });

    const expectedConfig = resolveOpenShellPluginConfig({
      command: "/usr/local/bin/openshell",
      gateway: "lab",
    });
    expect(cliMocks.runOpenShellCli).toHaveBeenCalledWith({
      context: {
        sandboxName: "openclaw-session-5678",
        config: expectedConfig,
      },
      args: ["sandbox", "delete", "openclaw-session-5678"],
    });

    await manager.removeRuntime({
      entry: createOpenShellRuntimeEntryFixture("openclaw-session-5678"),
      config: {
        plugins: {
          entries: {
            openshell: {
              enabled: true,
              config: {
                command: "/opt/openshell/bin/openshell",
                gateway: "research",
                workspace: "team-1",
              },
            },
          },
        },
      },
    });

    expect(cliMocks.runOpenShellCli).toHaveBeenLastCalledWith({
      context: {
        sandboxName: "openclaw-session-5678",
        config: resolveOpenShellPluginConfig({
          command: "/opt/openshell/bin/openshell",
          gateway: "research",
          workspace: "team-1",
        }),
      },
      args: ["sandbox", "delete", "openclaw-session-5678"],
    });
  });

  it.each([
    ["gateway unavailable", "gateway unavailable"],
    ["", "openshell sandbox delete failed"],
  ])("preserves deletion failures for sandbox lifecycle owners: %s", async (stderr, expected) => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 1,
      stdout: "",
      stderr,
    });

    const manager = createOpenShellSandboxBackendManager({
      pluginConfig: resolveOpenShellPluginConfig({ command: "openshell" }),
    });

    await expect(
      manager.removeRuntime({
        entry: createOpenShellRuntimeEntryFixture("openclaw-session-5678"),
        config: {},
      }),
    ).rejects.toThrow(expected);
  });

  it("rejects malformed exec commands before opening an OpenShell SSH session", async () => {
    const backend = await createOpenShellBackendFixture({
      workspaceDir: "/tmp/workspace",
      mode: "mirror",
    });

    await expect(
      backend.buildExecSpec({
        command: "workflow install <name>",
        env: {},
        usePty: false,
      }),
    ).rejects.toThrow(/unresolved placeholder token <name>/);
    expect(cliMocks.runOpenShellCli).not.toHaveBeenCalled();
  });

  it.each(["remote", "mirror"] as const)(
    "rejects invalid exec environment before SSH staging and releases the %s session",
    async (mode) => {
      await using workspace = await createOpenShellTestWorkspace("env-workspace");
      await using remote = await createOpenShellTestWorkspace("env-remote");
      await using agentRemote = await createOpenShellTestWorkspace("env-agent");
      sandboxMocks.remoteRoot = remote.dir;
      sandboxMocks.remoteAgentRoot = agentRemote.dir;
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const sshCommand = await makeExecutable({
        name: "ssh-refuse",
        script: ["#!/bin/sh", `printf 'unexpected launch\\n' >> "__LOG__"`, "exit 91"].join("\n"),
      });
      const logPath = expectDefined(process.env.OPEN_SHELL_CLI_TEST_LOG, "SSH launch record");
      await fs.writeFile(logPath, "not launched\n", "utf8");
      const session = {
        command: sshCommand,
        configPath: path.join(workspace.dir, "ssh-config"),
        host: "openshell-test",
      };
      cliMocks.createOpenShellSshSession.mockResolvedValue(session);
      const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/sandbox")>(
        "openclaw/plugin-sdk/sandbox",
      );
      let disposalCallsAtPrepare = 0;
      sandboxMocks.prepareSshSandboxExec.mockImplementationOnce(async (params) => {
        disposalCallsAtPrepare = sandboxMocks.disposeSshSandboxSession.mock.calls.length;
        return await actual.prepareSshSandboxExec(params);
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        mode,
      });
      const rejection = await backend
        .buildExecSpec({
          command: "true",
          env: { "INVALID-NAME": "fixture" },
          usePty: false,
        })
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(Error);
      await expect(fs.readFile(logPath, "utf8")).resolves.toBe("not launched\n");
      expect(sandboxMocks.disposeSshSandboxSession).toHaveBeenCalledTimes(
        disposalCallsAtPrepare + 1,
      );
      expect(sandboxMocks.disposeSshSandboxSession).toHaveBeenLastCalledWith(session);

      const valid = await backend.buildExecSpec({
        command: "true",
        env: { VALID_NAME: "fixture" },
        usePty: false,
      });
      await backend.finalizeExec?.({
        status: "completed",
        exitCode: 0,
        timedOut: false,
        token: valid.finalizeToken,
      });
      expect(sandboxMocks.cleanupPreparedExec).toHaveBeenCalledOnce();
      await expect(fs.readFile(logPath, "utf8")).resolves.toBe("not launched\n");
      expect(String(rejection)).toContain("Invalid sandbox environment variable name");
    },
  );

  it("stages exec environment outside SSH argv and cleans completed execs before session disposal", async () => {
    const sentinel = "synthetic-openshell-env-value";
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    sandboxMocks.runSshSandboxCommand.mockResolvedValueOnce({
      stdout: Buffer.from("1\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: "/tmp/openclaw-synthetic-workspace",
      mode: "remote",
    });

    const execSpec = await backend.buildExecSpec({
      command: "printenv SYNTHETIC_VALUE",
      workdir: "/sandbox",
      env: { SYNTHETIC_VALUE: sentinel },
      usePty: true,
    });

    expect(sandboxMocks.prepareSshSandboxExec).toHaveBeenCalledWith({
      session: expect.objectContaining({ host: "openshell-test" }),
      remoteCommand: expect.stringContaining("printenv SYNTHETIC_VALUE"),
      env: { SYNTHETIC_VALUE: sentinel },
      tty: true,
    });
    expect(execSpec.argv.join(" ")).not.toContain(sentinel);
    expect(execSpec.argv).toContain("-tt");
    expect(execSpec.argv.join(" ")).not.toContain("SetEnv");
    expect(execSpec.stdinMode).toBe("pipe-open");

    sandboxMocks.disposeSshSandboxSession.mockClear();
    await backend.finalizeExec?.({
      status: "completed",
      exitCode: 0,
      timedOut: false,
      token: execSpec.finalizeToken,
    });

    expect(sandboxMocks.cleanupPreparedExec).toHaveBeenCalledOnce();
    expect(sandboxMocks.disposeSshSandboxSession).toHaveBeenCalledWith(
      expect.objectContaining({ host: "openshell-test" }),
    );
    expect(sandboxMocks.cleanupPreparedExec.mock.invocationCallOrder[0]).toBeLessThan(
      expectDefined(
        sandboxMocks.disposeSshSandboxSession.mock.invocationCallOrder[0],
        "OpenShell SSH session disposal invocation",
      ),
    );
  });

  it("disposes the OpenShell SSH session when secure exec staging fails", async () => {
    cliMocks.runOpenShellCli.mockResolvedValue({
      code: 0,
      stdout: trustedOpenShellRuntimeOutput(),
      stderr: "",
    });
    sandboxMocks.runSshSandboxCommand.mockResolvedValueOnce({
      stdout: Buffer.from("1\n"),
      stderr: Buffer.alloc(0),
      code: 0,
    });
    sandboxMocks.prepareSshSandboxExec.mockRejectedValueOnce(
      new Error("synthetic staging failure"),
    );
    const backend = await createOpenShellBackendFixture({
      workspaceDir: "/tmp/openclaw-synthetic-workspace",
      mode: "remote",
    });

    await expect(
      backend.buildExecSpec({
        command: "true",
        env: { SYNTHETIC_VALUE: "synthetic-openshell-env-value" },
        usePty: false,
      }),
    ).rejects.toThrow("synthetic staging failure");

    expect(sandboxMocks.disposeSshSandboxSession).toHaveBeenCalledTimes(2);
  });

  it("drops non-directory materialized sandbox skills from mirror downloads", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    const workspaceDir = workspace.dir;
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[0] === "sandbox" && args[1] === "download") {
        const tmpDir = expectDefined(args[4], "OpenShell download destination");
        await fs.writeFile(path.join(tmpDir, "from-remote.txt"), "remote", "utf8");
        await fs.mkdir(path.join(tmpDir, ".openclaw"), { recursive: true });
        await fs.writeFile(path.join(tmpDir, ".openclaw", "sandbox-skills"), "poison", "utf8");
      }
      return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
    });

    const backend = await createOpenShellBackendFixture({ workspaceDir, mode: "mirror" });

    await finalizeMirror(backend);

    await expect(fs.readFile(path.join(workspaceDir, "from-remote.txt"), "utf8")).resolves.toBe(
      "remote",
    );
    await expectPathMissing(path.join(workspaceDir, ".openclaw", "sandbox-skills"));
  });

  it.each(["file", "symlink"] as const)(
    "restores materialized skills on the next mirror exec after guest replacement with %s",
    async (replacement) => {
      await using workspace = await createOpenShellTestWorkspace("workspace");
      await using skills = await createOpenShellTestWorkspace("skills");
      await using remote = await createOpenShellTestWorkspace("remote");
      await using remoteAgent = await createOpenShellTestWorkspace("agent-remote");
      await using outside = await createOpenShellTestWorkspace("outside");
      await fs.writeFile(path.join(outside.dir, "sentinel"), "preserve");
      sandboxMocks.remoteRoot = remote.dir;
      sandboxMocks.remoteAgentRoot = remoteAgent.dir;
      await fs.writeFile(path.join(skills.dir, "SKILL.md"), "# Skill\n");
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
        if (args[0] === "sandbox" && args[1] === "download") {
          await fs.cp(remote.dir, expectDefined(args[4], "OpenShell download destination"), {
            recursive: true,
          });
        }
        return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: workspace.dir,
        skillsWorkspaceDir: skills.dir,
        mode: "mirror",
      });
      const execute = () => backend.buildExecSpec({ command: "true", env: {}, usePty: false });
      const finish = (token: unknown) =>
        backend.finalizeExec?.({ status: "completed", exitCode: 0, timedOut: false, token });
      const first = await execute();
      const materialized = path.join(remote.dir, ".openclaw", "sandbox-skills");
      await fs.rm(materialized, { recursive: true });
      if (replacement === "symlink") {
        await fs.symlink(outside.dir, materialized, "dir");
      } else {
        await fs.writeFile(materialized, "guest replacement");
      }
      await finish(first.finalizeToken);
      await expectPathMissing(path.join(workspace.dir, ".openclaw", "sandbox-skills"));
      const second = await execute();
      try {
        expect((await fs.lstat(materialized)).isDirectory()).toBe(true);
        expect(await fs.readFile(path.join(outside.dir, "sentinel"), "utf8")).toBe("preserve");
        expect(await fs.readdir(outside.dir)).toEqual(["sentinel"]);
      } finally {
        await finish(second.finalizeToken);
      }
    },
  );

  it("keeps a local shadow when the downloaded parent is a file", async () => {
    await using workspace = await createOpenShellTestWorkspace("workspace");
    const shadow = ".openclaw/sandbox-skills/user-note";
    await writeFiles(workspace.dir, { [shadow]: "host" });
    cliMocks.runOpenShellCli.mockImplementation(async ({ args }: { args: string[] }) => {
      if (args[1] === "download") {
        await writeFiles(expectDefined(args[4], "OpenShell download destination"), {
          ".openclaw": "poison",
          ordinary: "remote",
        });
      }
      return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
    });
    const backend = await createOpenShellBackendFixture({
      workspaceDir: workspace.dir,
      mode: "mirror",
    });
    await finalizeMirror(backend);
    await expectFiles(workspace.dir, { [shadow]: "host", ordinary: "remote" });
  });
});

const executableWorkspaces: TempWorkspace[] = [];

async function makeExecutable(params: { name: string; script: string }): Promise<string> {
  const workspace = await createOpenShellTestWorkspace("bin");
  executableWorkspaces.push(workspace);
  const dir = workspace.dir;
  const file = path.join(dir, params.name);
  const logPath = path.join(dir, "openshell.log");
  await fs.writeFile(file, params.script.replaceAll("__LOG__", logPath), { mode: 0o755 });
  await fs.chmod(file, 0o755);
  process.env.OPEN_SHELL_CLI_TEST_LOG = logPath;
  return file;
}

it.runIf(process.platform !== "win32")(
  "classifies the SSH config provider refusal at its source",
  async () => {
    const command = await makeExecutable({
      name: "provider-failure",
      script: "#!/bin/sh\necho 'expired access private.example' >&2\nexit 1\n",
    });
    await expect(
      createOpenShellSshSession({
        context: { sandboxName: "demo", config: resolveOpenShellPluginConfig({ command }) },
      }),
    ).rejects.toMatchObject({
      code: "SANDBOX_SSH_CONFIG_PROVIDER",
      message: "expired access private.example",
    });
  },
);
async function readOpenShellSshConfig(params: {
  configText: string;
  gatewayEndpoint: string;
  workspace?: string;
}): Promise<string> {
  const command = await makeExecutable({
    name: "openshell-ssh-config",
    script: [
      "#!/bin/sh",
      "cat <<'OPENCLAW_SSH_CONFIG'",
      params.configText,
      "OPENCLAW_SSH_CONFIG",
    ].join("\n"),
  });
  const session = await createOpenShellSshSession({
    context: {
      sandboxName: "demo",
      config: resolveOpenShellPluginConfig({
        command,
        gatewayEndpoint: params.gatewayEndpoint,
        workspace: params.workspace,
      }),
    },
  });
  try {
    return await fs.readFile(session.configPath, "utf8");
  } finally {
    await disposeSshSandboxSession(session);
  }
}

afterEach(async () => {
  await Promise.all(executableWorkspaces.splice(0).map((workspace) => workspace.cleanup()));
});

describe("openshell fs bridges", () => {
  beforeAll(installOpenShellBackendMocks);
  afterAll(uninstallOpenShellBackendMocks);
  beforeEach(resetOpenShellBackendMocks);

  it("rejects workspace container paths that escape the managed root", async () => {
    const filePath = "/sandbox/nested/../../outside.txt";
    await using workspace = await createOpenShellTestWorkspace("fs-path");
    const { bridge } = await createMirrorFsBridgeFixture(workspace.dir);

    expect(() => bridge.resolvePath({ filePath })).toThrow("Sandbox path escapes allowed mounts");
    await expect(bridge.readDirectory({ filePath })).rejects.toThrow(
      "Sandbox path escapes allowed mounts",
    );
  });

  it("rejects agent container paths that escape the managed root", async () => {
    await using workspace = await createOpenShellTestWorkspace("fs-path");
    await using agentWorkspace = await createOpenShellTestWorkspace("fs-agent");
    const sandbox = createSandboxTestContext({
      overrides: {
        backendId: "openshell",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: agentWorkspace.dir,
        workspaceAccess: "rw",
        containerWorkdir: "/sandbox",
      },
    });
    const { OpenShellFsBridge } = await import("./fs-bridge.js");
    const bridge = new OpenShellFsBridge(sandbox, createMirrorBackendMock());

    expect(() => bridge.resolvePath({ filePath: "/agent/../outside.txt" })).toThrow(
      "Sandbox path escapes allowed mounts",
    );
  });

  it.each(["remote", "mirror"] as const)(
    "keeps the factory backend as the canonical owner of the %s filesystem bridge",
    async (mode) => {
      await using workspace = await createOpenShellTestWorkspace("fs-owner");
      const workspaceDir = workspace.dir;
      sandboxMocks.remoteRoot = workspaceDir;
      sandboxMocks.remoteAgentRoot = workspaceDir;
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({ workspaceDir, mode });
      const sandbox = createSandboxTestContext({
        overrides: {
          backendId: "openshell",
          workspaceDir,
          agentWorkspaceDir: workspaceDir,
          containerWorkdir: "/sandbox",
        },
      });
      const bridge = backend.createFsBridge?.({ sandbox });
      if (!bridge) {
        throw new Error("Expected an OpenShell filesystem bridge");
      }
      expect(bridge.pathMappings).toContainEqual({
        hostRoot: path.resolve(workspaceDir),
        containerRoot: "/sandbox",
      });
      expect(bridge.resolvePath({ filePath: "owner.txt" })).toEqual({
        ...(mode === "mirror" ? { hostPath: path.join(workspaceDir, "owner.txt") } : {}),
        relativePath: "owner.txt",
        containerPath: "/sandbox/owner.txt",
      });

      if (mode === "remote") {
        const runRemoteShellScript = vi.spyOn(backend, "runRemoteShellScript").mockResolvedValue({
          stdout: Buffer.from("0\n"),
          stderr: Buffer.alloc(0),
          code: 0,
        });
        await expect(bridge.stat({ filePath: "owner.txt" })).resolves.toBeNull();
        expect(runRemoteShellScript).toHaveBeenCalledOnce();
        return;
      }

      let uploadedText: string | undefined;
      cliMocks.runOpenShellCli.mockImplementation(async ({ args }) => {
        if (args[1] === "upload" && args.at(-1) === "/sandbox/owner.txt") {
          uploadedText = await fs.readFile(args.at(-2)!, "utf8");
        }
        return { code: 0, stdout: trustedOpenShellRuntimeOutput(), stderr: "" };
      });
      await bridge.writeFile({ filePath: "owner.txt", data: "owner" });
      await expect(fs.readFile(path.join(workspaceDir, "owner.txt"), "utf8")).resolves.toBe(
        "owner",
      );
      expect(cliMocks.runOpenShellCli).toHaveBeenLastCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({ sandboxName: backend.runtimeId }),
          args: [
            "sandbox",
            "upload",
            "--no-git-ignore",
            backend.runtimeId,
            expect.stringMatching(/\/openclaw-openshell-upload-[^/]+\/owner\.txt$/),
            "/sandbox/owner.txt",
          ],
        }),
      );
      expect(uploadedText).toBe("owner");
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves remote mirror mutation boundaries through the guest filesystem",
    async () => {
      await using stateWorkspace = await createOpenShellTestWorkspace("remote-pin");
      const stateDir = stateWorkspace.dir;
      const remoteRoot = path.join(stateDir, "sandbox");
      const remoteAgentRoot = path.join(stateDir, "agent");
      const hostRoot = path.join(stateDir, "host");
      const outsideDir = path.join(stateDir, "outside");
      await fs.mkdir(remoteRoot, { recursive: true });
      await fs.mkdir(remoteAgentRoot, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.mkdir(hostRoot, { recursive: true });
      await fs.mkdir(path.join(hostRoot, "alias"), { recursive: true });
      await fs.writeFile(path.join(hostRoot, "source.txt"), "payload", "utf8");
      await fs.writeFile(path.join(remoteRoot, "source.txt"), "payload", "utf8");
      await fs.symlink(outsideDir, path.join(remoteRoot, "alias"));
      sandboxMocks.remoteRoot = remoteRoot;
      sandboxMocks.remoteAgentRoot = remoteAgentRoot;
      cliMocks.runOpenShellCli.mockResolvedValue({
        code: 0,
        stdout: trustedOpenShellRuntimeOutput(),
        stderr: "",
      });
      const backend = await createOpenShellBackendFixture({
        workspaceDir: hostRoot,
        mode: "mirror",
      });
      const bridge = backend.createFsBridge?.({
        sandbox: createSandboxTestContext({
          overrides: {
            backendId: "openshell",
            workspaceDir: hostRoot,
            agentWorkspaceDir: hostRoot,
            containerWorkdir: "/sandbox",
            backend,
          },
        }),
      });
      if (!bridge) {
        throw new Error("Expected OpenShell mirror filesystem bridge");
      }

      await expect(bridge.mkdirp({ filePath: "/sandbox/safe/nested" })).resolves.toBeUndefined();
      await expect(fs.stat(path.join(remoteRoot, "safe", "nested"))).resolves.toBeDefined();

      await expect(bridge.mkdirp({ filePath: "/sandbox/..cache/file" })).resolves.toBeUndefined();
      await expect(fs.stat(path.join(remoteRoot, "..cache", "file"))).resolves.toBeDefined();

      await expect(bridge.mkdirp({ filePath: "/sandbox/alias/escaped" })).rejects.toThrow();
      await expectPathMissing(path.join(outsideDir, "escaped"));

      await expect(
        bridge.rename({ from: "/sandbox/source.txt", to: "/sandbox/alias/escaped.txt" }),
      ).rejects.toThrow();
      await expect(fs.readFile(path.join(remoteRoot, "source.txt"), "utf8")).resolves.toBe(
        "payload",
      );
      await expectPathMissing(path.join(outsideDir, "escaped.txt"));

      await fs.writeFile(path.join(remoteRoot, "victim.txt"), "delete me", "utf8");
      await expect(
        bridge.remove({ filePath: "/sandbox/alias/victim.txt", recursive: false }),
      ).rejects.toThrow();
      for (const recursive of [false, true]) {
        await expect(
          bridge.remove({ filePath: "/sandbox/missing-parent/victim.txt", recursive, force: true }),
        ).resolves.toBeUndefined();
        await expect(
          bridge.remove({
            filePath: "/sandbox/missing-parent/victim.txt",
            recursive,
            force: false,
          }),
        ).rejects.toThrow();
      }
      await expect(
        bridge.remove({ filePath: "/sandbox/alias/victim.txt", recursive: false, force: true }),
      ).rejects.toThrow();
      await expect(fs.readFile(path.join(remoteRoot, "victim.txt"), "utf8")).resolves.toBe(
        "delete me",
      );
      await expectPathMissing(path.join(outsideDir, "victim.txt"));

      await fs.symlink(outsideDir, path.join(remoteRoot, "rename-link"));
      await fs.mkdir(path.join(remoteRoot, "rename-directory"));
      for (const target of ["rename-link", "rename-directory"]) {
        await expect(bridge.rename({ from: "source.txt", to: target })).rejects.toThrow(
          "unsafe remote rename target",
        );
      }
      await expect(fs.readlink(path.join(remoteRoot, "rename-link"))).resolves.toBe(outsideDir);
      await expect(fs.readdir(path.join(remoteRoot, "rename-directory"))).resolves.toEqual([]);
      await expect(fs.readFile(path.join(hostRoot, "source.txt"), "utf8")).resolves.toBe("payload");
      const renamed = "nested/renamed 'file'.txt";
      await bridge.rename({ from: "source.txt", to: renamed });
      for (const rootDir of [hostRoot, remoteRoot]) {
        await expectPathMissing(path.join(rootDir, "source.txt"));
        await expect(fs.readFile(path.join(rootDir, renamed), "utf8")).resolves.toBe("payload");
      }

      const outsideTarget = path.join(outsideDir, "target.txt");
      await fs.writeFile(outsideTarget, "outside");
      for (const recursive of [false, true]) {
        for (const rootDir of [hostRoot, remoteRoot]) {
          await fs.symlink(outsideTarget, path.join(rootDir, "link.txt"));
        }
        await bridge.remove({ filePath: "link.txt", recursive, force: false });
        await expect(fs.lstat(path.join(remoteRoot, "link.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("outside");
      await fs.writeFile(path.join(hostRoot, "missing-remotely.txt"), "local");
      await bridge.remove({ filePath: "missing-remotely.txt", force: false });
      await expectPathMissing(path.join(hostRoot, "missing-remotely.txt"));

      await fs.rm(remoteRoot, { recursive: true });
      await bridge.remove({ filePath: "missing-root/file.txt", force: true });
      await expectPathMissing(remoteRoot);
      await bridge.mkdirp({ filePath: "recreated" });
      await expect(fs.readdir(remoteRoot)).resolves.toEqual(["recreated"]);
      await fs.rm(remoteRoot, { recursive: true });
      await fs.symlink(outsideDir, remoteRoot);
      sandboxMocks.remoteRoot = `${remoteRoot}/`;
      await expect(bridge.mkdirp({ filePath: "escaped" })).rejects.toThrow("unsafe remote root");
      await expect(fs.readdir(outsideDir)).resolves.toEqual(["target.txt"]);
    },
  );
});
