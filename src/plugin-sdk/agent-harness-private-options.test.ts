import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { createOpenClawCodingToolsInternalAsync } from "../agents/agent-tools.async.js";
import * as toolSurfaceCore from "../agents/harness/tool-surface-bridge.js";
import { resolveBuiltInModelProfile } from "../agents/model-profiles/built-in.js";
import * as pluginTools from "../agents/openclaw-plugin-tools.js";
import type { OpenClawToolsOptions as CoreTools } from "../agents/openclaw-tools.types.js";
import { createStubTool } from "../agents/test-helpers/agent-tool-stubs.js";
import { createPluginOnlyToolConstructionPlan } from "../agents/test-helpers/tool-construction-plan.js";
import { prepareAgentToolSurfacePresentation } from "../agents/tool-surface-model-plan.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import {
  applyEmbeddedAttemptToolsAllow as filterRunTools,
  buildEmbeddedAttemptToolRunContext,
  resolveEmbeddedAttemptToolConstructionPlan,
} from "./agent-harness-runtime.js";
import type * as Harness from "./agent-harness-runtime.js";
import {
  applyEmbeddedToolGrant,
  createAgentHarnessToolSurfaceRuntime as createSync,
  createAgentHarnessToolSurfaceRuntimeAsync as createAsync,
  getInternalToolResultContentSource,
  isActiveTurnTainted,
  messageTaintsTurn,
  withAssistantTurnTaint,
  withToolResultContentSource,
  type AgentHarnessToolSurfaceRuntime as Surface,
  type AgentHarnessToolSurfaceRuntimeParams as SurfaceParams,
} from "./agent-harness-tool-runtime.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsAsync } from "./agent-harness.js";
import type { createAgentHarnessHostCapabilitiesForTest } from "./plugin-test-runtime.js";

type PrivateControls = "disableToolSearch" | "sessionReadScopeKey";
type Options<F extends (...args: never[]) => unknown> = NonNullable<Parameters<F>[0]>;
type Tools = Options<typeof createOpenClawCodingTools>;
type AsyncTools = Options<typeof createOpenClawCodingToolsAsync>;
type Attempts = [
  Harness.AgentHarnessAttemptParams,
  Harness.AgentHarnessAttemptParamsV2,
  Harness.AgentHarnessAttemptParamsV3,
  Harness.EmbeddedRunAttemptParams,
  Harness.EmbeddedRunAttemptParamsV2,
  Harness.EmbeddedRunAttemptParamsV3,
];
type KeysIn<T extends unknown[], K extends PropertyKey> = {
  [I in keyof T]: Extract<keyof T[I], K>;
}[number];
const execute = async () => ({ content: [], details: {} });
const factories = { sync: createSync, async: createAsync };
async function surface(mode: "sync" | "async", config: SurfaceParams["config"]) {
  const params: SurfaceParams = { modelToolsEnabled: true, config, executeTool: execute };
  const runtime: Surface = await factories[mode](params);
  onTestFinished(runtime.cleanup);
  return runtime;
}

it("lets installed Copilot harnesses record a web turn without stamping the transcript", () => {
  const result = { role: "toolResult", toolName: "web_fetch" };
  const message = withToolResultContentSource(result, "network");
  expect(message).toEqual({ role: "toolResult", toolName: "web_fetch" });
  expect(getInternalToolResultContentSource(message)).toBeUndefined();
  expect(messageTaintsTurn(message)).toBe(false);
  expect(isActiveTurnTainted([message])).toBe(false);
  expect(withAssistantTurnTaint({ role: "assistant" }, true)).toEqual({ role: "assistant" });
});

