import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCommandLogMessages,
  cleanupCommandErrorMessages,
  createCleanupCommandRuntime,
  gatewayService,
  removePath,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
  resetCleanupCommandMocks,
  setCleanupNixMode,
  silenceCleanupCommandRuntime,
} from "./cleanup-command.test-support.js";

const clackMocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  confirm: vi.fn(),
  isCancel: vi.fn(),
  multiselect: vi.fn(),
}));

vi.mock("@clack/prompts", () => clackMocks);

const { uninstallCommand } = await import("./uninstall.js");

describe("uninstallCommand", () => {
  const runtime = createCleanupCommandRuntime();

  const runUninstall = (options: Parameters<typeof uninstallCommand>[1]) =>
    uninstallCommand(runtime, { yes: true, nonInteractive: true, ...options });
  const expectFailure = (options: Parameters<typeof uninstallCommand>[1]) =>
    expect(runUninstall(options)).rejects.toMatchObject({ name: "ExitError", code: 1 });
  const expectDataPreserved = () => {
    expect(removeStateAndLinkedPaths).not.toHaveBeenCalled();
    expect(removeWorkspaceDirs).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    resetCleanupCommandMocks();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("OPENCLAW_PROFILE", "");
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "");
    vi.stubEnv("OPENCLAW_SERVICE_KIND", "");
    silenceCleanupCommandRuntime(runtime);
    clackMocks.confirm.mockResolvedValue(true);
    clackMocks.isCancel.mockReturnValue(false);
    clackMocks.multiselect.mockImplementation(
      async (options: { initialValues?: string[] }) => options.initialValues ?? [],
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("defaults bare interactive uninstall to gateway service only", async () => {
    await uninstallCommand(runtime, { yes: true, dryRun: true });

    expect(clackMocks.multiselect).toHaveBeenCalledWith(
      expect.objectContaining({ initialValues: ["service"] }),
    );
    expect(cleanupCommandLogMessages(runtime)).toContain("[dry-run] remove gateway service");
    expectDataPreserved();
  });

  it.each(["isAbsent", "isLoaded", "stop", "uninstall", "nix"] as const)(
    "preserves user data when gateway teardown is blocked by %s",
    async (failure) => {
      if (failure === "stop") {
        vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "custom-gateway");
      }
      if (failure === "nix") {
        setCleanupNixMode(true);
      } else {
        gatewayService[failure].mockRejectedValue(new Error(`${failure} failed`));
      }

      await expectFailure({ all: true });
      expectDataPreserved();
      expect(cleanupCommandLogMessages(runtime)).not.toContain(
        "CLI removal instructions: https://docs.openclaw.ai/install/uninstall",
      );
      if (failure === "nix") {
        expect(gatewayService.stop).not.toHaveBeenCalled();
        expect(gatewayService.uninstall).not.toHaveBeenCalled();
      }
    },
  );

  it("removes an unloaded service definition before deleting user data", async () => {
    gatewayService.isLoaded.mockResolvedValue(false);

    await runUninstall({ all: true });

    expect(gatewayService.stop).not.toHaveBeenCalled();
    expect(gatewayService.uninstall).toHaveBeenCalledOnce();
    expect(removeStateAndLinkedPaths).toHaveBeenCalledOnce();
    expect(removeWorkspaceDirs).toHaveBeenCalledOnce();
  });

  it("preserves a live foreign PartOf companion and data when default uninstall refuses", async () => {
    let foreignRunning = true;
    let definitionPresent = true;
    gatewayService.stop.mockImplementation(async () => {
      foreignRunning = false;
    });
    gatewayService.uninstall.mockImplementation(async () => {
      if (foreignRunning) {
        throw new Error("clawdbot-gateway.service ownership is unverified");
      }
      definitionPresent = false;
    });

    await expectFailure({ all: true });

    expect(foreignRunning).toBe(true);
    expect(definitionPresent).toBe(true);
    expectDataPreserved();
    expect(gatewayService.stop).not.toHaveBeenCalled();
    expect(cleanupCommandErrorMessages(runtime).join("\n")).toContain("ownership is unverified");
  });

  it("preserves workspace dirs during state-only uninstall", async () => {
    await runUninstall({ state: true, dryRun: true });
    expect(cleanupCommandLogMessages(runtime).join("\n")).toContain("openclaw backup create");
    expect(removeStateAndLinkedPaths).toHaveBeenCalledWith(
      expect.any(Object),
      runtime,
      expect.objectContaining({
        dryRun: true,
        preservePaths: ["/tmp/.openclaw/workspace"],
        preserveDefaultWorkspaces: true,
        removeCompletionHooks: true,
      }),
    );
    expect(removeWorkspaceDirs).not.toHaveBeenCalled();
  });

  it("continues app cleanup when the state owner reports incomplete cleanup", async () => {
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    removeStateAndLinkedPaths.mockResolvedValueOnce(false);

    await expectFailure({ state: true, app: true });

    expect(removeStateAndLinkedPaths).toHaveBeenCalledOnce();
    expect(removePath).toHaveBeenCalledWith(
      "/Applications/OpenClaw.app",
      runtime,
      expect.any(Object),
    );
  });

  it("fails when workspace cleanup returns failures", async () => {
    removeWorkspaceDirs.mockResolvedValueOnce(["/tmp/.openclaw/workspace"]);
    await expectFailure({ workspace: true });
    expect(cleanupCommandErrorMessages(runtime)).toContain(
      "Workspace cleanup incomplete: /tmp/.openclaw/workspace",
    );
  });

  it("blocks workspace cleanup after a thrown state ownership failure", async () => {
    removeStateAndLinkedPaths.mockRejectedValueOnce(new Error("state is live"));

    await expectFailure({ state: true, workspace: true });

    expect(removeWorkspaceDirs).not.toHaveBeenCalled();
    expect(cleanupCommandErrorMessages(runtime)).toContain(
      "Workspace cleanup blocked because state cleanup could not safely complete.",
    );
  });
});
