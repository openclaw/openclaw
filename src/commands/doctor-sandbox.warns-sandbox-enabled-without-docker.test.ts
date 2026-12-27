import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { DEFAULT_SANDBOX_IMAGE } from "../agents/sandbox/constants.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import type { OpenClawConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectNoCalls } from "../test-utils/mock-call-assertions.js";
import { createCommandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import { withMockedPlatform as onPlatform } from "../test-utils/vitest-spies.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { resolveDoctorRepairMode } from "./doctor-repair-mode.js";

const runExec = vi.fn();
const runCommandWithTimeout = vi.fn<typeof import("../process/exec.js").runCommandWithTimeout>();
const note = vi.fn();
const noteCommandBlock = vi.fn();
const validateSandboxContainerEngineTarget = vi.fn();
const resolveCodexHealthApi = vi.fn();
const probeCodexWorkspaceWriteSandbox = vi.fn();
const codexSandboxCommand = `codex sandbox -c 'sandbox_mode="workspace-write"' -c sandbox_workspace_write.network_access=false -- true`;

// mock-isolation: Doctor receives a synthetic health API without loading bundled runtimes.
vi.mock("../flows/bundled-health-checks.js", () => ({ resolveCodexHealthApi }));

// mock-isolation: Sandbox probes must not launch commands on the test host.
vi.mock("../process/exec.js", () => ({ runExec, runCommandWithTimeout }));

// mock-isolation: Synthetic engine descriptors keep probes independent of installed containers.
vi.mock("../agents/sandbox/docker.js", () => ({
  DOCKER_SANDBOX_ENGINE: { id: "docker", command: "docker", displayName: "Docker" },
  PODMAN_SANDBOX_ENGINE: { id: "podman", command: "podman", displayName: "Podman" },
  validateSandboxContainerEngineTarget,
}));

// mock-isolation: Capture Doctor notices without writing to the real terminal.
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note, noteCommandBlock }));

// mock-isolation: Image health fixtures exclude agent-directory registration and filesystem observers.
vi.mock("../agents/agent-scope-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope-config.js")>()),
  listAgentEntriesWithSource: () => [],
}));

const {
  checkSandboxImageRepairPending,
  maybeRepairSandboxImages,
  noteCodexBwrapNamespaceWarnings,
} = await import("./doctor-sandbox.js");