it("keeps host-owned controls out of public attempt and tool inputs", () => {
  expectTypeOf<NonNullable<Attempts[number]["pluginRuntimeRefreshPending"]>>().toEqualTypeOf<
    () => boolean
  >();
  type HookContext = NonNullable<Parameters<typeof Harness.runBeforeToolCallHook>[0]["ctx"]>;
  expectTypeOf<HookContext>().not.toHaveProperty("operationalRunInstance");
  type ToolFacts =
    | "onReadAudio"
    | "recordedInputProvenance"
    | "requesterThinkingExplicit"
    | "toolPolicyScope"
    | "sessionEventSteerEligible";
  expectTypeOf<KeysIn<[Tools, AsyncTools, CoreTools], ToolFacts>>().toEqualTypeOf<never>();
  expectTypeOf<KeysIn<Attempts, "thinkingExplicit">>().toEqualTypeOf<never>();
  expectTypeOf<KeysIn<Attempts, "blindPrompt">>().toEqualTypeOf<never>();
  expectTypeOf<Pick<SurfaceParams, "trigger">>().toEqualTypeOf<{
    trigger?: Harness.AgentHarnessAttemptParamsV2["trigger"];
  }>();
  type HostTools = Options<NonNullable<Attempts[1]["hostCapabilities"]["createToolSurface"]>>;
  type HostTest = Parameters<typeof createAgentHarnessHostCapabilitiesForTest>[0]["attempt"];
  type Inputs = [...Attempts, SurfaceParams, Tools, HostTools, HostTest];
  expectTypeOf<KeysIn<Inputs, PrivateControls>>().toEqualTypeOf<never>();
  expectTypeOf<KeysIn<[SurfaceParams], "preparedToolOverrideAllowlist">>().toEqualTypeOf<never>();
  expectTypeOf<Surface>().not.toHaveProperty("plan");
  expectTypeOf<
    KeysIn<
      [
        ...Attempts,
        Tools,
        AsyncTools,
        HostTools,
        Options<typeof buildEmbeddedAttemptToolRunContext>,
      ],
      "exactToolGrant"
    >
  >().toEqualTypeOf<never>();
  type Builders =
    | typeof buildEmbeddedAttemptToolRunContext
    | typeof resolveEmbeddedAttemptToolConstructionPlan;
  expectTypeOf<ReturnType<Builders>["runtimeToolAllowlist"]>().toEqualTypeOf<
    string[] | undefined
  >();
  type CodingFactories = typeof createOpenClawCodingTools | typeof createOpenClawCodingToolsAsync;
  expectTypeOf<Options<CodingFactories>["runtimeToolAllowlist"]>().toEqualTypeOf<
    string[] | undefined
  >();
  type Wrapper<F extends (...args: never[]) => unknown> = (...args: Parameters<F>) => ReturnType<F>;
  expectTypeOf<Wrapper<typeof createOpenClawCodingTools>>().toExtend<
    typeof createOpenClawCodingTools
  >();
  expectTypeOf<Wrapper<typeof createOpenClawCodingToolsAsync>>().toExtend<
    typeof createOpenClawCodingToolsAsync
  >();
  type Factories = typeof createSync | typeof createAsync;
  type LegacyNames = readonly string[] | undefined;
  expectTypeOf<Options<Factories>["runtimeToolAllowlist"]>().toEqualTypeOf<LegacyNames>();
  expectTypeOf<Options<Factories>["toolsAllow"]>().toEqualTypeOf<LegacyNames>();
  expectTypeOf<Awaited<ReturnType<Factories>>["runtimeToolAllowlist"]>().toEqualTypeOf<
    string[] | undefined
  >();
  type Selectors = NonNullable<NonNullable<Surface["toolSearchConfig"]>["include"]>;
  expectTypeOf<Selectors>().not.toHaveProperty("push");
  expectTypeOf<Selectors[number]>().toEqualTypeOf<Readonly<Selectors[number]>>();
  type CompactOptions = NonNullable<Parameters<Surface["compactTools"]>[1]>;
  expectTypeOf<CompactOptions>().not.toHaveProperty("prepared");
  type Hooks = "onProgressCardPlanSaved" | "onWebSearchConfiguration";
  expectTypeOf<KeysIn<[Tools], Hooks>>().toEqualTypeOf<never>();
  expectTypeOf<AsyncTools>().not.toHaveProperty("onWebSearchConfiguration");
});

it("preserves explicitly allowed tools in an asynchronously prepared lean surface", async () => {
  const runtime = await surface("async", {
    agents: { defaults: { experimental: { localModelLean: true } } },
    tools: { allow: ["browser"], codeMode: false, toolSearch: false },
  });
  const tools = ["browser", "tts"].map((name) => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute,
  }));
  expect(runtime.compactTools(tools).tools.map((tool) => tool.name)).toEqual(["browser"]);
});

