import { expectDefined } from "@openclaw/normalization-core";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as logger from "../../logger.js";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { buildPluginToolMetadataKey, setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createCanonicalAgentConfigFixture } from "../../test-utils/config-roster.js";
import {
  finalizeAgentToolAvailability,
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agent-tool-availability.js";
import { bindGatewayToolPolicyControl, copyAgentToolMetadata } from "../agent-tool-metadata.js";
import { createSandboxedEditTool, createSandboxedWriteTool } from "../agent-tools.read.js";
import { runWithAgentRingZeroTools } from "../agent-tools.ring-zero-context.js";
import { createApplyPatchTool } from "../apply-patch.js";
import { createMemoryPatchSandbox } from "../apply-patch.test-support.js";
import { markCodeModeControlTool } from "../code-mode-control-tools.js";
import { runUntilCompleted } from "../code-mode.test-support.js";
import { resolvePromptBuildHookResult } from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import { createPromptBuildToolPolicy } from "../embedded-agent-runner/run/attempt-prompt-support.js";
import { applyEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "../model-profiles/base.generated.js";
import * as builtInModelProfiles from "../model-profiles/built-in.js";
import { createParticipationTestAuthority } from "../participation-ceiling.test-support.js";
import { projectAgentToolDefinition } from "../prepared-tool-definition.js";
import { buildAgentSystemPromptParts } from "../system-prompt.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { attachToolAllowlistIntersection } from "../tool-policy.js";
import { TOOL_CALL_RAW_TOOL_NAME, createToolSearchTools } from "../tool-search.js";
import { prepareAgentToolSurfacePresentation } from "../tool-surface-model-plan.js";
import { createAgentsWaitTool } from "../tools/agents-wait-tool.js";
import { createSessionsSpawnTool } from "../tools/sessions-spawn-tool.js";
import {
  collectPluginToolRoutes,
  createAgentHarnessPromptToolPolicy,
} from "./prompt-tool-policy.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./tool-surface-bridge.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "./tool-surface-runtime.js";

type RuntimeOptions = Parameters<typeof createAgentHarnessToolSurfaceRuntimeCore>[0];
const runtimes: ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>[] = [];
function rawRuntime(params: Omit<RuntimeOptions, "modelToolsEnabled">) {
  const runtime = createAgentHarnessToolSurfaceRuntimeCore({ ...params, modelToolsEnabled: true });
  runtimes.push(runtime);
  return runtime;
}

function configuredRuntime(params: Omit<RuntimeOptions, "modelToolsEnabled">) {
  return rawRuntime({
    ...params,
    config: createCanonicalAgentConfigFixture(params.config).config,
  });
}

const tools = (names: string[]) => names.map(createStubTool);

function createRuntime(
  config: OpenClawConfig,
  options: Omit<RuntimeOptions, "config" | "modelToolsEnabled"> = {},
) {
  return configuredRuntime({
    config,
    executeTool: async () => ({ content: [], details: {} }),
    ...options,
  });
}
function searchTools(runtime: ReturnType<typeof rawRuntime>, withExecutor = false) {
  return createToolSearchTools({
    config: runtime.config,
    catalogRef: runtime.toolSearchCatalogRef,
    ...(withExecutor ? { executeTool: runtime.toolSearchCatalogExecutor } : {}),
  });
}
const toolNames = (items: ReturnType<typeof tools>) => items.map((tool) => tool.name);
const catalogNames = (runtime: ReturnType<typeof rawRuntime>) =>
  runtime.toolSearchCatalogRef?.current?.entries.map((entry) => entry.name);
const searchControlNames = ["tool_search", "tool_describe", "dispatch_action"];
const getTool = (items: ReturnType<typeof tools>, name: string) =>
  expectDefined(
    items.find((tool) => tool.name === name),
    name,
  );
function preparePresentation(
  params: Omit<
    Parameters<typeof prepareAgentToolSurfacePresentation>[0],
    "toolsEnabled" | "isRawModelRun" | "forceDirectMessageTool"
  >,
) {
  return prepareAgentToolSurfacePresentation({
    ...params,
    toolsEnabled: true,
    isRawModelRun: false,
    forceDirectMessageTool: false,
  });
}

afterEach(() => {
  for (const runtime of runtimes.splice(0).toReversed()) {
    runtime.cleanup();
  }
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

it("certifies plugin reads only from the concrete direct or dispatchable binding", () => {
  const tool = createStubTool("read_claim");
  const key = buildPluginToolMetadataKey("fixture", tool.name);
  const policy = (definitions: (typeof tool)[]) => collectPluginToolRoutes(definitions).get(key);
  expect(policy([tool])).toBeUndefined();
  setPluginToolMeta(tool, { pluginId: "fixture", optional: false });
  expect(policy([tool])).toBe("direct");
  expect(policy([tool, createStubTool(tool.name)])).toBeUndefined();
  const dispatcher = createStubTool("dispatch_action");
  const catalog = [
    {
      id: "openclaw:fixture:read_claim",
      name: tool.name,
      source: "openclaw" as const,
      sourceName: "fixture",
      description: tool.description,
      tool,
    },
  ];
  expect(collectPluginToolRoutes([dispatcher], catalog).get(key)).toBeUndefined();
  expect(
    collectPluginToolRoutes([bindGatewayToolPolicyControl(dispatcher)], catalog).get(key),
  ).toBe("dispatch");
  const executor = markCodeModeControlTool(createStubTool("exec"));
  const client = {
    ...catalog[0]!,
    source: "client" as const,
    id: "client:Read_Claim",
    name: "Read_Claim",
    tool: createStubTool("Read_Claim"),
  };
  expect(collectPluginToolRoutes([executor], [...catalog, client]).get(key)).toEqual({
    callableName: "read_claim",
  });
  setPluginToolMeta(tool, { pluginId: "fixture", optional: false, ownerUnverified: true });
  expect(collectPluginToolRoutes([dispatcher], catalog).get(key)).toBeUndefined();
});

describe("createAgentHarnessToolSurfaceRuntime", () => {
  it("gates discovery controls compaction adds for a participant outside its ceiling", async () => {
    const runtime = createAgentHarnessToolSurfaceRuntimeCore(
      {
        config: createCanonicalAgentConfigFixture({
          tools: { codeMode: false, toolSearch: { enabled: true, mode: "tools" } },
        }).config,
        modelToolsEnabled: true,
      },
      createParticipationTestAuthority({
        kind: "send",
        profileId: "participant",
        sessionKey: "agent:main:shared",
        tools: ["read"],
      }),
    );
    runtimes.push(runtime);
    const surface = runtime.compactTools(tools(["read", "fixture_target"]));
    const toolDescribe = expectDefined(
      surface.tools.find((tool) => tool.name === "tool_describe"),
      "listed tool_describe",
    );
    expect((await toolDescribe.execute("describe", { id: "read" })).details).toMatchObject({
      gated: true,
      participation: { status: "requestable", tool: "tool_describe" },
    });
  });

  it.each(["direct", "catalog"] as const)(
    "keeps refused %s definitions out of the callable guidance",
    (mode) => {
      const runtime = createRuntime({
        tools: {
          codeMode: false,
          toolSearch:
            mode === "catalog"
              ? { enabled: true, mode: "tools", include: [{ name: "refused_catalog" }] }
              : false,
        },
      });
      const refused = ["refused_direct", "refused_catalog"].map((name) => {
        const source = createStubTool(name);
        setPluginToolMeta(source, { pluginId: "fixture", optional: false });
        return markAgentToolExecutionUnavailable(
          copyAgentToolMetadata(source, gateAgentToolExecution(source, "Unavailable this turn")),
        );
      });
      const surface = runtime.compactTools([createStubTool("callable_direct"), ...refused]);
      const policy = surface.promptToolPolicy.apply();

      expect(policy.tools.map((tool) => tool.name)).toContain("refused_direct");
      if (mode === "catalog") {
        expect(catalogNames(runtime)).toContain("refused_catalog");
      } else {
        expect(policy.tools.map((tool) => tool.name)).toContain("refused_catalog");
      }
      expect(policy.callableToolNames).toContain("callable_direct");
      expect(policy.callableToolNames).not.toContain("refused_direct");
      expect(policy.callableToolNames).not.toContain("refused_catalog");
    },
  );

  it.each(["code-mode", "tool-search"] as const)(
    "does not count a hidden catalog behind execution-denied %s controls",
    async (mode) => {
      const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      const codeMode = mode === "code-mode";
      const runtime = createRuntime({
        tools: { codeMode, toolSearch: codeMode ? false : { enabled: true, mode: "tools" } },
      });
      const catalog = Array.from({ length: 65 }, (_, index) => createStubTool(`hidden_${index}`));
      const surface = runtime.compactTools(catalog);
      const deniedControls = surface.tools.map((tool) =>
        gateAgentToolExecution(tool, "outside requester authority"),
      );
      for (const control of deniedControls) {
        expect((await control.execute("denied-control", {})).details).toMatchObject({
          gated: true,
        });
      }
      const policy = createAgentHarnessPromptToolPolicy({
        tools: deniedControls,
        catalogRef: runtime.toolSearchCatalogRef,
        codeModeControlsEnabled: codeMode,
        diagnosticIdentity: { sessionKey: `agent:main:denied-controls-${mode}` },
      });
      const applied = policy.apply();
      expect(warn).not.toHaveBeenCalled();
      expect(applied.tools.map((tool) => tool.name)).toEqual(
        surface.tools.map((tool) => tool.name),
      );
      expect(applied.callableToolNames).toEqual([]);
      expect(runtime.toolSearchCatalogRef?.current?.entries).toHaveLength(65);
    },
  );

  it.each(["direct", "code-mode", "tool-search"] as const)(
    "warns once per session/catalog above 64 effective tools (%s)",
    (mode) => {
      const codeMode = mode === "code-mode";
      const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      const config: OpenClawConfig = {
        tools: {
          codeMode,
          toolSearch: mode === "tool-search" ? { enabled: true, mode: "tools" } : false,
        },
      };
      const sessionKey = `agent:main:large-catalog-${mode}`;
      const catalog = Array.from({ length: 65 }, (_, index) =>
        createStubTool(index === 0 ? "read" : `catalog_${index}`),
      );
      const compact = (key: string, selected = catalog) => {
        const surface = createRuntime(config, { sessionKey: key }).compactTools(selected);
        surface.promptToolPolicy.apply();
        return surface;
      };
      compact(sessionKey, catalog.slice(0, 64));
      compact(sessionKey, [
        ...catalog.slice(0, 64),
        gateAgentToolExecution(catalog[64]!, "not authorized"),
      ]);
      const restricted = createRuntime(config, { sessionKey }).compactTools(catalog);
      expect(warn).not.toHaveBeenCalled();
      restricted.promptToolPolicy.apply({
        toolsAllow: catalog.slice(0, 64).map((tool) => tool.name),
      });
      expect(warn).not.toHaveBeenCalled();
      const surface = compact(sessionKey);
      expect(surface.tools).toHaveLength(codeMode ? 2 : mode === "tool-search" ? 4 : 65);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("catalog contains 65 tools"));
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining("not the provider-advertised tool count"),
      );
      compact(sessionKey, catalog.toReversed());
      expect(warn).toHaveBeenCalledTimes(1);
      compact(sessionKey, [...catalog.slice(0, 64), createStubTool("replacement")]);
      compact(`${sessionKey}-other`);
      expect(warn).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["tools", "directory"] as const)(
    "preserves selectors across shared harness and worker %s projections",
    (mode) => {
      const config: OpenClawConfig = {
        tools: {
          codeMode: false,
          toolSearch: {
            mode,
            include: [{ source: "mcp" }],
            exclude: [{ name: "remote_frequent" }],
          },
        },
      };
      const configuredSearch = structuredClone(config.tools?.toolSearch);
      const presentation = preparePresentation({ config });
      for (const supportsDeferredToolCalls of [true, false]) {
        const runtime = rawRuntime({
          presentation: structuredClone(presentation),
          supportsDeferredToolCalls,
        });
        const remote = tools(["remote_deferred", "remote_frequent"]);
        for (const target of remote) {
          setPluginToolMeta(target, { pluginId: "bundle-mcp", optional: false });
        }
        const surface = runtime.compactTools([...tools(["native_direct"]), ...remote], {
          prepared: { preserveToolNames: [] },
        });
        expect(toolNames(surface.tools)).toEqual([
          ...searchControlNames,
          "native_direct",
          "remote_frequent",
        ]);
        expect(catalogNames(runtime)).toEqual(["remote_deferred"]);
        const policy = surface.promptToolPolicy.apply();
        expect(policy.callableToolNames).toEqual(
          expect.arrayContaining(["native_direct", "remote_frequent", "remote_deferred"]),
        );
        expect(policy.toolSchemaDirectoryPrompt).not.toContain("native_direct");
        expect(policy.toolSchemaDirectoryPrompt).toContain(
          mode === "directory" && supportsDeferredToolCalls
            ? "Call a unique name directly"
            : "Call dispatch_action",
        );
      }
      expect(config.tools?.toolSearch).toEqual(configuredSearch);
    },
  );

  function directoryProfileFixture(editor?: "apply_patch" | "edit_write") {
    return prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
          {
            apiVersion: "agentprofiles.io/v2",
            kind: "AgentProfile",
            metadata: { namespace: "openclaw", name: "fixture" },
            extends: "openclaw/base",
            spec: {
              "openclaw.ai": {
                schemaVersion: 1,
                embedded: {
                  chat: {
                    defaults: {
                      ...(editor ? { editor } : {}),
                      tools: {
                        toolSearch: { mode: "directory", searchDefaultLimit: 1, maxSearchLimit: 2 },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
        bindings: [{ profileId: "openclaw/fixture", selector: { canonicalModelId: "fixture" } }],
      },
      { fallbackProfileId: "openclaw/base", baseProfileIds: ["openclaw/base"] },
    );
  }

  function patchRuntime(config: OpenClawConfig = {}) {
    const modelProfile = directoryProfileFixture("apply_patch")({
      providerId: "test",
      canonicalModelId: "fixture",
      runtime: "embedded",
      task: "chat",
    });
    return rawRuntime({
      config: { tools: { codeMode: false, toolSearch: false, ...config.tools } },
      runtimePlan: { modelProfile },
    });
  }

  it("keeps the editor allowed by an embedded prompt hook callable", async () => {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: () => ({ toolsAllow: ["edit"] }) },
      ]),
    );
    try {
      const surface = patchRuntime().compactTools(tools(["edit", "write", "apply_patch"]));
      const result = await resolvePromptBuildHookResult({
        config: {},
        prompt: "revise",
        messages: [],
        hookCtx: { runId: "edit-only" },
        hookRunner: getGlobalHookRunner(),
      });
      expect(result.toolsAllow).toEqual(["edit"]);
      const allowed = surface.promptToolPolicy.apply({ toolsAllow: result.toolsAllow });
      expect(allowed.callableToolNames).toEqual(["edit"]);
      expect(toolNames(surface.tools)).toEqual(["edit", "write", "apply_patch"]);
    } finally {
      resetGlobalHookRunner();
    }
  });

  it("applies the profile when a context-only hook adds no tool restrictions", async () => {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_prompt_build",
          handler: () => ({ prependContext: "A standing intent" }),
        },
      ]),
    );
    try {
      const surface = patchRuntime().compactTools(tools(["edit", "write", "apply_patch"]));
      const result = await resolvePromptBuildHookResult({
        config: {},
        prompt: "revise",
        messages: [],
        hookCtx: { runId: "context-only" },
        hookRunner: getGlobalHookRunner(),
      });
      expect(result.toolsAllow).toBeUndefined();
      const allowed = surface.promptToolPolicy.apply({ toolsAllow: result.toolsAllow });
      expect(allowed.callableToolNames).toEqual(["write", "apply_patch"]);
      expect(toolNames(allowed.tools)).toEqual(["write", "apply_patch"]);
      const setActiveToolsByName = vi.fn();
      const policy = createPromptBuildToolPolicy({
        session: {
          getActiveToolNames: () => toolNames(surface.tools),
          getToolDefinition: (name) => getTool(surface.tools, name),
          setActiveToolsByName,
        },
        tools: surface.tools,
        uncompactedEffectiveTools: surface.tools,
        effectiveTools: surface.tools,
        codeModeControlsEnabled: false,
        getDeferredEditors: () => surface.deferredEditors,
      });
      policy.apply(result.toolsAllow);
      expect(policy.apply(["*"]).callableToolNames).toEqual(["write", "apply_patch"]);
      expect(setActiveToolsByName).toHaveBeenLastCalledWith(
        ["edit", "write", "apply_patch"],
        ["write", "apply_patch"],
      );
      expect(policy.apply(["edit"]).callableToolNames).toEqual(["edit"]);
    } finally {
      resetGlobalHookRunner();
    }
  });

  it.each([false, true])(
    "preserves wider editing scope when fs.workspaceOnly=%s",
    (workspaceOnly) => {
      const runtime = patchRuntime({
        tools: { fs: { workspaceOnly }, exec: { applyPatch: { workspaceOnly: true } } },
      });
      const names = ["edit", "write", "apply_patch"];
      const surface = runtime.compactTools(tools(names));
      expect(surface.promptToolPolicy.apply().callableToolNames).toEqual(
        workspaceOnly ? ["write", "apply_patch"] : names,
      );
    },
  );

  it.each(["absent", "gated"])(
    "keeps exact edits callable without a shell when write is %s",
    async (writer) => {
      const memory = createMemoryPatchSandbox({ "marker.txt": "READY\n" });
      const editors = [
        createSandboxedEditTool(memory.options.sandbox),
        createApplyPatchTool(memory.options),
      ];
      if (writer === "gated") {
        const write = createSandboxedWriteTool(memory.options.sandbox);
        markAgentToolExecutionUnavailable(write);
        editors.push(write);
      }
      const surface = patchRuntime().compactTools(editors).promptToolPolicy.apply();
      expect(surface.callableToolNames).toEqual(["edit", "apply_patch"]);
      await getTool(surface.tools, "edit").execute("exact", {
        path: "marker.txt",
        edits: [{ oldText: "READY\n", newText: "READY" }],
      });
      expect(memory.files.get("/sandbox/marker.txt")?.toString()).toBe("READY");
    },
  );

  it("keeps exact-content writes with a patch preference and denied shell", async () => {
    const memory = createMemoryPatchSandbox();
    const surface = patchRuntime({ tools: { exec: { mode: "deny" } } })
      .compactTools([
        ...tools(["edit", "exec"]),
        createSandboxedWriteTool(memory.options.sandbox),
        createApplyPatchTool(memory.options),
      ])
      .promptToolPolicy.apply();
    expect(surface.callableToolNames).toEqual(["exec", "write", "apply_patch"]);
    await getTool(surface.tools, "write").execute("exact", {
      path: "marker.txt",
      content: "READY",
    });
    expect(memory.files.get("/sandbox/marker.txt")?.toString()).toBe("READY");
  });

  it.each(["absent", "gated", "deny", "allowlist", "ask", "auto", "always", "node"] as const)(
    "keeps move and delete callable with edit_write when exec is %s",
    async (state) => {
      const modelProfile = directoryProfileFixture("edit_write")({
        providerId: "test",
        canonicalModelId: "fixture",
        runtime: "embedded",
        task: "chat",
      });
      const runtime = rawRuntime({
        runtimePlan: { modelProfile },
        config: {
          tools: {
            codeMode: false,
            toolSearch: false,
            ...(state === "absent" || state === "gated"
              ? { deny: ["exec", "process"] }
              : state === "always"
                ? { exec: { security: "full" as const, ask: "always" as const } }
                : state === "node"
                  ? { exec: { mode: "full" as const, host: "node" as const } }
                  : { exec: { mode: state } }),
          },
        },
      });
      const memory = createMemoryPatchSandbox({ "obsolete.txt": "old\n", "draft.txt": "draft\n" });
      const shell = createStubTool("exec");
      if (state === "gated") {
        markAgentToolExecutionUnavailable(shell);
      }
      const surface = runtime
        .compactTools([
          ...tools(["edit", "write"]),
          createApplyPatchTool(memory.options),
          ...(state === "absent" ? [] : [shell]),
        ])
        .promptToolPolicy.apply();
      expect(surface.callableToolNames).toEqual(
        expect.arrayContaining(["edit", "write", "apply_patch"]),
      );
      const patch = getTool(surface.tools, "apply_patch");
      await patch.execute("move-delete", {
        input:
          "*** Begin Patch\n*** Delete File: obsolete.txt\n*** Update File: draft.txt\n*** Move to: final.txt\n@@\n-draft\n+final\n*** End Patch",
      });
      expect([...memory.files.keys()]).toEqual(["/sandbox/final.txt"]);
      expect(memory.files.get("/sandbox/final.txt")?.toString()).toBe("final\n");
    },
  );

  it.each([
    { editor: undefined, expected: ["read", "edit", "write", "apply_patch", "exec"] },
    { editor: "apply_patch", expected: ["read", "apply_patch", "exec"] },
    { editor: "edit_write", expected: ["read", "edit", "write", "exec"] },
  ] as const)(
    "selects the available profile editor ($editor) before discovery",
    ({ editor, expected }) => {
      const modelProfile = directoryProfileFixture(editor)({
        providerId: "test",
        canonicalModelId: "fixture",
        runtime: "embedded",
        task: "chat",
      });
      const runtimePlan = { modelProfile };
      const config = { tools: { codeMode: false, toolSearch: false } } as const;
      const all = ["read", "edit", "write", "apply_patch", "exec"];
      const runtime = rawRuntime({ config, runtimePlan });
      expect(toolNames(runtime.compactTools(tools(all)).tools)).toEqual(expected);
      const search = rawRuntime({
        runtimePlan,
        config: {
          tools: { codeMode: false, toolSearch: { enabled: true, include: [{ name: "*" }] } },
        },
      });
      search.compactTools(tools(all));
      const compareNames = (left: string, right: string) => left.localeCompare(right);
      expect(catalogNames(search)?.toSorted(compareNames)).toEqual(expected.toSorted(compareNames));
      const overridden = rawRuntime({
        runtimePlan,
        config: { tools: { ...config.tools, exec: { applyPatch: { enabled: true } } } },
      });
      expect(toolNames(overridden.compactTools(tools(all)).tools)).toEqual(all);
      const agentOverride = rawRuntime({
        runtimePlan,
        agentId: "main",
        config: {
          tools: { ...config.tools, exec: { applyPatch: { enabled: true } } },
          agents: {
            entries: { main: { tools: { exec: { applyPatch: { workspaceOnly: false } } } } },
          },
        },
      });
      expect(toolNames(agentOverride.compactTools(tools(all)).tools)).toEqual(expected);
      const allowed = rawRuntime({
        runtimePlan,
        config: { tools: { ...config.tools, alsoAllow: ["write", "apply_patch"] } },
      });
      expect(toolNames(allowed.compactTools(tools(all)).tools)).toEqual(all);
      const gated = tools(all);
      markAgentToolExecutionUnavailable(getTool(gated, "apply_patch"));
      expect(toolNames(runtime.compactTools(gated).tools)).toContain("edit");
      expect(toolNames(runtime.compactTools(tools(["read", "apply_patch"])).tools)).toEqual([
        "read",
        "apply_patch",
      ]);
    },
  );

  it.each([
    {
      explicit: false,
      mode: "tools",
      guidance: "Call dispatch_action",
      defaultCount: 5,
      maxCount: 10,
    },
    {
      explicit: true,
      mode: "directory",
      guidance: "Call a unique name directly",
      defaultCount: 1,
      maxCount: 2,
    },
  ])(
    "runs $mode Tool Search locally and after placement on a compact model",
    async ({ explicit, mode, guidance, defaultCount, maxCount }) => {
      const modelProfile = directoryProfileFixture()({
        providerId: "test",
        canonicalModelId: "fixture",
        runtime: "embedded",
        task: "chat",
      });
      const params: Omit<RuntimeOptions, "modelToolsEnabled"> = {
        runtimePlan: { modelProfile },
        model: { toolSearchMode: "tools", compat: { codeMode: "preferred" } },
        config: { tools: { codeMode: false, ...(explicit ? { toolSearch: true } : {}) } },
      };
      const presentation = preparePresentation(params);
      expect(presentation.codeMode.enabled).toBe(false);
      expect(presentation.toolSearch).toMatchObject({
        enabled: true,
        mode,
        searchDefaultLimit: defaultCount,
        maxSearchLimit: maxCount,
      });
      const names = Array.from({ length: 12 }, (_, i) => `fixture_${i}`);
      const local = rawRuntime(params);
      const worker = createPreparedAgentHarnessToolSurfaceRuntime({
        presentation: structuredClone(presentation),
        modelToolsEnabled: true,
      });
      runtimes.push(worker);
      const searches = [local, worker].map((runtime) => {
        const surface = runtime.compactTools(tools(names));
        expect(toolNames(surface.tools)).toEqual(searchControlNames);
        expect(surface.catalog.catalogToolCount).toBe(names.length);
        const policy = surface.promptToolPolicy.apply();
        expect(policy.callableToolNames).toEqual(expect.arrayContaining(names));
        expect(policy.toolSchemaDirectoryPrompt).toContain(guidance);
        return getTool(surface.tools, "tool_search");
      });
      expect(expectDefined(searches[0], "local search").parameters).toEqual(
        expectDefined(searches[1], "placed search").parameters,
      );
      for (const search of searches) {
        const omitted = await search.execute("fixture-default", { query: "fixture" });
        const capped = await search.execute("fixture-maximum", { query: "fixture", limit: 20 });
        expect(omitted.details).toHaveLength(defaultCount);
        expect(capped.details).toHaveLength(maxCount);
      }
    },
  );

  it("uses a selected profile's mode and search limits in local and placed Tool Search controls", async () => {
    const resolveFixture = directoryProfileFixture();
    vi.spyOn(builtInModelProfiles, "resolveBuiltInModelProfile").mockImplementation(resolveFixture);
    const params: Omit<RuntimeOptions, "modelToolsEnabled"> = {
      config: { tools: { codeMode: false } },
      modelProvider: "test",
      modelId: "fixture",
    };
    const local = rawRuntime(params);
    const placed = rawRuntime({ presentation: structuredClone(preparePresentation(params)) });

    const surfaces = [local, placed].map((runtime) =>
      runtime.compactTools(tools(["fixture_alpha", "fixture_beta", "fixture_gamma"])),
    );
    const searches = surfaces.map((surface) => {
      expect(surface.catalog.catalogRegistered).toBe(true);
      expect(surface.promptToolPolicy.apply().toolSchemaDirectoryPrompt).toContain(
        "Call a unique name directly",
      );
      return getTool(surface.tools, "tool_search");
    });
    expect(expectDefined(searches[0], "local search").parameters).toEqual(
      expectDefined(searches[1], "placed search").parameters,
    );
    for (const search of searches) {
      const defaultResult = await search.execute("profile-default", { query: "fixture" });
      const limitedResult = await search.execute("profile-maximum", {
        query: "fixture",
        limit: 10,
      });
      expect(defaultResult.details).toHaveLength(1);
      expect(limitedResult.details).toHaveLength(2);
    }
  });

  it("keeps constructed directory controls and catalog selection stable after caller edits", async () => {
    const selected = { name: "fixture_*" };
    const excluded = { name: "fixture_skip" };
    const settings = {
      mode: "directory" as "directory" | "tools",
      searchDefaultLimit: 1,
      maxSearchLimit: 2,
      include: [selected],
      exclude: [excluded],
    };
    const runtime = rawRuntime({ config: { tools: { codeMode: false, toolSearch: settings } } });
    const targets = tools(["fixture_alpha", "fixture_beta", "fixture_gamma", "fixture_skip"]);
    const initial = runtime.compactTools(targets);
    const search = getTool(initial.tools, "tool_search");

    settings.mode = "tools";
    settings.searchDefaultLimit = 3;
    settings.maxSearchLimit = 3;
    selected.name = "gone";
    excluded.name = "fixture_alpha";
    settings.include.push({ name: "new" });
    settings.exclude.length = 0;

    const updated = runtime.compactTools(targets);
    expect(catalogNames(runtime)).toEqual(["fixture_alpha", "fixture_beta", "fixture_gamma"]);
    expect(updated.promptToolPolicy.apply().toolSchemaDirectoryPrompt).toContain(
      "Call a unique name directly",
    );
    const defaultResult = await search.execute("retained-default", { query: "fixture" });
    const limitedResult = await search.execute("retained-maximum", { query: "fixture", limit: 10 });
    expect(defaultResult.details).toHaveLength(1);
    expect(limitedResult.details).toHaveLength(2);
  });

  it("uses the same Code Mode search limits for local and placed execution", async () => {
    const base = builtInModelProfiles.resolveBuiltInModelProfile({
      runtime: "embedded",
      task: "chat",
    });
    const defaults = { enabled: true, timeoutMs: 13579, searchDefaultLimit: 1, maxSearchLimit: 2 };
    const modelProfile = { ...base, codeMode: { defaults, origins: {} } };
    const params = { config: {}, runtimePlan: { modelProfile } };
    const local = rawRuntime(params);
    const worker = createPreparedAgentHarnessToolSurfaceRuntime({
      presentation: structuredClone(preparePresentation(params)),
      modelToolsEnabled: true,
    });
    runtimes.push(worker);
    defaults.timeoutMs = 999;
    defaults.searchDefaultLimit = 3;
    for (const runtime of [local, worker]) {
      const surface = runtime.compactTools(
        tools(["fixture_alpha", "fixture_beta", "fixture_gamma"]),
      );
      const execTool = getTool(surface.tools, "exec");
      expect(execTool.description).toContain("13579 ms");
      const result = await runUntilCompleted({
        execTool,
        waitTool: getTool(surface.tools, "wait"),
        code: `return [(await catalog.search("fixture")).length,
                       (await catalog.search("fixture", { limit: 10 })).length];`,
      });
      expect(result).toMatchObject({ status: "completed", value: [1, 2] });
    }
  });

  it("rejects invalid Code Mode limits in a prepared model profile", () => {
    const base = builtInModelProfiles.resolveBuiltInModelProfile({
      runtime: "embedded",
      task: "chat",
    });
    const modelProfile = { ...base, codeMode: { defaults: { timeoutMs: 0 }, origins: {} } };
    expect(() => preparePresentation({ runtimePlan: { modelProfile } })).toThrow();
  });

  it("clamps transported Code Mode limits before constructing the controls", () => {
    const presentation = preparePresentation({ config: { tools: { codeMode: true } } });
    presentation.codeMode.timeoutMs = 1;
    presentation.codeMode.maxPendingToolCalls = 99999;
    presentation.codeMode.maxSearchLimit = 99999;
    const runtime = rawRuntime({ presentation });
    expect(runtime.plan.codeModeConfig).toMatchObject({
      timeoutMs: 100,
      maxPendingToolCalls: 128,
      maxSearchLimit: 50,
    });
    expect(presentation.codeMode.timeoutMs).toBe(1);
  });

  it("keeps a transported Tool Search presentation within the protocol cap", () => {
    const presentation = preparePresentation({ config: { tools: { codeMode: false } } });
    const incoming = {
      ...presentation,
      toolSearch: { ...presentation.toolSearch, searchDefaultLimit: 90, maxSearchLimit: 100 },
    };
    const runtime = rawRuntime({ presentation: incoming });
    expect(runtime.plan.toolSearchConfig).toMatchObject({
      searchDefaultLimit: 50,
      maxSearchLimit: 50,
    });
    expect(incoming.toolSearch.maxSearchLimit).toBe(100);
  });

  it("ignores Tool Search selectors when independent Code Mode is engaged", () => {
    const runtime = createRuntime({
      tools: { codeMode: true, toolSearch: { include: [], exclude: [{ name: "*" }] } },
    });
    const surface = runtime.compactTools(tools(["read", "native_target"]));
    expect(toolNames(surface.tools)).toEqual(["exec", "wait"]);
    expect(catalogNames(runtime)).toEqual(["native_target", "read"]);
  });

  it.each([
    ["named base", undefined, true, true, ["exec", "wait", "fixture_direct"]],
    ["automatic Code Mode", "auto", true, false, ["exec", "wait", "fixture_direct"]],
    ["capable model", "auto", false, true, [...searchControlNames, "fixture_direct"]],
    [
      "explicit off on a preferred model",
      false,
      true,
      true,
      [...searchControlNames, "fixture_direct"],
    ],
    ["direct tools", false, false, false, ["fixture_read", "fixture_direct"]],
    ["Tool Search", false, false, true, [...searchControlNames, "fixture_direct"]],
  ] as const)(
    "preserves the local %s projection after transporting prepared facts",
    async (_mode, codeMode, preferred, search, expected) => {
      const config: OpenClawConfig = {
        tools: { codeMode, toolSearch: search },
        agents:
          codeMode === undefined ? { defaults: { modelProfile: "openclaw/base" } } : undefined,
      };
      const model = { compat: { codeMode: preferred ? "preferred" : "capable" } };
      const params = { config, model, modelProvider: "test", modelId: "model" };
      const presentation = preparePresentation(params);
      const local = rawRuntime(params);
      const worker = createPreparedAgentHarnessToolSurfaceRuntime({
        presentation: structuredClone(presentation),
        modelToolsEnabled: true,
      });
      runtimes.push(worker);
      const buildTools = () => {
        const read = createStubTool("fixture_read");
        read.execute = async () => ({
          content: [],
          details: { marker: "prepared catalog result" },
        });
        setPluginToolMeta(read, { pluginId: "fixture", optional: true, replaySafe: true });
        return [read, { ...createStubTool("fixture_direct"), catalogMode: "direct-only" as const }];
      };
      const localSurface = local.compactTools(buildTools());
      const workerSurface = worker.compactTools(buildTools(), {
        prepared: { preserveToolNames: [] },
      });
      expect(toolNames(workerSurface.tools)).toEqual(expected);
      expect(workerSurface.tools.map(projectAgentToolDefinition)).toEqual(
        localSurface.tools.map(projectAgentToolDefinition),
      );
      const capture = (surface: typeof localSurface, codeModeActive: boolean) => {
        const policy = surface.promptToolPolicy.apply();
        return {
          schemas: JSON.stringify(surface.tools.map(projectAgentToolDefinition)),
          prompt: buildAgentSystemPromptParts({
            workspaceDir: "/workspace",
            toolNames: toolNames(surface.tools),
            capabilityToolNames: [...policy.callableToolNames],
            codeModeActive,
            toolSchemaDirectoryPrompt: policy.toolSchemaDirectoryPrompt,
          }).systemPrompt,
        };
      };
      const before = capture(workerSurface, worker.codeModeControlsEnabled);
      expect(before).toEqual(capture(localSurface, local.codeModeControlsEnabled));
      expect(presentation.toolSearch.enabled).toBe(search && !presentation.codeMode.enabled);
      if (presentation.codeMode.enabled || search) {
        expect(worker.toolSearchCatalogRef?.current?.entries.map((entry) => entry.id)).toEqual([
          "openclaw:fixture:fixture_read",
        ]);
        expect(workerSurface.promptToolPolicy.apply().callableToolNames).toContain("fixture_read");
      }
      if (presentation.codeMode.enabled) {
        expect(before.prompt).toContain("Run JavaScript Code Mode");
        expect(before.prompt).not.toContain("Run shell; pty");
        const result = await runUntilCompleted({
          execTool: getTool(workerSurface.tools, "exec"),
          waitTool: getTool(workerSurface.tools, "wait"),
          code: 'const [tool] = await catalog.search("fixture_read"); return await tool({});',
        });
        expect(result).toMatchObject({
          status: "completed",
          value: { marker: "prepared catalog result" },
        });
      } else if (search) {
        expect(before.prompt).not.toContain("Run JavaScript Code Mode");
        const call = getTool(workerSurface.tools, "dispatch_action");
        const result = await call.execute("prepared-call", { id: "fixture_read", args: {} });
        expect(JSON.stringify(result)).toContain("prepared catalog result");
      }
      expect(capture(workerSurface, worker.codeModeControlsEnabled)).toEqual(before);
    },
  );

  it("returns the canonical directory only after applying prompt policy", () => {
    const runtime = configuredRuntime({
      config: {
        agents: { defaults: { experimental: { localModelLean: false } } },
        tools: { codeMode: false, toolSearch: { enabled: true, mode: "directory" } },
      },
      model: { contextWindow: 8_000 },
      executeTool: async () => ({ content: [], details: {} }),
    });
    const { promptToolPolicy: policy } = runtime.compactTools([
      ...searchTools(runtime),
      ...tools(["fixture_allowed", "fixture_denied"]),
    ]);
    const full = policy.apply().toolSchemaDirectoryPrompt;
    expect(full).toContain("fixture_denied");
    expect(policy.apply().toolSchemaDirectoryPrompt).toBe(full);
    const { toolSchemaDirectoryPrompt: restricted } = policy.apply({
      toolsAllow: ["fixture_allowed"],
    });
    expect(restricted).toContain("fixture_allowed");
    expect(restricted).not.toContain("fixture_denied");
    expect(expectDefined(restricted, "restricted directory").length).toBeLessThanOrEqual(800);
    expect(policy.apply({ toolsAllow: [] }).toolSchemaDirectoryPrompt).toBeUndefined();
    expect(policy.apply().toolSchemaDirectoryPrompt).toBe(full);
  });

  it("keeps overlapping allowlists callable through the code surface", () => {
    const toolsAllow = attachToolAllowlistIntersection([], [["web_*"], ["*_search"]]);
    const runtime = configuredRuntime({
      config: {
        agents: { defaults: { experimental: { localModelLean: false } } },
        tools: { codeMode: true, toolSearch: false },
      },
      executeTool: async () => ({ content: [], details: {} }),
      toolsAllow,
      runtimeToolAllowlist: toolsAllow,
    });
    const allowedTools = applyEmbeddedAttemptToolsAllow(
      [...searchTools(runtime, true), ...tools(["web_search", "web_fetch", "memory_search"])],
      runtime.runtimeToolAllowlist,
    );
    const surface = runtime.compactTools(allowedTools);
    const { callableToolNames, toolSchemaDirectoryPrompt } = surface.promptToolPolicy.apply();
    expect(callableToolNames).toContain("web_search");
    expect(callableToolNames).not.toContain("web_fetch");
    expect(callableToolNames).not.toContain("memory_search");
    expect(toolSchemaDirectoryPrompt).toContain("- web_search ");
    expect(toolSchemaDirectoryPrompt).not.toContain("- web_fetch ");
    expect(toolSchemaDirectoryPrompt).not.toContain("- memory_search ");
  });

  it("keeps browser callable through automatic Tool Search for message-tool-only replies with lean disabled", async () => {
    let calls = 0;
    const browser = {
      ...createStubTool("browser"),
      execute: async () => {
        calls += 1;
        return { content: [{ type: "text" as const, text: "BROWSER_RESULT" }], details: {} };
      },
    };
    const config: OpenClawConfig = {
      agents: { defaults: { experimental: { localModelLean: false } } },
    };
    const runtime = configuredRuntime({
      config,
      model: { toolSearchMode: "tools" },
      executeTool: async () => browser.execute(),
      sourceReplyDeliveryMode: "message_tool_only",
    });
    const surface = runtime.compactTools([
      ...searchTools(runtime, true),
      createStubTool("read"),
      createStubTool("message"),
      browser,
    ]);
    expect(toolNames(surface.tools)).toEqual([...searchControlNames, "read", "message"]);
    expect(surface.promptToolPolicy.apply().callableToolNames).toContain("browser");
    const call = getTool(surface.tools, "dispatch_action");
    expect(
      JSON.stringify(await call.execute("browser-call", { id: "browser", args: {} })),
    ).toContain("BROWSER_RESULT");
    expect(calls).toBe(1);
    expect(config.tools).toBeUndefined();
  });
  it.each(["quarantine", "prompt-policy"] as const)(
    "narrows collector capabilities after harness %s",
    async (restriction) => {
      const runtime = createRuntime({ tools: { toolSearch: false } });
      setRuntimeConfigSnapshot(expectDefined(runtime.config, "collector runtime config"));
      const spawn = createSessionsSpawnTool({ agentSessionKey: "agent:main:main" });
      const reader = createAgentsWaitTool({ agentSessionKey: "agent:main:main" });
      finalizeAgentToolAvailability([spawn, reader]);
      expect(spawn.parameters).toHaveProperty("properties.collect");
      if (restriction === "quarantine") {
        reader.parameters = { type: "array", items: { type: "string" } };
      }
      const compacted = runtime.compactTools([spawn, reader]);
      const surface = compacted.promptToolPolicy.apply({ toolsAllow: ["sessions_spawn"] });
      expect(surface.callableToolNames).toEqual(["sessions_spawn"]);
      expect(spawn.parameters).not.toHaveProperty("properties.collect");
      await expect(spawn.execute("collector", { task: "inspect", collect: true })).rejects.toThrow(
        "Collector results are unavailable",
      );
    },
  );

  it("executes a model opt-in while the global default is off", async () => {
    const markerTool = createStubTool("read_marker");
    markerTool.execute = async () => ({
      content: [{ type: "text", text: "MODEL_OVERRIDE" }],
      details: { marker: "MODEL_OVERRIDE" },
    });
    const runtime = configuredRuntime({
      config: {
        tools: { codeMode: false },
        agents: { defaults: { models: { "test/model-a": { codeMode: true } } } },
      },
      modelProvider: "test",
      modelId: "model-a",
      executeTool: async ({ toolCallId, input }) => markerTool.execute(toolCallId, input),
    });
    const surface = runtime.compactTools([markerTool]);
    expect(toolNames(surface.tools)).toEqual(["exec", "wait"]);
    const exec = getTool(surface.tools, "exec");
    const result = await exec.execute("model-override", { code: "return await read_marker({});" });
    expect(result.details).toMatchObject({
      status: "completed",
      value: { marker: "MODEL_OVERRIDE" },
    });
  });

  it("suppresses catalog controls for a host-scoped ring-zero run", () => {
    const openclaw = { ...createStubTool("openclaw"), catalogMode: "direct-only" as const };

    runWithAgentRingZeroTools([openclaw], () => {
      const runtime = configuredRuntime({
        config: { tools: { toolSearch: true } },
        executeTool: async () => ({ content: [], details: {} }),
        runtimeToolAllowlist: ["openclaw"],
        toolsAllow: ["openclaw"],
      });

      expect(runtime.codeModeControlsEnabled).toBe(false);
      expect(runtime.toolSearchControlsEnabled).toBe(false);
      expect(runtime.includeToolSearchControls).toBe(false);
      expect(runtime.runtimeToolAllowlist).toEqual(["openclaw"]);
      expect(runtime.compactTools([openclaw]).tools).toEqual([openclaw]);
    });
  });

  it("filters raw SDK tools but does not refilter prepared constructor output", () => {
    const config: OpenClawConfig = {
      agents: { defaults: { experimental: { localModelLean: true } } },
      tools: { alsoAllow: ["image_generate"], toolSearch: { enabled: false } },
    };
    const runtime = createRuntime(config);

    expect(
      toolNames(runtime.compactTools(tools(["read", "browser", "image_generate"])).tools),
    ).toEqual(["read", "image_generate"]);
    expect(
      toolNames(
        runtime.compactTools(tools(["read", "browser"]), { localModelLeanApplied: true }).tools,
      ),
    ).toEqual(["read", "browser"]);
  });

  it.each(
    [true, false].flatMap((lean) => ["agentId", "sessionKey"].map((scope) => ({ lean, scope }))),
  )(
    "preserves lean=$lean filtering and names-only worker directories via $scope",
    ({ lean, scope }) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: { experimental: { localModelLean: !lean } },
          entries: { main: {}, scoped: { experimental: { localModelLean: lean } } },
        },
        tools: { codeMode: false, toolSearch: { mode: "tools" } },
      };
      const selection =
        scope === "agentId" ? { agentId: "scoped" } : { sessionKey: "agent:scoped:main" };
      const runtime = configuredRuntime({ config, ...selection });
      const worker = rawRuntime({
        presentation: structuredClone(preparePresentation({ config, ...selection })),
      });
      const lookup = Object.assign(createStubTool("fixture_lookup"), {
        description: "Search the local archive.",
      });
      const surface = runtime.compactTools([lookup, createStubTool("browser")]);
      const prompt = surface.promptToolPolicy.apply().toolSchemaDirectoryPrompt;
      expect(prompt?.split("\n")[0]).toBe(
        lean ? "Deferred tools: fixture_lookup" : "Deferred tools: browser, fixture_lookup",
      );
      expect(prompt).not.toContain("Search the local archive.");
      const projected = worker.compactTools([lookup], { prepared: { preserveToolNames: [] } });
      const directory = projected.promptToolPolicy.apply().toolSchemaDirectoryPrompt;
      expect(directory?.split("\n")[0]).toBe("Deferred tools: fixture_lookup");
      expect(directory).not.toContain("Search the local archive.");
    },
  );

  it("atomically filters and restores direct tools plus the hidden catalog", () => {
    const runtime = createRuntime({ tools: { toolSearch: true } });
    const names = [TOOL_CALL_RAW_TOOL_NAME, "read", "hidden_alpha", "hidden_beta"];
    const compacted = runtime.compactTools(tools(names));
    const alpha = compacted.promptToolPolicy.apply({ toolsAllow: ["hidden_alpha"] });
    expect(toolNames(alpha.tools)).toEqual([TOOL_CALL_RAW_TOOL_NAME]);
    expect(alpha.callableToolNames).toEqual([TOOL_CALL_RAW_TOOL_NAME, "hidden_alpha"]);

    const beta = compacted.promptToolPolicy.apply({ toolsAllow: ["hidden_beta"] });
    expect(toolNames(beta.tools)).toEqual([TOOL_CALL_RAW_TOOL_NAME]);
    expect(beta.callableToolNames).toEqual([TOOL_CALL_RAW_TOOL_NAME, "hidden_beta"]);

    const restored = compacted.promptToolPolicy.apply();
    expect(restored.tools).toEqual(compacted.tools);
    expect(restored.callableToolNames).toEqual(names);
  });

  it("keeps message-only delivery directly visible in Code Mode", () => {
    const runtime = configuredRuntime({
      config: { tools: { codeMode: true } },
      executeTool: async () => ({ content: [], details: {} }),
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expect(
      runtime.compactTools(tools(["web_search", "message"])).tools.map((tool) => tool.name),
    ).toEqual(["exec", "wait", "message"]);
  });
});
