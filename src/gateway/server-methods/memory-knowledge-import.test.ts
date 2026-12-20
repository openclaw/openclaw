import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { memoryKnowledgeImportHandler } from "./memory-knowledge-import.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../config/io.js", () => ({
  readConfigFileSnapshotForWrite: async () => ({
    snapshot: { valid: true, hash: "raw", sourceConfig: { agents: { list: [{ id: "main" }] } } },
  }),
}));

it("lets another admin resume and finish a switch someone else started", async () => {
  await withOpenClawTestState({ label: "memory-knowledge-switch" }, async () => {
    const call = async (userId: string, params: Record<string, unknown>) => {
      const respond = vi.fn();
      await memoryKnowledgeImportHandler({
        req: { method: "memory.knowledgeImport.state" },
        params,
        respond,
        client: { authenticatedUserId: userId, connect: {} },
        context: { configRevisionProjector: { projectRawHash: () => "base" } },
      } as unknown as GatewayRequestHandlerOptions);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      return respond.mock.calls[0]![1].intent;
    };
    const intent = await call("first", { operation: "prepare", baseHash: "base", agentId: "main" });
    expect(intent).toMatchObject({ agentId: "main", agents: ["main"], restore: null });
    await expect(call("second", { operation: "read" })).resolves.toEqual(intent);
    await expect(call("second", { operation: "finish", id: intent.id })).resolves.toBeNull();
  });
});
