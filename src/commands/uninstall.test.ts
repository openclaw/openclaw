import { beforeEach, describe, expect, it, vi } from "vitest";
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

function overrideStdinIsTTY(isTTY: boolean): Disposable {
  const previous = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, get: () => isTTY });
  return {
    [Symbol.dispose]() {
      if (previous) {
        Object.defineProperty(process.stdin, "isTTY", previous);
      } else {
        Reflect.deleteProperty(process.stdin, "isTTY");
      }
    },
  };
}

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
    silenceCleanupCommandRuntime(runtime);
    clackMocks.confirm.mockResolvedValue(true);
    clackMocks.isCancel.mockReturnValue(false);
    clackMocks.multiselect.mockImplementation(
      async (options: { initialValues?: string[] }) => options.initialValues ?? [],
    );
  });

  it("defaults bare interactive uninstall to gateway service only", async () => {
    using _ = overrideStdinIsTTY(true);
    await uninstallCommand(runtime, { dryRun: true });
    expect(clackMocks.multiselect).toHaveBeenCalledWith(
      expect.objectContaining({ initialValues: ["service"] }),
    );
    expect(clackMocks.confirm).not.toHaveBeenCalled();
    expect(cleanupCommandLogMessages(runtime)).toContain("[dry-run] remove gateway service");
    expectDataPreserved();
  });

  it.each([{}, { dryRun: true }])("refuses a non-TTY scope picker for %j", async (opts) => {
    using _ = overrideStdinIsTTY(false);
    await expect(uninstallCommand(runtime, opts)).rejects.toMatchObject({
      name: "ExitError",
      code: 1,
    });
    expect(clackMocks.multiselect).not.toHaveBeenCalled();
    const message = cleanupCommandErrorMessages(runtime).join("\n");
    expect(message).toContain("Uninstall needs an interactive terminal to choose components");
    expect(message).toContain("uninstall --dry-run --all");
    expect(message).not.toContain("--yes");
    expectDataPreserved();
  });

  it.each([{ all: true }, { service: true }])("refuses non-TTY removal for %j", async (opts) => {
    using _ = overrideStdinIsTTY(false);
    await expect(uninstallCommand(runtime, opts)).rejects.toMatchObject({
      name: "ExitError",
      code: 1,
    });
    expect(clackMocks.confirm).not.toHaveBeenCalled();
    const message = cleanupCommandErrorMessages(runtime).join("\n");
    expect(message).toContain("Uninstall needs an interactive terminal to confirm removal");
    expect(message).toContain("--dry-run");
    expect(message).toContain("--non-interactive --yes");
    expect(message).not.toContain("--all");
    expect(gatewayService.stop).not.toHaveBeenCalled();
    expect(gatewayService.uninstall).not.toHaveBeenCalled();
    expectDataPreserved();
  });

  it("keeps the non-TTY dry-run preview free of prompts", async () => {
    using _ = overrideStdinIsTTY(false);
    await uninstallCommand(runtime, { all: true, dryRun: true });
    expect(clackMocks.confirm).not.toHaveBeenCalled();
    expect(cleanupCommandLogMessages(runtime)).toContain("[dry-run] remove gateway service");
    expect(removeStateAndLinkedPaths).toHaveBeenCalledWith(
      expect.any(Object),
      runtime,
      expect.objectContaining({ dryRun: true }),
    );
  });

  it.each([
    ["darwin", true],
    ["linux", false],
  ] as const)("previews the kept service log on %s: %s", async (platform, expected) => {
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue(platform);

    await runUninstall({ service: true, dryRun: true });

    expect(
      cleanupCommandLogMessages(runtime).some((message) =>
        message.startsWith("[dry-run] service log is not removed: "),
      ),
    ).toBe(expected);
  });

  it.each([
    ["host", "isAbsent"],
    ["host", "isLoaded"],
    ["host", "nix"],
    ["darwin", "uninstall"],
    ["linux", "stop"],
    ["linux", "uninstall"],
    ["win32", "stop"],
    ["win32", "uninstall"],
  ] as const)(
    "preserves user data when %s teardown is blocked by %s",
    async (platform, failure) => {
      using _ =
        platform === "host"
          ? undefined
          : vi.spyOn(process, "platform", "get").mockReturnValue(platform);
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
      } else {
        expect(gatewayService[failure]).toHaveBeenCalledOnce();
      }
    },
  );

  it("preserves a loaded macOS job when uninstall refuses its ownership", async () => {
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    gatewayService.uninstall.mockRejectedValue(new Error("LaunchAgent was left unchanged"));

    await expectFailure({ service: true, state: true });

    expect(gatewayService.stop).not.toHaveBeenCalled();
    expect(gatewayService.uninstall).toHaveBeenCalledOnce();
    expectDataPreserved();
  });

  it("blocks data removal while a legacy service is still running", async () => {
    gatewayService.uninstall.mockResolvedValue("legacy-running");

    await expectFailure({ all: true });
    expectDataPreserved();
    await runUninstall({ service: true });
  });

  it.each(["linux", "win32"] as const)(
    "removes an unloaded service before user data on %s",
    async (platform) => {
      using _ = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      gatewayService.isLoaded.mockResolvedValue(false);

      await runUninstall({ all: true });

      expect(gatewayService.stop).not.toHaveBeenCalled();
      expect(gatewayService.uninstall).toHaveBeenCalledOnce();
      expect(removeStateAndLinkedPaths).toHaveBeenCalledOnce();
      expect(removeStateAndLinkedPaths).toHaveBeenCalledWith(
        expect.any(Object),
        runtime,
        expect.objectContaining({ preserveInstallation: platform === "win32" ? "cli" : undefined }),
      );
      expect(removeWorkspaceDirs).toHaveBeenCalledOnce();
    },
  );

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
