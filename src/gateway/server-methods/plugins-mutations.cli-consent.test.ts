import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import type { RespondFn } from "./types.js";

const { install } = vi.hoisted(() => ({ install: vi.fn() }));
vi.mock("../../plugins/management-mutations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-mutations.js")>()),
  installManagedPlugin: install,
  refreshManagedPlugins: vi.fn(),
  reloadManagedPlugin: vi.fn(),
  setManagedPluginEnabled: vi.fn(),
}));
vi.mock("../../plugins/management-uninstall.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/management-uninstall.js")>()),
  uninstallManagedPlugin: vi.fn(),
}));

const { pluginMutationHandlers } = await import("./plugins-mutations.js");

it("passes reviewed CLI install consent to the artifact owner", async () => {
  const request = {
    source: "official",
    pluginId: "demo",
    acknowledgeCapabilities: { reviewToken: "a".repeat(64) },
  };
  const application = { operationId: "consent-fixture", generation: 1, pluginIds: ["demo"] };
  const respond = vi.fn<RespondFn>();
  const guard = vi.fn();
  install.mockResolvedValueOnce({ application });

  await expectDefined(
    pluginMutationHandlers["plugins.install"],
    "installer method",
  )({
    req: { type: "req", id: "consent-fixture", method: "plugins.install" },
    params: request,
    client: {
      connect: {
        client: { id: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
        role: "operator",
        scopes: [ADMIN_SCOPE],
      },
      internal: { isLocalClient: true },
    } as never,
    context: { applyPluginLifecycleChange: async () => application } as never,
    hasCurrentClientAuthority: () => true,
    sessionMutationCommitGuard: guard,
    isWebchatConnect: () => false,
    respond,
  });

  expect(guard).toHaveBeenCalled();
  expect(install).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request }));
  // This double does not stage an artifact or invoke a consent callback.
  expect(install.mock.calls[0]?.[0]).not.toHaveProperty("onCapabilityConsent");
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    true,
    { ok: true, restartRequired: false, runtime: application },
    undefined,
  );
});
