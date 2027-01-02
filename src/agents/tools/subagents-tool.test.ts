import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "../../../packages/agent-core/src/validation.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import type { SubagentRunRecord } from "../subagents/registry/subagent-registry.types.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "../tool-search-catalog.js";
import { ToolSearchRuntime } from "../tool-search-runtime.js";
import { resolveToolSearchConfig } from "../tool-search.js";
import { createSubagentsTool } from "./subagents-tool.js";

const owner = vi.hoisted(() => ({
  runs: [] as SubagentRunRecord[],
  cancel: vi.fn(),
}));
// mock-isolation: cancellation belongs to the synthetic run owner, not the live registry.
vi.mock("../subagents/registry/subagent-control.js", () => ({
  killSubagentRunAdmin: owner.cancel,
}));
vi.mock("../subagents/registry/subagent-control-scope.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../subagents/registry/subagent-control-scope.js")>();
  return {
    ...actual,
    ensureSubagentControllerOwnsRun: () => undefined,
    listControlledSubagentRunFacts: (key: string) =>
      owner.runs.filter((entry) => entry.requesterSessionKey === key),
  };
});
// mock-isolation: the session-list read cache is a live registry worker; cancel reads only the synthetic owner.
vi.mock("../subagents/registry/subagent-registry-state.js", () => ({
  getSubagentSessionListReadSnapshotIdentity: () => "ready",
  prepareSubagentSessionListReadCache: async () => {},
}));
let entry: SubagentRunRecord;
beforeEach(() => {
  owner.cancel.mockReset();
  entry = createSubagentRunRecord({ runId: "native-one", generation: 1 });
  owner.runs = [entry];
});
const tool = createSubagentsTool({
  config: {},
  agentId: "main",
  agentSessionKey: "agent:main:main",
});
describe("subagents native run contract", () => {
  it("refuses a wait call at schema validation and names agents_wait with ids", () => {
    expect(() =>
      validateToolArguments(tool, {
        type: "toolCall",
        id: "call-1",
        name: tool.name,
        arguments: { action: "wait", runIds: [entry.runId] },
      }),
    ).toThrow(
      /- action: must be equal to one of the allowed values \("list", "cancel"\)\..*agents_wait.* ids/u,
    );
  });
  it("names agents_wait with ids when Code Mode sends a wait call", async () => {
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
    const runtime = new ToolSearchRuntime(
      { catalogRef },
      resolveToolSearchConfig({ tools: { toolSearch: true } }),
      { validateInput: true },
    );
    await expect(
      runtime.callExactValue(
        "openclaw:core:subagents",
        { action: "wait", runIds: [entry.runId] },
        { recoverySurface: "catalog" },
      ),
    ).rejects.toThrow(/action: must be equal to one of the allowed values.*agents_wait.* ids/u);
  });
  it("never lets a revoked controller selection cancel after an await", async () => {
    owner.cancel.mockImplementation(
      async (_params: unknown, control: { assertCurrent: () => void }) => {
        control.assertCurrent();
        owner.runs = [];
        await Promise.resolve();
        control.assertCurrent();
      },
    );
    await expect(tool.execute("cancel", { action: "cancel", runId: entry.runId })).rejects.toThrow(
      "cancellation owner changed",
    );
  });
});

it("rejects invalid metadata selections before they can list content or cancel a run", async () => {
  for (const args of [
    { action: "cancel", runId: entry.runId, metadataOnly: true },
    { action: "list", runId: entry.runId, metadataOnly: "true" },
    { action: "list", runId: entry.runId, expectedGeneration: 1 },
    { action: "list", metadataOnly: true },
  ]) {
    await expect(tool.execute("invalid", args)).rejects.toThrow(/metadataOnly|runId/);
  }
  expect(owner.cancel).not.toHaveBeenCalled();
});
