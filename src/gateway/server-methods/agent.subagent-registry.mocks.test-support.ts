import { vi } from "vitest";
import type * as Result from "../../agents/subagents/result.js";
import type * as StateStore from "../../state/openclaw-state-worker-store.js";
import type { callGateway } from "../call.js";

const subagentRegistryMocks = vi.hoisted(() => ({
  registryCallGateway: vi.fn<typeof callGateway>().mockResolvedValue({ status: "pending" }),
  deliverSubagentResult: vi.fn<typeof Result.deliverSubagentResult>(),
  registryWrite: vi.fn<() => void>(),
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

vi.mock("../../agents/subagents/result.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Result>();
  return {
    ...actual,
    deliverSubagentResult: (...args: Parameters<typeof actual.deliverSubagentResult>) =>
      subagentRegistryMocks.deliverSubagentResult.getMockImplementation()
        ? subagentRegistryMocks.deliverSubagentResult(...args)
        : actual.deliverSubagentResult(...args),
  };
});

vi.mock("../../browser-lifecycle-cleanup.js", () => ({
  cleanupBrowserSessionsForLifecycleEnd: async () => {},
}));
vi.mock("../../agents/runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return { loadAgentRuntimePluginRegistryHandle: createEmptyPluginRegistry };
});

export function resetSubagentRegistryMocks() {
  subagentRegistryMocks.registryCallGateway.mockReset().mockResolvedValue({ status: "pending" });
  subagentRegistryMocks.deliverSubagentResult.mockReset();
  subagentRegistryMocks.registryWrite.mockReset();
}