describe("sandbox health", () => {
  const mockRuntime: RuntimeEnv = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

  const mockPrompter: DoctorPrompter = {
    confirmRuntimeRepair: vi.fn().mockResolvedValue(false),
  } as unknown as DoctorPrompter;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(mockPrompter.confirmRuntimeRepair).mockResolvedValue(false);
    runExec.mockResolvedValue({ stdout: "", stderr: "" });
    validateSandboxContainerEngineTarget.mockResolvedValue(undefined);
    resolveCodexHealthApi.mockReturnValue({
      status: "available",
      api: { probeCodexWorkspaceWriteSandbox },
    });
    probeCodexWorkspaceWriteSandbox.mockResolvedValue({
      status: "ok",
      command: codexSandboxCommand,
    });
  });

  function createSandboxConfig(mode: "off" | "all" | "non-main", network?: string): OpenClawConfig {
    return {
      agents: { defaults: { sandbox: { mode, ...(network ? { docker: { network } } : {}) } } },
    };
  }
  const probeOnLinux = (cfg = createSandboxConfig("all")) =>
    onPlatform("linux", () => noteCodexBwrapNamespaceWarnings(cfg));
  const expectNoCodexProbe = () => {
    expectNoCalls(resolveCodexHealthApi, probeCodexWorkspaceWriteSandbox);
  };
  const expectNote = (message: string) =>
    expect(note).toHaveBeenCalledWith(expect.stringContaining(message), "Sandbox");

  const defaultCliEnv = { OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined };

  it.each(["non-main", "off"] as const)(
    "reports unavailable Docker with sandbox mode %s",
    async (mode) => {
      runExec.mockRejectedValue(new Error("Docker not installed"));
      await withEnvAsync(defaultCliEnv, () =>
        maybeRepairSandboxImages(createSandboxConfig(mode), mockRuntime, mockPrompter),
      );
      if (mode === "off") {
        expect(note).not.toHaveBeenCalled();
      } else {
        expectNote('mode: "non-main") but Docker is not available');
        expectNote("- Disable sandbox mode: openclaw config set agents.defaults.sandbox.mode off");
      }
    },
  );

  it.each([
    [{ OPENCLAW_PROFILE: "work" }, "--profile work"],
    [{ OPENCLAW_PROFILE: "default" }, "--profile default"],
    [{ OPENCLAW_PROFILE: "dev" }, "--profile dev"],
    [{ OPENCLAW_CONTAINER_HINT: "demo" }, "--container demo"],
  ])("targets the active CLI context in the sandbox disable hint for %j", async (env, flags) => {
    runExec.mockRejectedValue(new Error("Docker not installed"));
    await withEnvAsync({ ...defaultCliEnv, ...env }, () =>
      maybeRepairSandboxImages(createSandboxConfig("all"), mockRuntime, mockPrompter),
    );
    expectNote(
      `- Disable sandbox mode: openclaw ${flags} config set agents.defaults.sandbox.mode off`,
    );
  });

  it("follows an agent's own sandbox mode when the defaults leave it off (#201988)", async () => {
    const cfg: OpenClawConfig = {
      agents: { entries: { work: { sandbox: { mode: "all" } } } },
    };
    runExec.mockRejectedValue(new Error("Docker not installed"));
    await maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter);
    expectNote('mode: "all" for agent "work") but Docker is not available');
    expectNote('set sandbox.mode to off for agent "work"');

    vi.clearAllMocks();
    runExec.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === "image") {
        throw Object.assign(new Error("missing image"), { stderr: "No such image" });
      }
      return { stdout: "", stderr: "" };
    });
    await expect(checkSandboxImageRepairPending(cfg)).resolves.toBe("work");
  });

  it("names an agent's enabled mode before a role requirement and checks each image once", async () => {
    const roleRequired = {
      roles: {
        definitions: {
          guest: { sessions: { others: "view" }, agents: "*", scopes: [], sandbox: "required" },
        },
      },
    } as NonNullable<OpenClawConfig["gateway"]>;
    const cfg: OpenClawConfig = {
      gateway: roleRequired,
      agents: {
        defaults: { sandbox: { mode: "all" } },
        entries: { web: { sandbox: { mode: "all", browser: { enabled: true } } } },
      },
    };
    runExec.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === "image") {
        throw Object.assign(new Error("missing image"), { stderr: "No such image" });
      }
      return { stdout: "", stderr: "" };
    });
    await maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter);
    const prompts = vi
      .mocked(mockPrompter.confirmRuntimeRepair)
      .mock.calls.map(([prompt]) => (prompt as { message: string }).message);
    expect(prompts).toEqual(["Build base sandbox image now?", "Build browser sandbox image now?"]);

    vi.clearAllMocks();
    runExec.mockRejectedValue(new Error("Docker not installed"));
    await maybeRepairSandboxImages(
      {
        gateway: roleRequired,
        agents: { entries: { work: { sandbox: { mode: "all" } } } },
      },
      mockRuntime,
      mockPrompter,
    );
    expectNote('mode: "all" for agent "work") but Docker is not available');
  });

  it("reports sandbox settings the runtime rejects instead of failing Doctor", async () => {
    const cfg = {
      agents: { defaults: { sandbox: { ssh: { workspaceRoot: "relative/root" } } } },
    } as OpenClawConfig;
    await expect(maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter)).resolves.toEqual([
      expect.stringContaining("Doctor could not resolve these sandbox settings"),
    ]);
  });

  it("checks and offers to build the image when only a gateway role requires a sandbox", async () => {
    const cfg: OpenClawConfig = {
      gateway: {
        roles: {
          definitions: {
            guest: { sessions: { others: "view" }, agents: "*", scopes: [], sandbox: "required" },
          },
        },
      },
    };
    runExec.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === "image") {
        throw Object.assign(new Error("missing image"), { stderr: "No such image" });
      }
      return { stdout: "", stderr: "" };
    });
    const warnings = await maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter);
    expect(warnings).toEqual([
      expect.stringContaining(`Sandbox base image missing: ${DEFAULT_SANDBOX_IMAGE}`),
    ]);
    expect(mockPrompter.confirmRuntimeRepair).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Build base sandbox image now?" }),
    );

    vi.clearAllMocks();
    runExec.mockRejectedValue(new Error("Docker not installed"));
    await maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter);
    expectNote("A gateway role requires a sandbox but Docker is not available");
    expectNote("gateway.roles.definitions.<role>.sandbox to inherit");

    resolveCodexHealthApi.mockReturnValue({ status: "not-configured" });
    await probeOnLinux(cfg);
    expect(probeCodexWorkspaceWriteSandbox).not.toHaveBeenCalled();
  });

  it("has image work only when a configured image with a bundled build script is missing", async () => {
    const missing = (image?: string) =>
      runExec.mockImplementation(async (_command: string, args: string[]) => {
        if (args[0] === "image" && args[2] === image) {
          throw Object.assign(new Error("missing image"), { stderr: "No such image" });
        }
        return { stdout: "", stderr: "" };
      });
    const cfg = createSandboxConfig("all");
    missing(DEFAULT_SANDBOX_IMAGE);
    await expect(checkSandboxImageRepairPending(cfg)).resolves.toBe("work");
    missing();
    await expect(checkSandboxImageRepairPending(cfg)).resolves.toBe("none");
    const custom = createSandboxConfig("all");
    custom.agents!.defaults!.sandbox!.docker = { image: "example/custom:1" };
    missing("example/custom:1");
    await expect(checkSandboxImageRepairPending(custom)).resolves.toBe("none");
    runExec.mockRejectedValue(new Error("Docker not installed"));
    await expect(checkSandboxImageRepairPending(cfg)).resolves.toBe("none");
    await expect(checkSandboxImageRepairPending(createSandboxConfig("off"))).resolves.toBe("none");
    expectNoCalls(runCommandWithTimeout, note);
  });

  it("validates the explicit Podman target before checking images", async () => {
    const cfg = createSandboxConfig("all");
    cfg.agents!.defaults!.sandbox!.backend = "podman";
    validateSandboxContainerEngineTarget.mockRejectedValue(
      Object.assign(new Error("unsupported remote Podman connection"), { code: "INVALID_CONFIG" }),
    );

    await expect(maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter)).rejects.toThrow(
      "unsupported remote Podman connection",
    );

    expect(runExec).toHaveBeenCalledWith("podman", ["info"], { timeoutMs: 5_000 });
    expect(validateSandboxContainerEngineTarget).toHaveBeenCalledWith({
      id: "podman",
      command: "podman",
      displayName: "Podman",
    });
  });

  it("repairs sandbox images without running Codex namespace diagnostics", async () => {
    await onPlatform("linux", async () => {
      await maybeRepairSandboxImages(createSandboxConfig("all"), mockRuntime, mockPrompter);
    });
    expect(runExec).toHaveBeenCalledWith("docker", ["image", "inspect", DEFAULT_SANDBOX_IMAGE], {
      timeoutMs: 5_000,
    });
    expect(runExec.mock.calls.some(([command]) => command === "unshare")).toBe(false);
    expectNoCodexProbe();
  });

  it("returns a nonblocking update warning when only the previous default image exists", async () => {
    runExec.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === "image" && args[2] !== "openclaw-sandbox:bookworm-slim") {
        throw Object.assign(new Error("missing image"), { stderr: "No such image" });
      }
      return { stdout: "", stderr: "" };
    });
    const warnings = await withEnvAsync(defaultCliEnv, () =>
      maybeRepairSandboxImages(createSandboxConfig("non-main"), mockRuntime, mockPrompter),
    );
    expect(warnings).toEqual([
      expect.stringContaining(`Sandbox base image missing: ${DEFAULT_SANDBOX_IMAGE}`),
    ]);
    expect(warnings?.[0]).toContain("openclaw doctor --fix");
    expect(warnings?.[0]).toContain("Sandboxed turns will fail");
    expect(runCommandWithTimeout).not.toHaveBeenCalled();
    expect(mockRuntime.exit).not.toHaveBeenCalled();
  });

  it.each([
    ["unavailable engine", "linux", createSandboxConfig("all"), false],
    ["non-Linux host", "darwin", createSandboxConfig("all"), true],
    ["disabled sandbox", "linux", createSandboxConfig("off"), true],
    ["unconfigured sandbox", "linux", {}, true],
    [
      "non-container backend",
      "linux",
      { agents: { defaults: { sandbox: { mode: "all", backend: "ssh" } } } },
      true,
    ],
  ] as const)("skips Codex diagnostics for %s", async (_name, platform, cfg, engine) => {
    if (!engine) {
      runExec.mockRejectedValue(new Error("Docker not installed"));
    }
    resolveCodexHealthApi.mockReturnValue({ status: "not-configured" });
    await onPlatform(platform, () => noteCodexBwrapNamespaceWarnings(cfg));
    expect(runExec.mock.calls.some(([command]) => command === "unshare")).toBe(false);
    expectNoCalls(probeCodexWorkspaceWriteSandbox, note);
  });

  it.each([
    ["Ubuntu 24.04", "24.04", "1", true],
    ["another release", "26.04", "1", false],
    ["unrestricted Ubuntu", "24.04", "0", false],
  ] as const)(
    "diagnoses local Codex without Docker on %s",
    async (_label, osRelease, restriction, showRepair) => {
      const denial = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
      const probeLocalCodexWorkspaceWriteSandbox = vi.fn().mockResolvedValue({
        status: "denied",
        command: codexSandboxCommand,
        denial,
      });
      resolveCodexHealthApi.mockReturnValue({
        status: "available",
        api: { probeLocalCodexWorkspaceWriteSandbox },
      });
      const hostRead = vi.spyOn(fs.promises, "readFile").mockImplementation(async (file) => {
        if (file === "/etc/os-release") {
          return ["ID=ubuntu", `VERSION_ID="${osRelease}"`].join("\n");
        }
        if (file === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns") {
          return restriction;
        }
        throw new Error("Unexpected host file in the namespace check");
      });
      try {
        const cfg: OpenClawConfig = {
          agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
          plugins: {
            entries: { codex: { enabled: true, config: { appServer: { mode: "guardian" } } } },
          },
        };
        await probeOnLinux(cfg);
        expect(probeLocalCodexWorkspaceWriteSandbox).toHaveBeenCalledOnce();
        expectNote(denial);
        expect(noteCommandBlock).toHaveBeenCalledTimes(showRepair ? 1 : 0);
        expectNoCalls(runExec, runCommandWithTimeout);
      } finally {
        hostRead.mockRestore();
      }
    },
  );

  it.each([
    ["docker", "denied", "denied"],
    ["podman", "ok", "denied"],
    ["docker", "denied", "skipped"],
    ["podman", "unshare denied", "denied"],
    ["docker", "denied", "older plugin"],
  ] as const)(
    "keeps mixed %s (%s) and local Codex (%s) findings independent",
    async (backend, containerResult, localResult) => {
      const cfg: OpenClawConfig = {
        agents: {
          entries: {
            isolated: { sandbox: { mode: "all", backend, docker: { network: "none" } } },
            local: { sandbox: { mode: "off" } },
          },
        },
      };
      const denied = (command: string) => ({
        status: "denied",
        command,
        denial: "bwrap: setting up uid map: Permission denied",
      });
      const local = vi
        .fn()
        .mockResolvedValue(
          localResult === "denied"
            ? denied("local-codex sandbox")
            : { status: "skipped", reason: "No local workspace-write agent." },
        );
      resolveCodexHealthApi.mockReturnValue({
        status: "available",
        api: {
          probeCodexWorkspaceWriteSandbox,
          ...(localResult !== "older plugin" && { probeLocalCodexWorkspaceWriteSandbox: local }),
        },
      });
      probeCodexWorkspaceWriteSandbox.mockResolvedValue(
        containerResult === "denied"
          ? denied("container-check sandbox")
          : { status: "ok", command: "container-check sandbox" },
      );
      const unshareDenied = containerResult === "unshare denied";
      if (unshareDenied) {
        runExec.mockImplementation(async (command: string) => {
          if (command === "unshare") {
            throw new Error("user namespace denied");
          }
          return { stdout: "", stderr: "" };
        });
      }
      const hostRead = vi
        .spyOn(fs.promises, "readFile")
        .mockImplementation(async (file) =>
          file === "/etc/os-release" ? 'ID=ubuntu\nVERSION_ID="24.04"' : "1",
        );
      const tty = createCliTtyMock();
      tty.set(true);
      try {
        const prompter = {
          repairMode: resolveDoctorRepairMode({}, {}),
          confirmRuntimeRepair: mockPrompter.confirmRuntimeRepair,
        };
        await onPlatform("linux", () => noteCodexBwrapNamespaceWarnings(cfg, {}, prompter));
        expect(prompter.confirmRuntimeRepair).toHaveBeenCalledTimes(
          localResult === "denied" ? 1 : 0,
        );
        const warnings = note.mock.calls.map(([message]) => String(message));
        const container = warnings.find((message) => message.includes("sandbox mode is enabled"));
        expect(Boolean(container)).toBe(containerResult !== "ok");
        if (container) {
          expect(container).toContain(
            unshareDenied ? "user namespace denied" : "container-check sandbox",
          );
          expect(container).not.toContain("packaged Bubblewrap");
        }
        const repair = warnings.find((message) => message.includes("its local workspace-write"));
        expect(Boolean(repair)).toBe(localResult === "denied");
        if (repair) {
          expect(repair).toContain("local-codex sandbox");
          expect(repair).toContain("packaged Bubblewrap");
        }
        expect(noteCommandBlock).toHaveBeenCalledTimes(localResult === "denied" ? 1 : 0);
        if (localResult === "older plugin") {
          expectNote("Update the Codex plugin to check its local agents");
        } else {
          expect(local).toHaveBeenCalledExactlyOnceWith({
            cfg,
            env: undefined,
            localAgentIds: ["local"],
            sessionAgentIds: ["isolated", "local"],
            hasLocalSession: expect.any(Function),
          });
        }
        expect(probeCodexWorkspaceWriteSandbox).toHaveBeenCalledTimes(unshareDenied ? 0 : 1);
        expect(runExec.mock.calls.filter(([command]) => command === "unshare")).toHaveLength(1);
        expect(resolveCodexHealthApi).toHaveBeenCalledOnce();
      } finally {
        tty.restore();
        hostRead.mockRestore();
      }
    },
  );

  const guestRole = {
    roles: {
      definitions: {
        guest: { sessions: { others: "view" }, agents: "*", scopes: [], sandbox: "required" },
      },
    },
  } as NonNullable<OpenClawConfig["gateway"]>;
  const agentOn = (network: string) => ({ sandbox: { mode: "all" as const, docker: { network } } });
  it.each([
    [
      "an agent with egress over defaults without it",
      {
        defaults: { sandbox: { docker: { network: "none" } } },
        entries: { work: agentOn("bridge") },
      },
      undefined,
      false,
    ],
    [
      "an agent without egress over defaults with it",
      {
        defaults: { sandbox: { docker: { network: "bridge" } } },
        entries: { work: agentOn("none") },
      },
      undefined,
      true,
    ],
    [
      "any sandbox without egress among sandboxes with it",
      {
        defaults: { sandbox: { mode: "all", docker: { network: "bridge" } } },
        entries: { main: {}, work: agentOn("none") },
      },
      undefined,
      true,
    ],
    [
      "a role-required sandbox without egress",
      {
        defaults: { sandbox: { docker: { network: "bridge" } } },
        entries: { work: agentOn("bridge"), other: { sandbox: { docker: { network: "none" } } } },
      },
      guestRole,
      true,
    ],
  ] as const)(
    "probes the network namespace from each sandbox's resolved network: %s",
    async (_name, agents, gateway, probed) => {
      await probeOnLinux({ agents, gateway } as OpenClawConfig);
      expect(probeCodexWorkspaceWriteSandbox.mock.calls.length > 0).toBe(probed);
    },
  );

  it.each([
    ["unshare", "user", "unshare: write failed /proc/self/uid_map: Operation not permitted"],
    ["Codex", "network", "bwrap: loopback: Failed RTM_NEWADDR: No child processes"],
    ["Codex", "user", "bwrap: setting up uid map: Permission denied"],
  ] as const)("reports %s %s namespace failures", async (stage, kind, denial) => {
    if (stage === "unshare") {
      runExec.mockImplementation(async (command: string) => {
        if (command === "unshare") {
          throw Object.assign(new Error("unshare failed"), { stderr: denial });
        }
        return { stdout: "", stderr: "" };
      });
    } else {
      probeCodexWorkspaceWriteSandbox.mockResolvedValue({
        status: "denied",
        command: codexSandboxCommand,
        denial,
      });
    }
    await probeOnLinux();
    expectNote(`Codex bwrap ${kind} namespace check failed`);
    if (stage === "unshare") {
      expectNote("kernel.apparmor_restrict_unprivileged_userns=0");
      expect(probeCodexWorkspaceWriteSandbox).not.toHaveBeenCalled();
    } else {
      expectNote(`Check result: ${denial}`);
      expectNote(`Check command: ${codexSandboxCommand}`);
    }
  });

  it.each([
    ["inconclusive", "Codex sandbox probe timed out."],
    ["unavailable", "The selected Codex health API could not be loaded."],
    ["older", "The selected Codex plugin does not provide a workspace-write sandbox check."],
    ["not-configured", undefined],
    ["ok", undefined],
    ["skipped", undefined],
    ["egress-enabled", undefined],
  ] as const)("reports a %s Codex probe", async (scenario, reason) => {
    if (scenario === "unavailable") {
      resolveCodexHealthApi.mockReturnValue({ status: scenario, reason, reportAvailability: true });
    } else if (scenario === "older") {
      resolveCodexHealthApi.mockReturnValue({ status: "available", api: {} });
    } else if (scenario === "not-configured") {
      resolveCodexHealthApi.mockReturnValue({ status: scenario });
    } else if (scenario === "inconclusive" || scenario === "skipped") {
      probeCodexWorkspaceWriteSandbox.mockResolvedValue({
        status: scenario,
        command: codexSandboxCommand,
        reason: reason ?? "A remote Codex transport is configured.",
      });
    }
    await probeOnLinux(
      createSandboxConfig("all", scenario === "egress-enabled" ? "bridge" : undefined),
    );
    if (!reason) {
      expect(note).not.toHaveBeenCalled();
      if (scenario === "not-configured" || scenario === "egress-enabled") {
        expect(probeCodexWorkspaceWriteSandbox).not.toHaveBeenCalled();
      }
      if (scenario === "egress-enabled") {
        expect(resolveCodexHealthApi).toHaveBeenCalledOnce();
      }
      return;
    }
    const message = note.mock.calls[0]![0];
    expect(message).toContain("Doctor could not verify the Codex bwrap network sandbox.");
    expect(message).toContain(`Check result: ${reason}`);
    expect(message).not.toContain("namespace check failed");
    expect(message).not.toContain("AppArmor");
    if (scenario === "inconclusive") {
      expect(message).toContain(`Check command: ${codexSandboxCommand}`);
    } else {
      expect(probeCodexWorkspaceWriteSandbox).not.toHaveBeenCalled();
    }
  });

  describe("sandbox setup script execution", () => {
    const dirs = useAutoCleanupTempDirTracker(afterEach);

    function mkPackage(scriptRel?: string): string {
      const root = fs.realpathSync(dirs.make("ocsbx-"));
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
      if (scriptRel) {
        fs.mkdirSync(path.join(root, "scripts"));
        fs.writeFileSync(path.join(root, scriptRel), "#!/bin/sh\n");
      }
      return root;
    }

    describe.each([
      { kind: "default", image: "openclaw-sandbox:trixie-slim", script: "sandbox-image-build.sh" },
      {
        kind: "common",
        image: "openclaw-sandbox-common:trixie-slim",
        script: "sandbox-common-setup.sh",
      },
      {
        kind: "browser",
        image: "openclaw-sandbox-browser:trixie-slim",
        script: "sandbox-browser-setup.sh",
      },
    ])("$kind builder", ({ kind, image, script }) => {
      const scriptRel = path.join("scripts", script);

      beforeEach(() => {
        runExec.mockImplementation(async (command: string, args: string[]) => {
          if (command === "docker" && args[0] === "image" && args[2] === image) {
            throw Object.assign(new Error("missing image"), { stderr: "No such image" });
          }
          if (command === "docker" || command === "unshare") {
            return { stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected sandbox probe: ${command} ${args.join(" ")}`);
        });
        runCommandWithTimeout.mockResolvedValue(createCommandResult());
        vi.mocked(mockPrompter.confirmRuntimeRepair).mockResolvedValue(true);
      });

      it.each(["missing", "cwd", "enclosing-launcher", "source", "installed"])(
        "uses only the invoked installation (%s)",
        async (location) => {
          let argv1: string, cwd: string, expectedRoot: string | null;
          if (location === "installed" || location === "source") {
            expectedRoot = mkPackage(scriptRel);
            argv1 = path.join(
              expectedRoot,
              location === "source" ? "src/entry.ts" : "openclaw.mjs",
            );
            fs.mkdirSync(path.dirname(argv1), { recursive: true });
            cwd = mkPackage(scriptRel);
          } else if (location === "cwd" || location === "enclosing-launcher") {
            const installedEntry = path.join(mkPackage(), "openclaw.mjs");
            fs.writeFileSync(installedEntry, "");
            const otherPackage = mkPackage(scriptRel);
            cwd = path.join(otherPackage, "docs", "notes");
            fs.mkdirSync(cwd, { recursive: true });
            argv1 = installedEntry;
            if (location === "enclosing-launcher") {
              argv1 = path.join(otherPackage, "openclaw.mjs");
              fs.symlinkSync(installedEntry, argv1);
            }
            expectedRoot = null;
          } else {
            cwd = path.join(fs.realpathSync(dirs.make("ocsbx-none-")), "node_modules", ".bin");
            fs.mkdirSync(cwd, { recursive: true });
            argv1 = path.join(cwd, "openclaw");
            expectedRoot = null;
          }
          if (!fs.existsSync(argv1)) {
            fs.writeFileSync(argv1, "");
          }
          const cfg = createSandboxConfig("all");
          cfg.agents!.defaults!.sandbox!.docker = {
            image: kind === "browser" ? "example/base:ready" : image,
          };
          cfg.agents!.defaults!.sandbox!.browser = { enabled: kind === "browser", image };
          const originalArgv = process.argv;
          const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
          let warnings: string[];
          try {
            process.argv = [...originalArgv];
            process.argv[1] = argv1;
            warnings = await maybeRepairSandboxImages(cfg, mockRuntime, mockPrompter);
          } finally {
            process.argv = originalArgv;
            cwdSpy.mockRestore();
          }
          if (expectedRoot === null) {
            expect(warnings).toHaveLength(1);
            expect(runCommandWithTimeout).not.toHaveBeenCalled();
            expect(note).toHaveBeenCalledWith(
              `Unable to locate ${scriptRel} in this OpenClaw installation. Run it from a trusted source checkout.`,
              "Sandbox",
            );
            expect(mockRuntime.log).not.toHaveBeenCalled();
          } else {
            expect(warnings).toEqual([]);
            expect(runCommandWithTimeout).toHaveBeenCalledExactlyOnceWith(
              ["bash", path.join(expectedRoot, scriptRel)],
              { timeoutMs: 20 * 60 * 1000, cwd: expectedRoot },
            );
          }
          expect(mockRuntime.error).not.toHaveBeenCalled();
        },
      );
    });
  });
});
