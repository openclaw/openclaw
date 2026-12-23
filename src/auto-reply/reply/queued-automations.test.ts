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

function catalog() {
  const catalogRef = createToolSearchCatalogRef();
  const config = { tools: { toolSearch: true } };
  const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config), {
    validateInput: true,
  });
  const dispatch = expectDefined(
    createToolSearchTools({ config, catalogRef }).find((tool) => tool.name === "dispatch_action"),
    "dispatch",
  );
  return {
    runtime,
    register: (tool: ReturnType<typeof createCronTool>) =>
      registerHeadlessToolSearchCatalog({ catalogRef, tools: [tool] }),
    call: (action: string, id = "automations") =>
      dispatch.execute(action, { id, args: { action, jobId: "reminder" } }),
  };
}

it("lists the queued owner's actions and restores management on the next turn", async () => {
  const { runtime, register, call } = catalog();
  const agentSessionKey = "agent:main:control-ui";
  const page = { total: 0, offset: 0, limit: 50, hasMore: false, nextOffset: null };
  using calls = vi
    .spyOn(gateway, "callGatewayTool")
    .mockResolvedValueOnce({ jobs: [], ...page })
    .mockResolvedValue({ entries: [], ...page });
  await runWithCronCreatorAuthorityCapability(queuedEditor("queued"), async () => {
    const tool = createCronTool({ runId: "queued", agentSessionKey });
    const direct = createCronTool({ agentSessionKey });
    expect(tool.parameters).toEqual(direct.parameters);
    expect(tool.description).toBe(direct.description);
    const [wrapped] = finalizeAgentTools({ tools: [tool], config: {}, hookContext: {} });
    register(expectDefined(wrapped, "wrapped tool"));
    const [hit] = await runtime.search("automations", { limit: 1 });
    expect(hit?.description).toContain("list, get, update, run, runs");
    const listed = await runtime.describe("automations");
    expect(listed.parameters).toHaveProperty("properties.action.enum", [
      "list",
      "get",
      "update",
      "run",
      "runs",
    ]);
    expect(listed.description).not.toMatch(/remove jobId|Before add|"action":"(?:plan|add)"/);
    expect(listed.description).toContain("copy the local clock time, no Z, no UTC conversion");
    expect(listed.description).toContain('runMode:"force"');
    expect((await call("list")).details).toMatchObject({
      result: {
        details: {
          scope: "caller",
          scopeHint: expect.stringMatching(/queued.*list, get, update, run, runs/i),
        },
      },
    });
    await call("runs");
    await expect(call("remove")).rejects.toThrow(/queued.*idle/i);
    expect(calls.mock.calls.map(([method]) => method)).toEqual(["cron.list", "cron.runs"]);
  });
  await withCronManagementCaller(
    "fresh",
    async () => {
      register(createCronTool({ runId: "fresh", agentSessionKey }));
      const listed = await runtime.describe("automations");
      expect(listed.parameters).toHaveProperty(
        "properties.action.enum",
        expect.arrayContaining(["add", "remove", "run", "runs"]),
      );
      expect(listed.description).not.toContain("queued");
      await call("runs");
      expect(calls).toHaveBeenCalledTimes(3);
    },
    "channel-owner",
  );
});

it.each([
  { actions: ["list", "remove"] },
  { actions: ["list", "run", "remove"] },
  { actions: ["remove"] },
])("respects Gateway policy for personal actions: $actions", async ({ actions }) => {
  const config = { tools: { gatewayPolicy: { allow: ["cron"], actions: { cron: actions } } } };
  setRuntimeConfigSnapshot(config);
  const { runtime, register, call } = catalog();
  await runWithCronCreatorAuthorityCapability(queuedEditor("restricted"), async () => {
    register(createCronTool({ runId: "restricted", config }));
    if (actions.includes("list")) {
      const listed = await runtime.describe("automations");
      expect(listed.parameters).toHaveProperty(
        "properties.action.enum",
        actions.filter((action) => action !== "remove"),
      );
      expect(listed.description).not.toMatch(/update|remove|with runs|runs jobId/);
      expect(listed.description.includes("runMode")).toBe(actions.includes("run"));
    } else {
      expect(runtime.all()).toEqual([]);
      expect(await runtime.search("automations")).toEqual([]);
    }
    await expect(call("remove", "openclaw:core:automations")).rejects.toThrow(/queued.*idle/i);
    await expect(call("runs")).rejects.toThrow(/Invalid arguments/);
  });
});

it.each([true, false])(
  "keeps scheduling guidance for invited creators (triggers: %s)",
  async (enabled) => {
    const capability = expectDefined(
      createCronCreatorAuthorityCapability(
        "invited",
        { kind: "unknown" },
        undefined,
        undefined,
        undefined,
        true,
        { personalProfileId: "alice", personalEditsOnly: true },
      ),
      "invited creator",
    );
    await runWithCronCreatorAuthorityCapability(capability, async () => {
      const { runtime, register, call } = catalog();
      register(createCronTool({ runId: "invited", config: { cron: { triggers: { enabled } } } }));
      const listed = await runtime.describe("automations");
      expect(listed.parameters).toHaveProperty("properties.action.enum", [
        "list",
        "get",
        "update",
        "run",
        "runs",
        "plan",
        "add",
      ]);
      expect(listed.description).toContain("Before add");
      expect(listed.description).toContain(
        enabled ? "For entirely mechanical work" : "never model-poll or silently substitute",
      );
      expect(listed.description).not.toMatch(/queued|remove jobId/);
      await expect(call("remove")).rejects.toThrow(/personal.*Automations page/i);
    });
  },
);
