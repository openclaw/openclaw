import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { resolveSystemdUserTransport } from "../daemon/systemd-user-transport.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { distroboxTestEnv, setHostUserRuntime } from "../test-utils/container-host-fs.js";
import { mockProcessPlatform, withMockedPlatform } from "../test-utils/vitest-spies.js";
import { createFinalizeArgs } from "./setup.finalize.fixtures.test-support.js";
import { ensureGatewayServiceForOnboarding } from "./setup.finalize.js";

const service = vi.hoisted(() => ({
  isLoaded: vi.fn(async () => false),
  hasInstalledDefinition: vi.fn(async () => true),
  install: vi.fn(async () => {}),
  restart: vi.fn(async () => ({ outcome: "completed" as const })),
  readCommand: vi.fn(async () => null),
}));
const ensureSystemdUserLingerInteractive = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:fs", async (importOriginal) =>
  (await import("../test-utils/container-host-fs.js")).withHostUserRuntime(
    await importOriginal<typeof import("node:fs")>(),
  ),
);
vi.mock("../daemon/systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-user-transport.js")>()),
  resolveSystemdUserTransport: vi.fn(
    (await import("../test-utils/container-host-fs.js")).selectTestTransport,
  ),
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => service,
}));
vi.mock("../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd.js")>()),
  isSystemdUserServiceAvailable: async () => true,
}));
vi.mock("../commands/systemd-linger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/systemd-linger.js")>()),
  ensureSystemdUserLingerInteractive,
}));