it.each(["sync", "async"] as const)("projects only public %s controls", async (mode) => {
  using create = vi.spyOn(toolSurfaceCore, "createAgentHarnessToolSurfaceRuntimeCore");
  const runtime = await surface(mode, {
    tools: {
      toolSearch: {
        mode: "directory",
        searchDefaultLimit: 3,
        maxSearchLimit: 4,
        include: [{ name: "read" }],
      },
    },
  });
  const internal = expectDefined(create.mock.results[0]?.value, "core surface");
  using compact = vi.spyOn(internal, "compactTools");
  const publicOptions = { hookContext: { agentId: "sdk-public" }, localModelLeanApplied: true };
  const options = { ...publicOptions, prepared: { preserveToolNames: ["browser"] } };
  const result = runtime.compactTools([], options);
  expect(runtime).not.toHaveProperty("plan");
  expect(runtime.toolSearchConfig).toEqual(internal.plan.toolSearchConfig);
  expect(runtime.toolSearchConfig).toMatchObject({
    enabled: true,
    mode: "directory",
    searchDefaultLimit: 3,
    maxSearchLimit: 4,
    include: [{ name: "read" }],
  });
  expect(Object.isFrozen(runtime.toolSearchConfig?.include)).toBe(true);
  expect(Object.isFrozen(runtime.toolSearchConfig?.include?.[0])).toBe(true);
  expect(compact).toHaveBeenCalledExactlyOnceWith([], publicOptions);
  expect(Object.keys(result)).toEqual(["tools", "promptToolPolicy"]);
});

it.each(["sync", "async"] as const)(
  "validates supplied profile limits at %s SDK intake",
  async (mode) => {
    const profile = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });
    for (const field of ["searchDefaultLimit", "maxSearchLimit"] as const) {
      for (const value of [0, 1.5]) {
        await expect(
          Promise.resolve().then(() =>
            factories[mode]({
              modelToolsEnabled: true,
              executeTool: execute,
              config: { tools: { codeMode: false } },
              runtimePlan: {
                modelProfile: {
                  ...profile,
                  toolSearch: {
                    ...profile.toolSearch,
                    defaults: { ...profile.toolSearch.defaults, [field]: value },
                  },
                },
              },
            }),
          ),
        ).rejects.toMatchObject({
          issues: expect.arrayContaining([expect.objectContaining({ path: [field] })]),
        });
      }
    }
  },
);

it.each(["sync", "async"] as const)(
  "bounds and detaches supplied profile limits at %s SDK intake",
  async (mode) => {
    const profile = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });
    const defaults = {
      ...profile.toolSearch.defaults,
      searchDefaultLimit: 90,
      maxSearchLimit: 100,
    };
    const runtime = await factories[mode]({
      modelToolsEnabled: true,
      executeTool: execute,
      config: { tools: { codeMode: false } },
      runtimePlan: {
        modelProfile: { ...profile, toolSearch: { ...profile.toolSearch, defaults } },
      },
    });
    onTestFinished(runtime.cleanup);
    defaults.searchDefaultLimit = 3;
    defaults.maxSearchLimit = 4;
    expect(runtime.toolSearchConfig).toMatchObject({ searchDefaultLimit: 50, maxSearchLimit: 50 });
    expect(Object.isFrozen(runtime.toolSearchConfig)).toBe(true);
  },
);

it.each([false, true])(
  "keeps discovery controls out of exact grants with prepared surface %s",
  async (prepared) => {
    const config = { tools: { codeMode: false, toolSearch: true } } as const;
    const grant = { mode: "exact" as const, allow: ["read"] };
    const runtime = await createAsync({
      modelToolsEnabled: true,
      config,
      presentation: prepared
        ? prepareAgentToolSurfacePresentation({
            config,
            toolsEnabled: true,
            isRawModelRun: false,
            forceDirectMessageTool: false,
          })
        : undefined,
      ...(prepared ? { toolsAllow: grant } : { runtimeToolAllowlist: grant }),
      executeTool: execute,
    });
    onTestFinished(runtime.cleanup);
    const tools = ["read", "skills_read", "write"].map(createStubTool);
    expect(runtime.compactTools(tools).tools.map((tool) => tool.name)).toEqual(["read"]);
  },
);

