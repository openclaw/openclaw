import { beforeEach, describe, expect, it, vi } from "vitest";
import { withSetupHealthGateway } from "../../test/helpers/setup-health-gateway.js";
import { createWizardPrompter as buildWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { SecretInput } from "../config/types.secrets.js";
import { withEnvAsync } from "../test-utils/env.js";
import { mockCall } from "../test-utils/mock-call-assertions.js";
import { readPin } from "./setup.finalize.runtime-pin.test-support.js";

const {
  runTui,
  restoreTerminalState,
  probeGatewayReachable,
  waitForGatewayReachable,
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
  resolveAdvertisedControlUiLinks,
  resolveLocalControlUiProbeLinks,
  setupWizardShellCompletion,
  gatewayServiceIsLoaded,
  gatewayServiceReadCommand,
  resolveGatewayInstallToken,
  isSystemdUserServiceAvailable,
  resolveSystemdUserServiceAccount,
  readSystemdUserLingerStatus,
  listWebSearchProviders,
  resetFinalizeMocks,
} = await vi.hoisted(async () => {
  const { createFinalizeMocks } = await import("./setup.finalize.fixtures.test-support.js");
  return createFinalizeMocks();
});

const healthCommand = vi.hoisted(() =>
  vi.fn<typeof import("../commands/health.js").healthCommandNonExiting>(async () => {}),
);
const buildGatewayInstallPlan = vi.hoisted(() => vi.fn());

vi.mock("../commands/onboard-helpers.js", () => ({
  probeGatewayReachable,
  resolveAdvertisedControlUiLinks,
  resolveLocalControlUiProbeLinks,
  waitForGatewayReachable,
}));

vi.mock("../commands/control-ui-handoff.js", () => ({
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
}));

vi.mock("../commands/daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint: vi.fn(() => "hint"),
}));

vi.mock("../commands/gateway-install-token.js", () => ({
  resolveGatewayInstallToken,
}));

vi.mock("../commands/health.js", () => ({
  healthCommandNonExiting: healthCommand,
}));

// mock-isolation: Setup summaries use fixture providers, not installed plugins.
vi.mock("../web-search/runtime.js", () => ({
  listWebSearchProviders,
}));

vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: vi.fn(() => ({
    label: "Mock Platform Service",
    isLoaded: gatewayServiceIsLoaded,
    readCommand: gatewayServiceReadCommand,
  })),
}));

vi.mock("../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd.js")>()),
  isSystemdUserServiceAvailable,
  resolveSystemdUserServiceAccount,
  readSystemdUserLingerStatus,
}));

vi.mock("../../packages/terminal-core/src/restore.js", () => ({
  restoreTerminalState,
}));

// mock-isolation: Onboarding handoff fixtures isolate the interactive terminal graph.
vi.mock("../tui/tui.js", () => ({ runTui }));

// mock-isolation: Proxy tests do not inspect model credentials.
vi.mock("../commands/auth-choice.model-check.js", () => ({
  resolveDefaultModelCatalogFacts: () => ({}),
  resolveDefaultModelAuthStatus: async () => ({ status: "ready" }),
}));

// mock-isolation: Finalization must not load installed model providers.
vi.mock("../agents/prepared-model-catalog.js", () => ({
  loadPreparedModelCatalogSnapshot: async () => ({ entries: [], routeVariants: [] }),
}));

vi.mock("./setup.completion.js", () => ({
  setupWizardShellCompletion,
}));

import {
  createFinalizeArgs,
  type FinalizeArgsOverrides,
} from "./setup.finalize.fixtures.test-support.js";
import { finalizeSetupWizard } from "./setup.finalize.js";
import { expectNoteNotContains } from "./setup.finalize.test-support.js";

function proxyArgs({
  settings,
  password,
  ...overrides
}: FinalizeArgsOverrides & { password?: SecretInput } = {}) {
  return createFinalizeArgs("quickstart", {
    settings: { authMode: "trusted-proxy", ...settings },
    nextConfig: {
      gateway: {
        port: settings?.port,
        bind: settings?.bind,
        auth: { mode: "trusted-proxy", password, trustedProxy: { userHeader: "x-forwarded-user" } },
        trustedProxies: ["10.0.0.5"],
      },
    },
    ...overrides,
  });
}