describe("ensureGatewayServiceForOnboarding", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("offers the existing-service menu for an installed but disabled unit", async () => {
    const prompter = createWizardPrompter(undefined, { defaultSelect: "skip" });

    const result = await ensureGatewayServiceForOnboarding(
      createFinalizeArgs("quickstart", { opts: { installDaemon: true }, prompter }),
    );

    expect(result.gateway).toEqual({ status: "ready", action: "reused" });
    expect(vi.mocked(prompter.select).mock.calls[0]?.[0].options.map(({ value }) => value)).toEqual(
      ["restart", "reinstall", "skip"],
    );
    expect(service.install).not.toHaveBeenCalled();
    expect(service.restart).not.toHaveBeenCalled();
  });

  describe("on a Linux host", () => {
    beforeEach(() => {
      mockProcessPlatform("linux");
    });

    it("leaves lingering alone when advanced setup declines the service", async () => {
      const prompter = createWizardPrompter();

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("advanced", { opts: { installDaemon: undefined }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "skipped", reason: "explicit" });
      expect(prompter.confirm).toHaveBeenCalledOnce();
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
    });

    it("reports a requested install as failed when the existing-service check fails", async () => {
      service.hasInstalledDefinition.mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      const prompter = createWizardPrompter();

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("advanced", { opts: { installDaemon: true }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "failed", error: "EACCES: permission denied" });
      expect(prompter.note).toHaveBeenCalledWith(
        "Gateway service install failed: EACCES: permission denied",
        "Gateway",
      );
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("stops if setup is cancelled during the existing-service check", async () => {
      const scope = new AsyncWorkScope();
      const cancelled = new Error("setup cancelled");
      service.hasInstalledDefinition.mockImplementationOnce(async () => {
        scope.beginClose(cancelled);
        throw new Error("inspection interrupted");
      });
      const args = createFinalizeArgs("quickstart", { opts: { installDaemon: true } });

      await expect(scope.run(() => ensureGatewayServiceForOnboarding(args))).rejects.toBe(
        cancelled,
      );
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
    });
  });

  it.each(["darwin", "win32"] as const)(
    "stops on a failed existing-service check on %s",
    async (platform) => {
      service.hasInstalledDefinition.mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      const prompter = createWizardPrompter();

      await expect(
        withMockedPlatform(platform, () =>
          ensureGatewayServiceForOnboarding(
            createFinalizeArgs("quickstart", { opts: { installDaemon: undefined }, prompter }),
          ),
        ),
      ).rejects.toThrow("EACCES: permission denied");
      expect(prompter.note).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    },
  );

  describe("inside a distrobox that shares the host's user manager", () => {
    beforeEach(() => {
      mockProcessPlatform("linux");
      setHostUserRuntime("shared");
      for (const [key, value] of Object.entries(distroboxTestEnv)) {
        vi.stubEnv(key, value);
      }
      vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    });

    afterEach(() => {
      setHostUserRuntime("absent");
      service.hasInstalledDefinition.mockResolvedValue(true);
    });

    it.each([
      [undefined, { status: "skipped", reason: "container-host" }],
      [
        true,
        {
          status: "failed",
          error: expect.stringContaining("Gateway install blocked"),
          reason: "container-host",
        },
      ],
    ] as const)(
      "shows the foreground route without touching the host when installDaemon is %s",
      async (installDaemon, gateway) => {
        service.hasInstalledDefinition.mockResolvedValue(false);
        const prompter = createWizardPrompter();

        const result = await ensureGatewayServiceForOnboarding(
          createFinalizeArgs("advanced", { opts: { installDaemon }, prompter }),
        );

        expect(result.gateway).toEqual(gateway);
        expect(prompter.note).toHaveBeenCalledWith(
          expect.stringContaining("openclaw gateway run"),
          "Gateway service",
        );
        expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
        expect(prompter.confirm).not.toHaveBeenCalled();
        expect(service.install).not.toHaveBeenCalled();
      },
    );

    it("stops before enabling linger or installing if the manager probe is cancelled", async () => {
      service.hasInstalledDefinition.mockResolvedValue(false);
      const scope = new AsyncWorkScope();
      const cancelled = new Error("setup cancelled");
      vi.mocked(resolveSystemdUserTransport).mockImplementationOnce(async () => {
        scope.beginClose(cancelled);
        return undefined;
      });
      const args = createFinalizeArgs("quickstart", { opts: { installDaemon: true } });
      const setup = scope.run(() => ensureGatewayServiceForOnboarding(args));
      await expect(setup).rejects.toBe(cancelled);
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("keeps the install off and reports why when the existing-service check fails", async () => {
      service.hasInstalledDefinition.mockRejectedValue(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      const prompter = createWizardPrompter();

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("advanced", { opts: { installDaemon: undefined }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "skipped", reason: "container-host" });
      expect(prompter.note).toHaveBeenCalledWith(
        expect.stringMatching(
          /couldn't check whether a Gateway service is already installed\.\nDetails: EACCES: permission denied\nRun the Gateway in the container instead: openclaw gateway run/u,
        ),
        "Gateway service",
      );
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("asks before installing when the check fails in a box with its own user manager", async () => {
      setHostUserRuntime("private");
      service.hasInstalledDefinition.mockRejectedValue(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      const prompter = createWizardPrompter();

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("advanced", { opts: { installDaemon: undefined }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "skipped", reason: "explicit" });
      expect(prompter.confirm).toHaveBeenCalledOnce();
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("reports QuickStart's install as failed when the check fails in a box with its own user manager", async () => {
      setHostUserRuntime("private");
      service.hasInstalledDefinition.mockRejectedValue(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      const prompter = createWizardPrompter();

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("quickstart", { opts: { installDaemon: undefined }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "failed", error: "EACCES: permission denied" });
      expect(prompter.note).toHaveBeenCalledWith(
        "Gateway service install failed: EACCES: permission denied",
        "Gateway",
      );
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("stops if setup is cancelled during the existing-service check", async () => {
      const scope = new AsyncWorkScope();
      const cancelled = new Error("setup cancelled");
      service.hasInstalledDefinition.mockImplementationOnce(async () => {
        scope.beginClose(cancelled);
        throw new Error("inspection interrupted");
      });
      const args = createFinalizeArgs("quickstart", { opts: { installDaemon: true } });
      const setup = scope.run(() => ensureGatewayServiceForOnboarding(args));
      await expect(setup).rejects.toBe(cancelled);
      expect(ensureSystemdUserLingerInteractive).not.toHaveBeenCalled();
      expect(service.install).not.toHaveBeenCalled();
    });

    it("keeps the existing-service menu for a service that already exists", async () => {
      const prompter = createWizardPrompter(undefined, { defaultSelect: "skip" });

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("quickstart", { opts: { installDaemon: true }, prompter }),
      );

      expect(result.gateway).toEqual({ status: "ready", action: "reused" });
      expect(resolveSystemdUserTransport).not.toHaveBeenCalled();
      expect(prompter.select).toHaveBeenCalledOnce();
      expect(ensureSystemdUserLingerInteractive).toHaveBeenCalledOnce();
    });
  });
});