it.each([
  { runtime: ["*"], expected: ["read"] },
  { runtime: ["write"], expected: [] },
])(
  "keeps both the exact selection and the runtime limit $runtime",
  async ({ runtime, expected }) => {
    const result = await createAsync({
      modelToolsEnabled: true,
      executeTool: execute,
      toolsAllow: { mode: "exact", allow: ["read"] },
      runtimeToolAllowlist: runtime,
    });
    onTestFinished(result.cleanup);
    const tools = ["read", "skills_read", "write"].map(createStubTool);
    expect(
      applyEmbeddedToolGrant(tools, result.runtimeToolAllowlist).map((tool) => tool.name),
    ).toEqual(expected);
  },
);

it("keeps ordinary SDK selectors inert across tool preparation and filtering", () => {
  const tools = [{ name: "read" }, { name: "skills_read" }, { name: "=read" }];
  const context = buildEmbeddedAttemptToolRunContext({ toolsAllow: ["=read"] });
  const plan = resolveEmbeddedAttemptToolConstructionPlan({
    toolsEnabled: true,
    toolsAllow: context.runtimeToolAllowlist,
  });
  expect(filterRunTools(tools, plan.runtimeToolAllowlist)).toEqual([tools[2]]);
});

type HostOptions = Options<typeof createOpenClawCodingToolsInternalAsync>;
const steerFactories = {
  sync: async (options: HostOptions) => createOpenClawCodingTools(options),
  async: (options: HostOptions) => createOpenClawCodingToolsAsync(options),
  internal: (options: HostOptions) => createOpenClawCodingToolsInternalAsync(options),
};

it.each([
  ["sync", undefined],
  ["async", undefined],
  ["internal", true],
] as const)("accepts wake steering eligibility only from the host (%s)", async (mode, eligible) => {
  setRuntimeConfigSnapshot({});
  onTestFinished(clearRuntimeConfigSnapshot);
  let identity: ReturnType<typeof getGatewayToolCallerIdentity>;
  const tool = {
    ...createStubTool("file_fetch"),
    execute: async () => {
      identity = getGatewayToolCallerIdentity();
      return { content: [], details: {} };
    },
  };
  using resolveSync = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptions")
    .mockReturnValue([tool]);
  using resolveAsync = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
    .mockResolvedValue([tool]);
  const sessionKey = "agent:main:main";
  const tools = await steerFactories[mode]({
    agentId: "main",
    sessionKey,
    runSessionKey: sessionKey,
    runtimeToolAllowlist: ["file_fetch"],
    includeCoreTools: false,
    toolConstructionPlan: createPluginOnlyToolConstructionPlan(),
    sessionEventSteerEligible: true,
  });
  await tools.find((candidate) => candidate.name === "file_fetch")?.execute("tool-call", {});
  expect(mode === "sync" ? resolveSync : resolveAsync).toHaveBeenCalled();
  expect(identity).toBeDefined();
  expect(identity?.sessionEventSteerEligible).toBe(eligible);
});

it("reads host wake steering eligibility when the tool runs, after prompt narrowing", async () => {
  setRuntimeConfigSnapshot({});
  onTestFinished(clearRuntimeConfigSnapshot);
  const seen: Array<true | (() => boolean) | undefined> = [];
  const tool = {
    ...createStubTool("file_fetch"),
    execute: async () => {
      seen.push(getGatewayToolCallerIdentity()?.sessionEventSteerEligible);
      return { content: [], details: {} };
    },
  };
  using resolveAsync = vi
    .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
    .mockResolvedValue([tool]);
  const holder = { eligible: true };
  const sessionKey = "agent:main:main";
  const tools = await createOpenClawCodingToolsInternalAsync({
    agentId: "main",
    sessionKey,
    runSessionKey: sessionKey,
    runtimeToolAllowlist: ["file_fetch"],
    includeCoreTools: false,
    toolConstructionPlan: createPluginOnlyToolConstructionPlan(),
    sessionEventSteerEligible: () => holder.eligible,
  });
  const fileFetch = expectDefined(
    tools.find((candidate) => candidate.name === "file_fetch"),
    "file_fetch tool",
  );
  await fileFetch.execute("before-narrowing", {});
  holder.eligible = false;
  await fileFetch.execute("after-narrowing", {});

  expect(resolveAsync).toHaveBeenCalled();
  expect(seen).toEqual([true, undefined]);
});
