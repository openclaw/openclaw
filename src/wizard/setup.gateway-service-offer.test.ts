import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceOwnershipRefusalError } from "../daemon/service-inspection-error.js";
import { distroboxTestEnv, setHostUserRuntime } from "../test-utils/container-host-fs.js";
import { resolveGatewayServiceOfferForOnboarding } from "./setup.gateway-service-offer.js";

const { blockMessage, unsupportedReason, systemdAvailable, installed } = vi.hoisted(() => ({
  blockMessage: vi.fn<() => string | undefined>(),
  unsupportedReason: vi.fn<() => string | undefined>(),
  systemdAvailable: vi.fn<() => Promise<boolean>>(),
  installed: vi.fn(async () => false),
}));

vi.mock("node:fs", async (importOriginal) =>
  (await import("../test-utils/container-host-fs.js")).withHostUserRuntime(
    await importOriginal<typeof import("node:fs")>(),
  ),
);
vi.mock("../daemon/systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-user-transport.js")>()),
  resolveSystemdUserTransport: (await import("../test-utils/container-host-fs.js"))
    .selectTestTransport,
}));

vi.mock("../cli/daemon-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/shared.js")>()),
  resolveDaemonInstallBlockMessage: blockMessage,
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => ({
    unsupportedReason: unsupportedReason(),
    isLoaded: async () => false,
    hasInstalledDefinition: installed,
  }),
}));
vi.mock("../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd.js")>()),
  isSystemdUserServiceAvailable: systemdAvailable,
}));

describe("resolveGatewayServiceOfferForOnboarding", () => {
  const argv = process.argv;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const durable = path.join(path.sep, "usr", "lib", "node_modules", "openclaw", "openclaw.mjs");

  beforeEach(() => {
    process.argv = ["node", durable];
    systemdAvailable.mockResolvedValue(true);
  });

  afterEach(() => {
    process.argv = argv;
    Object.defineProperty(process, "platform", platform);
    setHostUserRuntime("absent");
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it("offers the service on a durable install of a supported host", async () => {
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: true });
  });

  it("offers the service when running from npx", async () => {
    process.argv = ["node", path.join(path.sep, "home", "test", ".npm", "_npx", "abc", "openclaw")];
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: true });
  });

  it("does not offer a service the installer would refuse", async () => {
    blockMessage.mockReturnValue("Nix mode detected; service install is disabled.");
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: false });
  });

  it("does not offer a service on platforms without a service manager", async () => {
    unsupportedReason.mockReturnValue("Gateway service install not supported on freebsd");
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: false });
  });

  it("does not offer a service on Linux without user systemd", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    systemdAvailable.mockResolvedValue(false);
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: false });
  });

  it("offers an existing or wrapped service but not a fresh unwrapped one inside distrobox", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    setHostUserRuntime("shared");
    for (const [key, value] of Object.entries(distroboxTestEnv)) {
      vi.stubEnv(key, value);
    }
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({
      offer: false,
      containerBlock: {
        message: expect.stringContaining(
          'Gateway install blocked: OpenClaw is running inside the distrobox container "dev-box".',
        ),
        hints: expect.arrayContaining([
          "See https://docs.openclaw.ai/cli/gateway/service#inside-distrobox-or-toolbx",
        ]),
      },
    });

    installed.mockResolvedValueOnce(true);
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: true });

    vi.stubEnv("OPENCLAW_WRAPPER", "/home/test/.local/bin/openclaw-dev-box");
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: true });
  });

  it("withholds the offer instead of failing when the existing-service check fails inside distrobox", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    setHostUserRuntime("shared");
    for (const [key, value] of Object.entries(distroboxTestEnv)) {
      vi.stubEnv(key, value);
    }
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    installed.mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    );
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({
      offer: false,
      containerBlock: {
        message: expect.stringContaining(
          "couldn't check whether a Gateway service is already installed.",
        ),
        hints: expect.arrayContaining(["Details: EACCES: permission denied"]),
      },
    });

    setHostUserRuntime("private");
    await expect(resolveGatewayServiceOfferForOnboarding()).resolves.toEqual({ offer: true });

    const refusal = new ServiceOwnershipRefusalError("systemd-manager-changed");
    installed.mockRejectedValue(refusal);
    await expect(resolveGatewayServiceOfferForOnboarding()).rejects.toBe(refusal);
  });
});
