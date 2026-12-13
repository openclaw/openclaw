import { vi } from "vitest";
import type * as AnnounceDelivery from "../../agents/subagents/announce/subagent-announce-delivery.js";
import type * as StateStore from "../../state/openclaw-state-worker-store.js";
import type { callGateway } from "../call.js";

const subagentRegistryMocks = vi.hoisted(() => ({
  registryCallGateway: vi.fn<typeof callGateway>().mockResolvedValue({ status: "pending" }),
  registryAnnounce:
    vi.fn<
      (
        params: Parameters<typeof AnnounceDelivery.deliverSubagentAnnouncement>[0],
      ) => Promise<unknown>
    >(),
  registryWrite: vi.fn<() => void>(),
  pendingWakeRoots: new Set<Promise<void>>(),
}));

export { subagentRegistryMocks };

vi.mock("../server-lifecycle-runtime-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-lifecycle-runtime-context.js")>()),
  bindGatewayLifecycleRequest: () => subagentRegistryMocks.registryCallGateway,
}));

vi.mock("../../state/openclaw-state-worker-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof StateStore>();
  return {
    ...actual,
    runOpenClawStateWorkerOperation: (
      ...[context, operation, options]: Parameters<typeof actual.runOpenClawStateWorkerOperation>
    ) =>
      actual.runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          operation({
            execute(command) {
              if (command.type === "subagents.persistChanges") {
                subagentRegistryMocks.registryWrite();
              }
              return scope.execute(command);
            },
          }),
        options,
      ),
  };
});

vi.mock("../../agents/subagents/announce/subagent-announce-delivery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof AnnounceDelivery>();
  const { captureGatewayRootWorkReleaseObserver } =
    await import("../../process/gateway-work-admission.js");
  return {
    ...actual,
    deliverSubagentAnnouncement: async (
      ...args: Parameters<typeof actual.deliverSubagentAnnouncement>
    ) => {
      // Completion delivery joins the cleanup root that drains it.
      const observeRelease = captureGatewayRootWorkReleaseObserver();
      if (observeRelease) {
        const released = new Promise<void>((resolve) => {
          observeRelease(() => resolve());
        });
        subagentRegistryMocks.pendingWakeRoots.add(released);
        void released.then(() => subagentRegistryMocks.pendingWakeRoots.delete(released));
      }
      if (!subagentRegistryMocks.registryAnnounce.getMockImplementation()) {
        return await actual.deliverSubagentAnnouncement(...args);
      }
      await subagentRegistryMocks.registryAnnounce(args[0]);
      args[0].onAccepted?.(undefined);
      return { delivered: true, path: "direct", deliveredAt: Date.now() };
    },
  };
});

// Handler fixtures own no browser sessions or standalone plugin runtime.
vi.mock("../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: async () => {},
}));
vi.mock("../../agents/runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return { loadAgentRuntimePluginRegistryHandle: createEmptyPluginRegistry };
});

export async function settleAgentSubagentWakeRoots(): Promise<void> {
  while (subagentRegistryMocks.pendingWakeRoots.size > 0) {
    await Promise.all(subagentRegistryMocks.pendingWakeRoots);
  }
}

export function resetSubagentRegistryMocks() {
  subagentRegistryMocks.registryCallGateway.mockReset().mockResolvedValue({ status: "pending" });
  subagentRegistryMocks.registryAnnounce.mockReset();
  subagentRegistryMocks.registryWrite.mockReset();
}
