import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceOwnershipRefusalError } from "../daemon/service-inspection-error.js";
import { distroboxTestEnv, setHostUserRuntime } from "../test-utils/container-host-fs.js";
import { canOfferGatewayServiceForOnboarding } from "./setup.gateway-service-offer.js";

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

describe("canOfferGatewayServiceForOnboarding", () => {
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
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);
  });

  it("offers the service when running from npx", async () => {
    process.argv = ["node", path.join(path.sep, "home", "test", ".npm", "_npx", "abc", "openclaw")];
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);
  });

  it("does not offer a service the installer would refuse", async () => {
    blockMessage.mockReturnValue("Nix mode detected; service install is disabled.");
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);
  });

  it("does not offer a service on platforms without a service manager", async () => {
    unsupportedReason.mockReturnValue("Gateway service install not supported on freebsd");
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);
  });

  it("does not offer a service on Linux without user systemd", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    systemdAvailable.mockResolvedValue(false);
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);
  });

  it("offers an existing or wrapped service but not a fresh unwrapped one inside distrobox", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    setHostUserRuntime("shared");
    for (const [key, value] of Object.entries(distroboxTestEnv)) {
      vi.stubEnv(key, value);
    }
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);

    installed.mockResolvedValueOnce(true);
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);

    vi.stubEnv("OPENCLAW_WRAPPER", "/home/test/.local/bin/openclaw-dev-box");
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);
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
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);

    setHostUserRuntime("private");
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);

    const refusal = new ServiceOwnershipRefusalError("systemd-manager-changed");
    installed.mockRejectedValue(refusal);
    await expect(canOfferGatewayServiceForOnboarding()).rejects.toBe(refusal);
  });
});
