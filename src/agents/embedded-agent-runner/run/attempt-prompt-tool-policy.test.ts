import { vi, expect, it } from "vitest";
import * as hostHookState from "../../../plugins/host-hook-state.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { markAgentToolExecutionUnavailable } from "../../agent-tool-availability.js";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import {
  applyToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  type ToolSearchCatalogEntry,
  type ToolSearchCatalogRef,
} from "../../tool-search.js";
import { resolvePromptBuildHookResult } from "./attempt-prompt-helpers.js";
import {
  applyResolvedToolPromptFinalizer,
  createPromptBuildToolPolicy,
} from "./attempt-prompt-support.js";

const named = (...names: string[]) => names.map((name) => ({ name }));

function catalog(tools: { name: string }[]): ToolSearchCatalogRef {
  return {
    current: {
      entries: tools.map(
        (tool) =>
          ({
            id: tool.name,
            source: "openclaw",
            name: tool.name,
            description: "",
            tool,
          }) as ToolSearchCatalogEntry,
      ),
      counterScope: "permissions",
      searchCount: 0,
      describeCount: 0,
      callCount: 0,
    },
  };
}

function createPolicyFixture(
  activeToolNames: string[],
  tools = named(...activeToolNames),
  catalogRef?: ToolSearchCatalogRef,
  forceToolNames?: string[],
) {
  let names = [...activeToolNames];
  const session = {
    getActiveToolNames: () => [...names],
    getToolDefinition: (name: string): ReturnType<typeof createStubTool> | undefined =>
      createStubTool(name),
    setActiveToolsByName: (next: string[]) => void (names = [...next]),
  };
  const params = {
    session,
    effectiveTools: named(...names),
    uncompactedEffectiveTools: tools,
    tools,
    catalogRef,
    forceToolNames,
    codeModeControlsEnabled: false,
  };
  return { session, policy: createPromptBuildToolPolicy(params) };
}

function expectSurface(
  result: ReturnType<typeof createPromptBuildToolPolicy>["current"],
  names: string[],
  callableNames: string[],
) {
  expect(result).toMatchObject({
    activeToolNames: names,
    effectiveTools: named(...names),
    callableToolNames: callableNames,
    uncompactedEffectiveTools: named(...callableNames),
    tools: named(...callableNames),
  });
}

function finalize(activeToolNames: string[]) {
  return applyResolvedToolPromptFinalizer({
    prompt: "cron",
    activeToolNames,
    finalize: ({ prompt, messageToolAvailable }) => `${prompt}:${messageToolAvailable}`,
  });
}

it.each(["before", "after"] as const)(
  "keeps hook-denied tools fenced when the hook resolves %s a permission change",
  (hookTiming) => {
    const oldRead = { name: "read", generation: "old" };
    const tools = [oldRead];
    const catalogRef = catalog([oldRead]);
    const { session, policy } = createPolicyFixture(["tool_search"], tools, catalogRef);
    if (hookTiming === "before") {
      policy.apply(["read"]);
    }

    const freshRead = { name: "read", generation: "new" };
    const freshWrite = { name: "write", generation: "new" };
    const freshExec = { name: "exec", generation: "new" };
    tools.splice(0, tools.length, freshRead, freshWrite, freshExec);
    catalogRef.current!.entries = catalog(tools).current!.entries;
    session.setActiveToolsByName(["tool_search"]);
    policy.refresh();
    if (hookTiming === "after") {
      policy.apply(["read"]);
    }

    expect(policy.current.tools).toEqual([freshRead]);
    expect(catalogRef.current!.entries.map((entry) => entry.tool)).toEqual([freshRead]);
    expect(session.getActiveToolNames()).toEqual(["tool_search"]);

    policy.apply(["write"]);
    expect(catalogRef.current!.entries.map((entry) => entry.tool)).toEqual([freshWrite]);
  },
);

it.each([
  { active: ["tool_search", "message"], allow: [], force: [], expected: [] },
  { active: ["message", "read"], allow: [], force: ["message"], expected: ["message"] },
  { active: ["read"], allow: ["exec"], force: [], expected: [] },
])(
  "intersects hook $allow and host $active while retaining $force",
  ({ active, allow, force, expected }) => {
    const tools = named(...active);
    const catalogRef = catalog(tools);
    const { session, policy } = createPolicyFixture(active, tools, catalogRef, force);
    const result = policy.apply(allow);
    expectSurface(result, active, expected);
    expect(catalogRef.current?.entries.map((entry) => entry.name)).toEqual(expected);
    expect(session.getActiveToolNames()).toEqual(active);
    expect(finalize(result.callableToolNames)).toBe(
      `cron:${expected.some((name) => name === "message")}`,
    );
  },
);

