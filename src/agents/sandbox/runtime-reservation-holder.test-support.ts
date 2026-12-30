import assert from "node:assert/strict";
import { once } from "node:events";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { createSandboxBackend, registerSandboxBackend } from "./backend.js";
import type { CreateReservedSandboxBackendParamsV1 } from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";

const [scopeKey, workspaceDir] = process.argv.slice(2);
assert(scopeKey && workspaceDir && typeof process.send === "function");
const cfg = resolveSandboxConfigForAgent(
  { agents: { defaults: { sandbox: { backend: "reserved-test" } } } },
  "test",
);
registerSandboxBackend("reserved-test", {
  reserveRuntimeId: () => "held-runtime",
  factory: async (params: CreateReservedSandboxBackendParamsV1) => {
    const release = once(process, "message");
    process.send?.("holding");
    await release;
    return {
      id: "reserved-test",
      runtimeId: params.runtimeId,
      runtimeLabel: params.runtimeId,
      configLabel: "provider-image",
      configLabelKind: "Provider",
      workdir: "/workspace",
      buildExecSpec: async () => ({ argv: ["unused"], env: {}, stdinMode: "pipe-closed" as const }),
      runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
    };
  },
});
try {
  await createSandboxBackend({
    cfg,
    scopeKey,
    sessionKey: "agent:test:reservation",
    workspaceDir,
    agentWorkspaceDir: workspaceDir,
  });
  process.send("completed");
} catch (error) {
  assert.match(String(error), /removed or is being removed/u);
  process.send("removal recorded");
} finally {
  await closeOpenClawStateDatabaseAsync();
  process.disconnect?.();
}
