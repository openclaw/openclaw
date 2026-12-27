import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { getSandboxBackendFactory, registerSandboxBackend } from "../agents/sandbox/backend.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { runWithGatewayDetachedWorkAdmission } from "../process/gateway-work-admission.js";
import { withAgentExecSandboxBackend } from "./agent-exec-sandbox-backend.js";

const id = "mxc";
const acquired = vi.hoisted(() => vi.fn());
vi.mock(import("../plugins/loader.js"), async (original) => ({
  ...(await original()),
  acquirePluginRegistryForInspection: acquired,
}));
afterEach(() => {
  acquired.mockReset();
  vi.restoreAllMocks();
});

it("keeps only the invocation factory visible to admitted work until it settles", async () => {
  const factory = vi.fn();
  const release = vi.fn();
  acquired.mockImplementation(async () => {
    registerSandboxBackend(id, { factory, capabilities: { runtimeLifetime: "command" } });
    return { registry: createEmptyPluginRegistry(), release };
  });
  const allowRead = createDeferred();
  const entered = createDeferred();
  let observed: ReturnType<typeof getSandboxBackendFactory> = null;
  let detached: Promise<void> | undefined;
  const onCleanupError = vi.fn();
  const notice = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const previous = getSandboxBackendFactory(id);
  const plugin = fileURLToPath(new URL("../../extensions/mxc", import.meta.url));
  const owner = withAgentExecSandboxBackend(
    {
      config: { plugins: { load: { paths: [plugin] }, entries: { mxc: { enabled: true } } } },
      workspaceDir: ".",
      backend: id,
      temporaryState: true,
      signal: new AbortController().signal,
      onCleanupError,
    },
    async () => {
      detached = runWithGatewayDetachedWorkAdmission(async () => {
        entered.resolve();
        await allowRead.promise;
        observed = getSandboxBackendFactory(id);
      }, "test:one-shot-sandbox");
      return "reviewed";
    },
  );
  await Promise.race([
    entered.promise,
    owner.then(() => {
      throw new Error("Sandbox owner settled before admission");
    }),
  ]);
  try {
    await nextEventLoopTurn();
    expect(getSandboxBackendFactory(id)).toBe(previous);
    expect(release).not.toHaveBeenCalled();
    expect(notice.mock.calls.filter(([line]) => String(line).startsWith("Waiting for "))).toEqual([
      ["Waiting for 1 background task to finish. Press Ctrl-C to stop.\n"],
    ]);
  } finally {
    allowRead.resolve();
    await detached;
    await expect(owner).resolves.toBe("reviewed");
  }
  expect(observed).toBe(factory);
  expect(release).toHaveBeenCalledOnce();
  expect(onCleanupError).not.toHaveBeenCalled();
});