it("reports the prompt hook's own allowlist, not decision pruning or refreshes", () => {
  const seen: Array<string[] | undefined> = [];
  const names = ["exec", "read"];
  const policy = createPromptBuildToolPolicy({
    session: {
      getActiveToolNames: () => [...names],
      getToolDefinition: (name: string) => createStubTool(name),
      setActiveToolsByName: () => {},
    },
    effectiveTools: named(...names),
    uncompactedEffectiveTools: named(...names),
    tools: named(...names),
    codeModeControlsEnabled: false,
    onToolsAllow: (toolsAllow) => seen.push(toolsAllow),
  });

  const applyPromptToolsAllow = policy.apply;
  applyPromptToolsAllow(undefined, true);
  policy.refresh();
  applyPromptToolsAllow(["exec"]);

  expect(seen).toEqual([undefined, ["exec"]]);
});

it("leaves a listed tool the turn refuses out of the callable guidance", () => {
  const { session, policy } = createPolicyFixture(["message", "read"]);
  const refused = markAgentToolExecutionUnavailable(createStubTool("message"));
  session.getToolDefinition = (name: string) =>
    name === "message" ? refused : createStubTool(name);
  const result = policy.apply(undefined);
  expect(result.activeToolNames).toEqual(["message", "read"]);
  expect(result.callableToolNames).toEqual(["read"]);
  expect(finalize(result.callableToolNames)).toBe("cron:false");
});

it("leaves a cataloged tool the turn refuses out of the callable guidance", () => {
  const tools = [markAgentToolExecutionUnavailable(createStubTool("exec")), createStubTool("read")];
  const { session, policy } = createPolicyFixture(["tool_search"], tools, catalog(tools));
  session.getToolDefinition = (name: string) =>
    name === "tool_search" ? createStubTool(name) : undefined;
  const result = policy.apply(undefined);
  expect(result.callableToolNames).toContain("read");
  expect(result.callableToolNames).not.toContain("exec");
});

it("keeps cataloged plugin tools allowed through the plugin group", () => {
  const pluginTool = createStubTool("plugin_lookup");
  setPluginToolMeta(pluginTool, { pluginId: "example", optional: false });
  const catalogRef = catalog([pluginTool]);
  const result = createPolicyFixture(["tool_search"], [pluginTool], catalogRef).policy.apply([
    "group:plugins",
  ]);

  expect(result.activeToolNames).toEqual(["tool_search"]);
  expect(result.effectiveTools).toEqual([{ name: "tool_search" }]);
  expect(catalogRef.current?.entries.map((entry) => entry.name)).toEqual(["plugin_lookup"]);
});

it("preserves an explicit empty per-turn tool allowlist", async () => {
  using _ = vi
    .spyOn(hostHookState, "drainPluginNextTurnInjectionContext")
    .mockResolvedValue({ queuedInjections: [] });
  const result = await resolvePromptBuildHookResult({
    config: {},
    prompt: "answer without tools",
    messages: [],
    hookCtx: { sessionKey: "agent:main:main" },
    hookRunner: {
      hasHooks: (name) => name === "before_prompt_build",
      runBeforePromptBuild: vi.fn(async () => ({ toolsAllow: [] })),
    },
  });
  expect(result.toolsAllow).toEqual([]);
});

it("narrows and restores direct-call guidance for selector-excluded tools across prompt policies", async () => {
  const browser = createStubTool("browser");
  const lookup = createStubTool("lookup");
  const catalogRef = createToolSearchCatalogRef();
  const config = { tools: { toolSearch: { enabled: true, exclude: [{ name: "browser" }] } } };
  const controls = createToolSearchTools({ config, catalogRef });
  const compacted = applyToolSearchCatalog({
    tools: [...controls, browser, lookup],
    config,
    catalogRef,
  });
  let activeToolNames = compacted.tools.map((tool) => tool.name);
  const definitions = toToolDefinitions(compacted.tools);
  const policy = createPromptBuildToolPolicy({
    session: {
      getActiveToolNames: () => activeToolNames,
      getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
      setActiveToolsByName: (names) => {
        activeToolNames = names;
      },
    },
    effectiveTools: compacted.tools,
    uncompactedEffectiveTools: [browser, lookup],
    tools: compacted.tools,
    catalogRef,
    codeModeControlsEnabled: false,
  });
  const describeControl = compacted.tools.find((tool) => tool.name === "tool_describe")!;
  const dispatchControl = compacted.tools.find((tool) => tool.name === "dispatch_action")!;

  await expect(describeControl.execute("desc-1", { id: "browser" })).rejects.toThrow(
    "Call it directly by its declared name",
  );
  await expect(dispatchControl.execute("call-1", { id: "browser", args: {} })).rejects.toThrow(
    "Call it directly by its declared name",
  );

  policy.apply(["lookup"]);
  await expect(describeControl.execute("desc-2", { id: "browser" })).rejects.toThrow(
    "Unknown tool id: browser",
  );
  await expect(dispatchControl.execute("call-2", { id: "browser", args: {} })).rejects.toThrow(
    "Unknown tool id: browser",
  );

  policy.apply(undefined);
  await expect(describeControl.execute("desc-3", { id: "browser" })).rejects.toThrow(
    "Call it directly by its declared name",
  );
  await expect(dispatchControl.execute("call-3", { id: "browser", args: {} })).rejects.toThrow(
    "Call it directly by its declared name",
  );
});
