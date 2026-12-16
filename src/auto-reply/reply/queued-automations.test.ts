import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { finalizeAgentTools } from "../../agents/agent-tools.finalize.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "../../agents/tool-search-catalog.js";
import { ToolSearchRuntime } from "../../agents/tool-search-runtime.js";
import { createToolSearchTools, resolveToolSearchConfig } from "../../agents/tool-search.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { withCronManagementCaller } from "../../agents/tools/cron-tool.management.test-support.js";
import * as gateway from "../../agents/tools/gateway.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { bindQueuedPersonalCronEditor } from "./get-reply-run.cron-requester.js";

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

function queuedEditor(runId: string) {
  const owner = createTestOperatorAuthority({
    profileId: "alice",
    canonicalIdentity: { profileId: "alice" },
    scopes: ["operator.admin"],
  });
  return expectDefined(bindQueuedPersonalCronEditor("alice")?.(runId, owner), "queued editor");
}

it("describes only personal edits on a queued message, then restores discovery on a fresh turn", async () => {
  const runId = "queued";
  const agentSessionKey = "agent:main:control-ui";
  const capability = queuedEditor(runId);
  const catalogRef = createToolSearchCatalogRef();
  const config = { tools: { toolSearch: true } };
  const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config), {
    validateInput: true,
  });
  const dispatch = expectDefined(
    createToolSearchTools({ config, catalogRef }).find((t) => t.name === "dispatch_action"),
    "dispatch",
  );
  const call = (action: string) =>
    dispatch.execute(action, {
      id: "automations",
      args: { action, jobId: "reminder", ...(action === "run" ? { runMode: "force" } : {}) },
    });
  const page = { total: 0, offset: 0, limit: 50, hasMore: false, nextOffset: null };
  using calls = vi
    .spyOn(gateway, "callGatewayTool")
    .mockResolvedValueOnce({ jobs: [], ...page })
    .mockResolvedValueOnce({
      id: "reminder",
      name: "Reminder",
      createdAtMs: 1,
      updatedAtMs: 1,
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Check" },
      state: {},
    })
    .mockResolvedValueOnce({ entries: [], ...page });
  const direct = createCronTool({ agentSessionKey });
  await runWithCronCreatorAuthorityCapability(capability, async () => {
    const tool = createCronTool({ runId, agentSessionKey });
    expect(tool.parameters).toEqual(direct.parameters);
    expect(tool.description).toBe(direct.description);
    const tools = finalizeAgentTools({ tools: [tool], config, hookContext: {} });
    registerHeadlessToolSearchCatalog({ catalogRef, tools });
    const [hit] = await runtime.search("automations", { limit: 1 });
    expect(hit?.description).toContain("list, get, update");
    expect(hit?.input).not.toMatch(/\bruns?\b/);
    const listed = await runtime.describe("automations");
    expect(listed.parameters).toHaveProperty("properties.action.enum", ["list", "get", "update"]);
    expect(listed.description).not.toContain("run jobId");
    expect(listed.description).not.toContain("Before add");
    expect((await call("list")).details).toMatchObject({
      result: {
        details: { scope: "caller", scopeHint: expect.stringMatching(/list, get, update/) },
      },
    });
    await call("get");
    await expect(call("run")).rejects.toThrow(/queued.*idle.*Automations → Run now/i);
    await expect(call("runs")).rejects.toThrow(/queued.*idle/i);
    expect(calls.mock.calls.map(([method]) => method)).toEqual(["cron.list", "cron.get"]);
  });
  await withCronManagementCaller(
    "fresh",
    async () => {
      registerHeadlessToolSearchCatalog({
        catalogRef,
        tools: [createCronTool({ runId: "fresh", agentSessionKey })],
      });
      expect((await runtime.describe("automations")).parameters).toHaveProperty(
        "properties.action.enum",
        expect.arrayContaining(["run", "runs"]),
      );
      await call("runs");
      expect(calls.mock.calls.at(-1)?.[0]).toBe("cron.runs");
    },
    "channel-owner",
  );
});

it("intersects personal discovery with configured policy without attributing policy denials to the queue", async () => {
  const config = {
    tools: { gatewayPolicy: { allow: ["automations"], actions: { automations: ["list"] } } },
  };
  setRuntimeConfigSnapshot(config);
  const runId = "restricted";
  const capability = queuedEditor(runId);
  await runWithCronCreatorAuthorityCapability(capability, async () => {
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [createCronTool({ runId, config })] });
    const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config));
    const listed = await runtime.describe("automations");
    expect(listed.parameters).toHaveProperty("properties.action.enum", ["list"]);
    expect(listed.description).not.toMatch(/get|update/);
    await expect(runtime.call("automations", { action: "run", jobId: "reminder" })).rejects.toThrow(
      /Gateway tool policy denies/,
    );
  });
});

it("omits the catalog entry when policy allows only an unavailable action", async () => {
  const runId = "empty";
  const config = { tools: { gatewayPolicy: { allow: ["cron"], actions: { cron: ["run"] } } } };
  setRuntimeConfigSnapshot(config);
  await runWithCronCreatorAuthorityCapability(queuedEditor(runId), async () => {
    const catalogRef = createToolSearchCatalogRef();
    registerHeadlessToolSearchCatalog({ catalogRef, tools: [createCronTool({ runId, config })] });
    const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config));
    expect(runtime.all()).toEqual([]);
  });
});

it.each([true, undefined] as const)(
  "reports personal access without assuming the message was queued (creation: %s)",
  async (create) => {
    const runId = "personal";
    const capability = expectDefined(
      createCronCreatorAuthorityCapability(
        runId,
        { kind: "unknown" },
        undefined,
        undefined,
        undefined,
        create,
        { personalProfileId: "alice", personalEditsOnly: true },
      ),
      "personal editor",
    );
    await runWithCronCreatorAuthorityCapability(capability, async () => {
      const tool = createCronTool({ runId });
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] });
      const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig({}));
      const listed = await runtime.describe("automations");
      expect(listed.parameters).toHaveProperty(
        "properties.action.enum",
        create ? ["list", "get", "update", "plan", "add"] : ["list", "get", "update"],
      );
      expect(listed.description).not.toMatch(/queued|policy/i);
      expect(listed.description).toContain("never recreate a known one");
      if (create) {
        expect(listed.description).toContain("then add each with position");
      }
      await expect(tool.execute("history", { action: "runs", jobId: "reminder" })).rejects.toThrow(
        /^I did not read the run history\. This turn.*Automations page/,
      );
    });
  },
);
