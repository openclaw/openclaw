import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canOfferGatewayServiceForOnboarding } from "./setup.gateway-service-offer.js";

const { blockMessage, unsupportedReason, systemdAvailable, containerFiles } = vi.hoisted(() => ({
  blockMessage: vi.fn<() => string | undefined>(),
  unsupportedReason: vi.fn<() => string | undefined>(),
  systemdAvailable: vi.fn<() => Promise<boolean>>(),
  containerFiles: new Set<string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (file: Parameters<typeof actual.existsSync>[0]) =>
      typeof file === "string" && file.startsWith("/run/.")
        ? containerFiles.has(file)
        : actual.existsSync(file),
  };
});

vi.mock("../cli/daemon-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/shared.js")>()),
  resolveDaemonInstallBlockMessage: blockMessage,
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => ({ unsupportedReason: unsupportedReason() }),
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
    containerFiles.clear();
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

  it("offers the service inside distrobox only when a wrapper enters the container", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    containerFiles.add("/run/.containerenv");
    vi.stubEnv("DISTROBOX_ENTER_PATH", "/usr/bin/distrobox-enter");
    vi.stubEnv("CONTAINER_ID", "dev-box");
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(false);

    vi.stubEnv("OPENCLAW_WRAPPER", "/home/test/.local/bin/openclaw-dev-box");
    await expect(canOfferGatewayServiceForOnboarding()).resolves.toBe(true);
  });
});