describe("finalizeSetupWizard", () => {
  beforeEach(() => {
    readPin.mockReset().mockReturnValue({ revision: "empty", stored: false });
    resetFinalizeMocks();
    healthCommand.mockReset().mockResolvedValue(undefined);
    buildGatewayInstallPlan.mockClear();
  });

  it("keeps real health authentication on the setup Gateway despite ambient endpoints", async ({
    signal,
  }) => {
    const actual =
      await vi.importActual<typeof import("../commands/health.js")>("../commands/health.js");
    await withSetupHealthGateway("classic", signal, async ({ config, port }) => {
      probeGatewayReachable.mockResolvedValue({ ok: true });
      let completed = false;
      healthCommand.mockImplementation(async (...args) => {
        await actual.healthCommandNonExiting(...args);
        completed = true;
      });
      await finalizeSetupWizard(
        proxyArgs({
          opts: { skipHealth: false, skipUi: true },
          nextConfig: config,
          settings: { port },
        }),
      );
      expect(completed).toBe(true);
      expect(config.gateway?.auth?.mode).toBe("trusted-proxy");
    });
  }, 90_000);

  // A preserved trusted-proxy gateway authenticates same-host clients with the
  // saved local password and has no token fallback, so finalization has to send
  // it or it reports a healthy Gateway as unreachable.
  it("probes a trusted-proxy gateway with its saved local password", async () => {
    probeGatewayReachable.mockResolvedValueOnce({ ok: true });
    resolveLocalControlUiProbeLinks.mockReturnValue({
      httpUrl: "http://127.0.0.1:19861/",
      wsUrl: "ws://127.0.0.1:19861",
    });
    const args = proxyArgs({
      opts: { skipHealth: false },
      settings: { port: 19861 },
      password: { source: "env", provider: "default", id: "SETUP_PROXY_PASSWORD" },
    });
    await withEnvAsync(
      { SETUP_PROXY_PASSWORD: "resolved-gateway-password", OPENCLAW_GATEWAY_PASSWORD: undefined },
      () => finalizeSetupWizard(args),
    );

    const probeParams = mockCall(probeGatewayReachable)[0] as { password?: string };
    expect(probeParams.password).toBe("resolved-gateway-password"); // pragma: allowlist secret
    expect(healthCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        password: "resolved-gateway-password",
        localPortOverride: 19861,
      }),
      expect.anything(),
    );
  });

  // A configured local password may come only from the environment, the same
  // way the Gateway credential owner resolves it.
  it("probes a trusted-proxy gateway with an ambient environment password", async () => {
    await withEnvAsync({ OPENCLAW_GATEWAY_PASSWORD: "ambient-gateway-password" }, () =>
      finalizeSetupWizard(proxyArgs()),
    );

    const probeParams = mockCall(probeGatewayReachable)[0] as { password?: string };
    expect(probeParams.password).toBe("ambient-gateway-password"); // pragma: allowlist secret
  });

  // The local password is accepted only for a direct-local request, so the
  // same-host terminal handoff must not use the advertised LAN address.
  it("hands off a LAN trusted-proxy gateway to the local loopback endpoint", async () => {
    resolveAdvertisedControlUiLinks.mockResolvedValueOnce({
      httpUrl: "http://10.211.55.3:18789/",
      wsUrl: "ws://10.211.55.3:18789",
    });
    resolveLocalControlUiProbeLinks.mockReturnValue({
      httpUrl: "http://127.0.0.1:18789/",
      wsUrl: "ws://127.0.0.1:18789",
    });
    gatewayServiceIsLoaded.mockResolvedValue(true);
    buildGatewayInstallPlan.mockRejectedValueOnce(new Error("replacement plan failed"));
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const args = proxyArgs({
      opts: { installDaemon: true },
      settings: { bind: "lan" },
      password: "local-gateway-password", // pragma: allowlist secret
      prompter: buildWizardPrompter(undefined, { defaultSelect: "reinstall" }),
    });
    await finalizeSetupWizard(args);

    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({
        boundGateway: expect.objectContaining({
          url: "ws://127.0.0.1:18789",
          password: "local-gateway-password", // pragma: allowlist secret
        }),
      }),
    );
  });

  // A shared token is not a proxy credential, and a preserved trusted-proxy
  // setup need not have one, so completion must not advertise token commands.
  it("omits token guidance when a trusted-proxy gateway completes", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const args = proxyArgs();
    await finalizeSetupWizard(args);

    expectNoteNotContains(args.prompter, "auth-token --show");
    expectNoteNotContains(args.prompter, "generate-gateway-token");
  });
});
