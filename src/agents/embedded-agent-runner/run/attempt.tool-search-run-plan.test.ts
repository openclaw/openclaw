import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { ExecApprovalsMigrationRequiredError } from "../../../infra/exec-approvals-migration-gate.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-fixtures.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import { createApplyPatchTool } from "../../apply-patch.js";
import { createMemoryPatchSandbox } from "../../apply-patch.test-support.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import * as execDefaults from "../../exec-defaults.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { resolveEditorExecPolicy } from "../../harness/tool-surface-runtime.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import type { SandboxToolPolicy } from "../../sandbox/types.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import {
  createClientToolDefinition as clientTool,
  createStubTool as tool,
} from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { attachToolAllowlistIntersection } from "../../tool-policy-shared.js";
import type { AnyAgentTool } from "../../tools/common.js";
import {
  prepareSessionToolSurface,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import { parseToolSurfaceCheckpoint } from "../session-tool-checkpoint.js";
import { createAttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const clientTools = [clientTool("client_pick_file")];
async function plan(
  options: {
    visibleTools?: AnyAgentTool[];
    editorPreference?: "apply_patch" | "edit_write";
    editorExecPolicy?: execDefaults.ExecPolicyOverrides;
    scheduledToolPolicy?: EmbeddedRunAttemptParams["scheduledToolPolicy"];
    workspaceSession?: boolean;
    checkCatalog?: (
      catalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>,
      clearWorkspace: () => void,
    ) => Promise<void>;
    uncompactedTools?: AnyAgentTool[];
    catalogToolCount?: number;
    codeMode?: boolean;
    directory?: boolean;
    allow?: string[] | null;
    config?: OpenClawConfig;
    configAllow?: string[];
    agentAllow?: string[];
    groupPolicy?: SandboxToolPolicy;
    toolsEnabled?: boolean;
    disableTools?: boolean;
    effectiveToolsAllow?: string[];
    sandboxed?: boolean;
    clientTools?: typeof clientTools;
    mobileUiOtherwiseCallable?: boolean;
    toolExecutionAllow?: string[];
    toolSearch?: NonNullable<OpenClawConfig["tools"]>["toolSearch"];
  } = {},
) {
  const visibleTools =
    options.visibleTools ?? (options.codeMode ? undefined : [tool("dispatch_action")]);
  const uncompactedTools = options.uncompactedTools ?? [];
  const config: OpenClawConfig = {
    ...options.config,
    tools: {
      allow: options.configAllow,
      codeMode: options.codeMode ?? false,
      toolSearch: options.toolSearch ?? {
        enabled: !options.codeMode,
        mode: options.directory ? "directory" : "tools",
      },
      ...options.config?.tools,
    },
    agents: options.config?.agents ?? {
      entries: { main: { tools: { allow: options.agentAllow } } },
    },
  };
  const admission = prepareSystemAgentRunAdmission(config, "catalog-plan", "main", "catalog-test");
  const abort = new AbortController();
  const surface = createAgentHarnessToolSurfaceRuntimeCore({
    config,
    modelToolsEnabled: options.toolsEnabled ?? true,
  });
  const runClientTools = options.clientTools ?? clientTools;
  if (options.editorPreference) {
    surface.plan.editorPreference = options.editorPreference;
  }
  const profile = resolveConversationCapabilityProfile({ config, agentId: "main" });
  try {
    const authStorage = AuthStorage.inMemory();
    const attempt = {
      config,
      admittedRunContext: await admission.admit("embedded"),
      abortSignal: abort.signal,
      runId: "catalog-plan",
      sessionId: "catalog-plan",
      sessionKey: "agent:main:catalog-plan",
      sessionFile: "catalog-plan",
      workspaceDir: "/tmp/catalog-plan",
      prompt: "Inspect the synthetic tool catalog",
      timeoutMs: 60_000,
      provider: "openai",
      modelId: "catalog-model",
      model: makeProviderModelFixture({
        id: "catalog-model",
        provider: "openai",
        api: "openai-completions",
        baseUrl: "https://example.test/v1",
      }),
      thinkLevel: "off",
      scheduledToolPolicy: options.scheduledToolPolicy,
      toolsAllow: options.allow === null ? undefined : (options.allow ?? ["missing_tool"]),
      toolExecutionAllow: options.toolExecutionAllow,
      disableTools: options.disableTools,
      authProfileStore: { version: 1, profiles: {} },
      authStorage,
      modelRegistry: ModelRegistry.inMemory(authStorage),
    } satisfies EmbeddedRunAttemptParams;
    const seed = surface.compactTools(uncompactedTools);
    let sessionPermissionPolicy = options.workspaceSession
      ? { mode: "workspace" as const, root: attempt.workspaceDir }
      : undefined;
    const preparedToolBase = {
      editorExecPolicy: options.editorExecPolicy,
      get sessionPermissionPolicy() {
        return sessionPermissionPolicy;
      },
      settleSessionEventSteerEligibility() {},
      bindRunAbortDeadline() {},
      toolHookContext: {
        getRunAbortDeadlineAtMs: () => undefined,
        awaitSessionDiffBaseline: undefined,
        settleSandboxWorkspace: undefined,
        watchdogAttempt: undefined,
        agentId: "main",
        config,
        cwd: attempt.workspaceDir,
        sessionKey: attempt.sessionKey,
        sessionId: attempt.sessionId,
        runId: attempt.runId,
        approvalReviewerDeviceId: undefined,
        channelId: undefined,
        trace: { traceId: "1234567890abcdef1234567890abcdef" },
        onToolOutcome: undefined,
        allocateToolOutcomeOrdinal: undefined,
      },
      toolAbortSignal: abort.signal,
      refreshPermissionMode: async () => {
        throw new Error("The catalog fixture does not prepare permission changes");
      },
      webSearchUnconfigured: false,
      hasNativeWebSearch: false,
      codeModeControlsEnabledForRun: surface.codeModeControlsEnabled,
      codeModeSkills: [],
      computerContextEpoch: { value: 0 },
      spillOwner: { agentId: "main", sessionId: attempt.sessionId },
      skillInstructionDeliveryCache: new Map<string, Promise<boolean>>(),
      cronCreatorToolAllowlist: [],
      cronCreatorToolAllowlistCaptureRef: {},
      effectiveToolsAllow: options.effectiveToolsAllow,
      forceDirectMessageTool: false,
      requireExplicitMessageTarget: false,
      inheritedToolAllowlist: [],
      childToolPolicyCapture: {},
      additionalInheritedToolNamesRef: [],
      sessionEventToolNamesRef: [],
      localModelLeanEnabled: false,
      localModelLeanPreserveToolNames: [],
      replaySafetyOptions: { declaredReplaySafe: () => undefined },
      runtimeCapabilityProfile: {
        ...profile,
        policy: { ...profile.policy, groupPolicy: options.groupPolicy },
      },
      releaseTools: async () => surface.cleanup(),
      toolSearchCatalogRef: surface.toolSearchCatalogRef,
      toolSurfaceRuntime: options.editorPreference
        ? surface
        : {
            ...surface,
            compactTools: () =>
              visibleTools
                ? {
                    ...seed,
                    tools: visibleTools,
                    projectedTools: visibleTools,
                    diagnostics: [],
                    catalog: {
                      ...seed.catalog,
                      tools: visibleTools,
                      catalogRegistered: true,
                      catalogToolCount: options.catalogToolCount ?? 0,
                    },
                  }
                : seed,
          },
      toolSearchConfig: surface.plan.toolSearchConfig,
      toolSearchProfileDefaults: surface.plan.toolSearchProfileDefaults,
      toolSearchControlsEnabledForRun: surface.toolSearchControlsEnabled,
      toolSearchRuntimeConfig: surface.plan.toolSearchRuntimeConfig,
      nestedToolActivityState: createAttemptNestedToolActivityState(),
      toolsEnabled: options.toolsEnabled ?? true,
      messageToolAvailable: true,
      fixedListing: false,
      toolsRaw: uncompactedTools,
    } satisfies Parameters<typeof prepareEmbeddedAttemptToolCatalog>[0]["preparedToolBase"];
    const result = await prepareEmbeddedAttemptToolCatalog({
      attempt,
      setup: createAttemptSetupFixture({
        sessionPermissionPolicy,
        sandbox: options.sandboxed ? createSandboxTestContext() : null,
        getProviderRuntimeHandle: () => ({
          provider: attempt.provider,
          modelId: attempt.modelId,
          prepared: true,
        }),
      }),
      preparedToolBase,
      bundleTools: {
        clientTools: runClientTools,
        uncompactedEffectiveTools: uncompactedTools,
        absentMobileUiRoute:
          options.mobileUiOtherwiseCallable === undefined
            ? undefined
            : { otherwiseCallable: options.mobileUiOtherwiseCallable },
      },
      abortSignal: abort.signal,
      executeCodeModeTool: async () => ({ content: [], details: undefined }),
    });
    await options.checkCatalog?.(result, () => {
      sessionPermissionPolicy = undefined;
      result.refreshTools(() => {});
    });
    return {
      ...result.toolSearchRunPlan,
      emptyExplicitToolAllowlistError: result.emptyExplicitToolAllowlistError,
    };
  } finally {
    abort.abort();
    surface.cleanup();
    admission.close();
  }
}

describe("embedded attempt tool catalog", () => {
  it.each(["deny", "migration"] as const)(
    "retains saved patch operations when shell access changes to %s",
    async (shell) => {
      using lease = retainEmbeddedSessionPromptState(`editor-${shell}`);
      const memory = createMemoryPatchSandbox({ "draft.txt": "draft\n", "obsolete.txt": "old\n" });
      const snapshot = {
        state: lease.state,
        routeKey: "openai/catalog-model",
        toolPolicy: "unchanged",
        entries: [],
      };
      for (const first of [true, false]) {
        let editorExecPolicy: execDefaults.ExecPolicyOverrides = {
          host: "gateway",
          security: first ? "full" : "deny",
          ask: "off",
        };
        if (!first && shell === "migration") {
          using lookup = vi
            .spyOn(execDefaults, "resolveExecDefaultsAsync")
            .mockRejectedValueOnce(
              new ExecApprovalsMigrationRequiredError("legacy-approvals.json"),
            );
          editorExecPolicy = await resolveEditorExecPolicy({ sessionEntry: {} });
          expect(lookup).toHaveBeenCalledOnce();
        }
        await plan({
          uncompactedTools: [
            tool("edit"),
            tool("write"),
            createApplyPatchTool(memory.options),
            tool("exec"),
          ],
          editorPreference: "edit_write",
          editorExecPolicy,
          toolSearch: false,
          allow: null,
          clientTools: [],
          checkCatalog: async (catalog) => {
            await catalog.installToolListingPin(
              (current) => current,
              () => lease.state.pendingToolSurface?.tools,
            );
            const tools = prepareSessionToolSurface({ ...snapshot, tools: catalog.effectiveTools });
            const policy = createPromptBuildToolPolicy({
              session: {
                getActiveToolNames: () => tools.map((t) => t.name),
                getToolDefinition: (name) => tools.find((t) => t.name === name),
                setActiveToolsByName: () => {},
              },
              tools,
              uncompactedEffectiveTools: tools,
              effectiveTools: tools,
              codeModeControlsEnabled: false,
              getDeferredEditors: () => catalog.deferredEditors,
            });
            const callable = policy.apply(undefined).callableToolNames;
            if (first) {
              expect(callable).toEqual(["edit", "exec", "write"]);
            } else {
              expect(callable).toContain("apply_patch");
              await tools
                .find((t) => t.name === "apply_patch")
                ?.execute("patch", {
                  input:
                    "*** Begin Patch\n*** Delete File: obsolete.txt\n*** Update File: draft.txt\n*** Move to: final.txt\n@@\n-draft\n+final\n*** End Patch",
                });
              expect([...memory.files.keys()]).toEqual(["/sandbox/final.txt"]);
            }
          },
        });
      }
    },
  );
  it.each(["remote workspace", "scheduled approval"] as const)(
    "keeps patch operations when a full Gateway shell needs a fallback: %s",
    async (reason) => {
      const memory = createMemoryPatchSandbox({ "draft.txt": "draft\n", "obsolete.txt": "old\n" });
      await plan({
        uncompactedTools: [
          tool("edit"),
          tool("write"),
          createApplyPatchTool(memory.options),
          tool("exec"),
        ],
        editorPreference: "edit_write",
        toolSearch: false,
        allow: reason === "scheduled approval" ? ["exec", "edit", "write"] : null,
        clientTools: [],
        sandboxed: reason === "remote workspace",
        scheduledToolPolicy:
          reason === "scheduled approval"
            ? { version: 1, mode: "trusted", execTarget: { host: "gateway", ask: "always" } }
            : undefined,
        config: { tools: { exec: { host: "gateway", mode: "full" } } },
        checkCatalog: async (catalog) => {
          const patch = catalog.effectiveTools.find((item) => item.name === "apply_patch");
          expect(patch).toBeDefined();
          await patch?.execute("remote", {
            input:
              "*** Begin Patch\n*** Delete File: obsolete.txt\n*** Update File: draft.txt\n*** Move to: final.txt\n@@\n-draft\n+final\n*** End Patch",
          });
          expect([...memory.files.keys()]).toEqual(["/sandbox/final.txt"]);
          expect(memory.files.get("/sandbox/final.txt")?.toString()).toBe("final\n");
        },
      });
    },
  );
  it("restores broader editors when the live Workspace policy clears", async () => {
    const names = ["edit", "write", "apply_patch"];
    await plan({
      uncompactedTools: names.map(tool),
      editorPreference: "apply_patch",
      toolSearch: false,
      allow: null,
      clientTools: [],
      workspaceSession: true,
      config: {
        tools: { fs: { workspaceOnly: false }, exec: { applyPatch: { workspaceOnly: true } } },
      },
      checkCatalog: async (catalog, clearWorkspace) => {
        expect(catalog.effectiveTools.map((t) => t.name)).toEqual(["write", "apply_patch"]);
        clearWorkspace();
        expect(catalog.effectiveTools.map((t) => t.name)).toEqual(names);
      },
    });
  });
  it.each(["apply_patch", "edit_write"] as const)(
    "keeps %s across context-only turns and retains the hook fallback",
    async (editorPreference) => {
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_prompt_build",
            handler: () => ({ prependContext: "A standing intent" }),
          },
        ]),
      );
      try {
        let pin: ReturnType<typeof parseToolSurfaceCheckpoint>;
        const expected =
          editorPreference === "apply_patch" ? ["apply_patch", "exec"] : ["edit", "write", "exec"];
        const fallback = editorPreference === "apply_patch" ? "edit" : "apply_patch";
        for (const turn of [1, 2]) {
          await plan({
            uncompactedTools: ["edit", "write", "apply_patch", "exec"].map(tool),
            editorPreference,
            toolSearch: false,
            allow: null,
            clientTools: [],
            checkCatalog: async (catalog) => {
              await catalog.installToolListingPin(
                (current) => current,
                () => pin?.tools,
              );
              const tools = catalog.effectiveTools;
              if (turn === 1) {
                pin = parseToolSurfaceCheckpoint({
                  tools: tools.map(({ name, description, parameters }) => ({
                    name,
                    description,
                    parameters,
                    mcpIdentity: null,
                  })),
                });
              }
              let active = tools.map((t) => t.name);
              const policy = createPromptBuildToolPolicy({
                session: {
                  getActiveToolNames: () => active,
                  getToolDefinition: (name) => tools.find((t) => t.name === name),
                  setActiveToolsByName: (names) => {
                    active = names;
                  },
                },
                tools,
                uncompactedEffectiveTools: tools,
                effectiveTools: tools,
                codeModeControlsEnabled: false,
                getDeferredEditors: () => catalog.deferredEditors,
              });
              expect(policy.apply(undefined).callableToolNames).toEqual(expected);
              const advertised = ["edit", "write", "apply_patch", "exec"];
              expect(active).toEqual(advertised);
              expect(policy.apply([fallback]).callableToolNames).toEqual([fallback]);
              expect(active).toEqual(advertised);
              expect(policy.apply(["*"]).callableToolNames).toEqual(expected);
              expect(policy.apply([]).callableToolNames).toEqual([]);
              expect(active).toEqual(advertised);
            },
          });
        }
      } finally {
        resetGlobalHookRunner();
      }
    },
  );
  it.each([false, true])(
    "restores callable editors from a saved listing (workspace session: %s)",
    async (workspace) => {
      const editors = ["edit", "write", "apply_patch"].map((name) => {
        const editor = tool(name);
        editor.execute = async () => ({ content: [], details: { name } });
        return editor;
      });
      await plan({
        uncompactedTools: editors,
        editorPreference: "apply_patch",
        toolSearch: false,
        allow: null,
        clientTools: [],
        workspaceSession: workspace,
        config: {
          tools: {
            fs: { workspaceOnly: false },
            exec: { applyPatch: { workspaceOnly: workspace } },
          },
        },
        checkCatalog: async (catalog) => {
          expect(catalog.effectiveTools.map((t) => t.name)).toEqual(["write", "apply_patch"]);
          const pin = parseToolSurfaceCheckpoint({
            tools: ["edit", "write"].map((name) => ({
              name,
              description: name,
              parameters: { type: "object", properties: {} },
              mcpIdentity: null,
            })),
          });
          await catalog.installToolListingPin(
            (current) => current,
            () => pin?.tools,
          );
          for (const name of ["edit", "write"]) {
            const restored = catalog.effectiveTools.find((t) => t.name === name);
            expect(await restored?.execute("restored", {})).toMatchObject({ details: { name } });
          }
        },
      });
    },
  );
  it.each(["direct", "catalog", "directory"] as const)(
    "keeps a refused %s tool listed without advertising a callable capability",
    async (mode) => {
      const source = tool("sessions_spawn");
      const refused = markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(source, gateAgentToolExecution(source, "Unavailable on this turn")),
      );
      const result = await plan({
        visibleTools: mode === "direct" ? [refused] : [tool("dispatch_action")],
        uncompactedTools: [refused],
        catalogToolCount: mode === "direct" ? 0 : 1,
        directory: mode === "directory",
        allow: ["sessions_spawn"],
        clientTools: [],
      });
      expect(result.replayAllowedToolNames.has("sessions_spawn")).toBe(true);
      if (mode === "direct") {
        expect(result.visibleAllowedToolNames.has("sessions_spawn")).toBe(true);
      }
      expect(result.capabilityToolNames.has("sessions_spawn")).toBe(false);
    },
  );

  it.each([true, false])(
    "counts a deferred tool as callable only through a callable dispatch_action (%s)",
    async (dispatchCallable) => {
      const dispatch = tool("dispatch_action");
      const result = await plan({
        visibleTools: [
          dispatchCallable
            ? dispatch
            : markAgentToolExecutionUnavailable(
                copyAgentToolMetadata(dispatch, gateAgentToolExecution(dispatch, "Refused")),
              ),
        ],
        uncompactedTools: [tool("skills_read")],
        catalogToolCount: 1,
        allow: null,
        clientTools: [],
      });
      expect(result.capabilityToolNames.has("skills_read")).toBe(dispatchCallable);
      expect(result.catalogCallable).toBe(dispatchCallable);
    },
  );

  it.each([
    { allow: ["exec"] },
    { allow: ["bash"] },
    { allow: ["read", "write", "exec", "process"] },
  ])("rejects an empty Code Mode catalog with explicit tools $allow", async ({ allow }) => {
    const result = await plan({ codeMode: true, allow, clientTools: [] });
    expect(result.emptyExplicitToolAllowlistError?.message).toContain("No callable tools remain");
    expect(result.emptyExplicitToolAllowlistError?.message).toContain("Fix the allowlist");
    expect(result.hasCallableTools).toBe(false);
  });

  it("admits a shell tool through Code Mode or direct execution", async () => {
    for (const codeMode of [true, false]) {
      const result = await plan({
        codeMode,
        uncompactedTools: [tool("exec")],
        ...(codeMode ? {} : { visibleTools: [tool("exec")] }),
        allow: ["exec"],
        clientTools: [],
      });
      expect(result.emptyExplicitToolAllowlistError).toBeNull();
      expect(result.hasCallableTools).toBe(true);
    }
  });

  it("keeps unselected clients direct without promoting MCP or client capabilities", async () => {
    const remote = tool("sessions_spawn");
    setPluginToolMeta(remote, {
      pluginId: "remote-plugin",
      optional: false,
      mcp: {
        serverName: "remote",
        safeServerName: "remote",
        toolName: "spawn",
        operation: "tool",
      },
    });
    const result = await plan({
      visibleTools: [remote, tool("native_direct")],
      clientTools: [clientTool("sessions_yield")],
      toolSearch: { mode: "tools", include: [{ source: "mcp" }] },
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual([
      "sessions_spawn",
      "native_direct",
      "sessions_yield",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["native_direct"]);
  });

  it("keeps only deferred clients out of visible/live allowlists, not replay", async () => {
    const result = await plan({
      clientTools: [...clientTools, clientTool("client_direct")],
      toolSearch: {
        mode: "tools",
        include: [{ source: "client" }],
        exclude: [{ name: "client_direct" }],
      },
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual(["dispatch_action", "client_direct"]);
    expect([...result.liveAllowedToolNames]).toEqual(["dispatch_action", "client_direct"]);
    expect([...result.replayAllowedToolNames]).toEqual([
      "client_pick_file",
      "client_direct",
      "dispatch_action",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["dispatch_action"]);
    expect(result.hasCallableTools).toBe(true);
  });

  it.each([
    ["an explicit allowlist", { allow: ["read"] }, null],
    ["additive plugin grants", { alsoAllow: ["optional_plugin_tool"] }, null],
    ["a denied command-time request", { allow: ["read"] }, ["read"]],
  ] satisfies Array<[string, NonNullable<OpenClawConfig["tools"]>, string[] | null]>)(
    "resolves a deny-all agent under %s",
    async (_name, tools, allow) => {
      const result = await plan({
        visibleTools: [],
        clientTools: [],
        allow,
        config: {
          tools,
          agents: { entries: { main: { tools: { deny: ["*"] } } } },
        },
      });
      expect(result.hasCallableTools).toBe(false);
      expect(result.visibleAllowedToolNames.size).toBe(0);
      if (allow) {
        expect(result.emptyExplicitToolAllowlistError?.message).toContain(
          "runtime toolsAllow: read",
        );
      } else {
        expect(result.emptyExplicitToolAllowlistError).toBeNull();
      }
    },
  );

  it("lets the stream recognize catalog names without widening visible tools", async () => {
    const foreignTool = tool("sessions_yield");
    setPluginToolMeta(foreignTool, { pluginId: "bundle-mcp", optional: false });
    const catalog = [tool("sessions_spawn"), foreignTool];
    const result = await plan({
      visibleTools: [tool("exec"), tool("wait")],
      uncompactedTools: catalog,
      catalogToolCount: 2,
      codeMode: true,
      allow: [],
    });
    expect([...result.visibleAllowedToolNames]).toEqual(["exec", "wait"]);
    expect([...result.liveAllowedToolNames].toSorted()).toEqual([
      "exec",
      "sessions_spawn",
      "sessions_yield",
      "wait",
    ]);
    expect([...result.replayAllowedToolNames]).toEqual([
      "sessions_spawn",
      "sessions_yield",
      "client_pick_file",
      "exec",
      "wait",
    ]);
    expect([...result.capabilityToolNames]).toEqual(["exec", "wait", "sessions_spawn"]);
    expect(result.hasCallableTools).toBe(true);
  });

  it.each([
    { name: "explicit client", cataloged: true, entries: ["client_pick_file"] },
    { name: "wildcard directory client", cataloged: false, entries: ["client_*"] },
    { name: "explicit control", cataloged: true, entries: ["dispatch_action", "missing_tool"] },
  ])("recognizes $name as callable", async ({ cataloged, entries }) => {
    const result = await plan({
      directory: !cataloged,
      allow: entries,
    });
    expect([...result.visibleAllowedToolNames]).toEqual(
      cataloged ? ["dispatch_action"] : ["dispatch_action", "client_pick_file"],
    );
    expect(result.hasCallableTools).toBe(true);
    expect(result.emptyExplicitToolAllowlistError).toBeNull();
  });

  it("keeps ambiguous deferred names replayable but not directly callable", async () => {
    const result = await plan({
      visibleTools: [tool("tool_search"), tool("tool_describe"), tool("dispatch_action")],
      uncompactedTools: [tool("fake_plugin_tool"), tool("sessions_spawn"), tool("sessions_spawn")],
      catalogToolCount: 3,
      directory: true,
      allow: [],
    });
    expect([...result.liveAllowedToolNames]).toEqual([
      "fake_plugin_tool",
      "tool_search",
      "tool_describe",
      "dispatch_action",
      "client_pick_file",
    ]);
    expect([...result.replayAllowedToolNames]).toContain("sessions_spawn");
    expect([...result.capabilityToolNames]).toEqual(["fake_plugin_tool", "sessions_spawn"]);
  });
});

async function diagnostic(options: Parameters<typeof plan>[0] = {}) {
  const result = await plan({ visibleTools: [], allow: [], ...options });
  return result.emptyExplicitToolAllowlistError;
}

describe("explicit tool allowlist diagnostics", () => {
  it.each([
    { otherwiseCallable: true, executionAllow: ["mobile_ui"], textTurn: true },
    { otherwiseCallable: true, executionAllow: ["nodes"], textTurn: false },
    { otherwiseCallable: false, executionAllow: ["mobile_ui"], textTurn: false },
  ])(
    "only permits a text turn for a missing Android route that policy would allow ($otherwiseCallable, $executionAllow)",
    async ({ otherwiseCallable, executionAllow, textTurn }) => {
      const error = await diagnostic({
        allow: ["mobile_ui"],
        mobileUiOtherwiseCallable: otherwiseCallable,
        toolExecutionAllow: executionAllow,
        clientTools: [],
      });
      if (textTurn) {
        expect(error).toBeNull();
      } else {
        expect(error?.message).toContain("no registered tools matched");
      }
    },
  );

  it.each([
    ["skill_workshop", true, false, "no registered tools matched"],
    ["query_db", true, false, "no registered tools matched"],
    ["skill_workshop", false, false, "selected model does not support tools"],
    ["skill_workshop", true, true, "tools are disabled for this run"],
  ] as const)(
    "reports the relevant gate for %s (enabled=%s, disabled=%s)",
    async (entry, toolsEnabled, disableTools, expected) => {
      const error = await diagnostic({
        allow: [entry],
        toolsEnabled,
        disableTools,
        sandboxed: true,
      });
      expect(error?.message).toContain(expected);
      expect(error?.message).toContain(`runtime toolsAllow: ${entry}`);
    },
  );

  it.each([
    {
      name: "unmatched config allowlist",
      options: { configAllow: [" query_db ", ""], allow: ["missing_tool"] },
      messages: [
        "No callable tools remain",
        "tools.allow: query_db; runtime toolsAllow: missing_tool",
        "no registered tools matched",
      ],
    },
    {
      name: "model without tools",
      options: { agentAllow: ["query_db"], toolsEnabled: false },
      messages: ["agents.main.tools.allow: query_db", "the selected model does not support tools"],
    },
  ])("fails closed for $name", async ({ options, messages }) => {
    const error = await diagnostic(options);
    for (const message of messages) {
      expect(error?.message).toContain(message);
    }
  });

  it.each([
    { configAllow: ["lobster", "llm-task"], disableTools: true },
    { configAllow: ["*", "read", "cron"], effectiveToolsAllow: [] },
    {},
  ])("allows intentionally tool-less or unrestricted runs: %j", async (options) => {
    expect(await diagnostic(options)).toBeNull();
  });

  const linked = (...limits: string[][]): SandboxToolPolicy => ({
    allow: attachToolAllowlistIntersection(limits.flat(), limits),
  });

  it.each<{ name: string; groupPolicy: SandboxToolPolicy; message?: string }>([
    { name: "linked lists without a common tool", groupPolicy: linked(["read"], ["write"]) },
    { name: "a linked list that is empty", groupPolicy: linked(["read"], []) },
    { name: "an unknown entry in one linked list", groupPolicy: linked(["raed"], ["read"]) },
    {
      name: "an unknown entry",
      groupPolicy: { allow: ["raed"] },
      message: "group tools.allow: raed",
    },
    {
      name: "a tool that the other policy denies",
      groupPolicy: { ...linked(["exec"]), deny: ["exec"] },
    },
  ])("judges $name", async ({ groupPolicy, message }) => {
    const error = await diagnostic({ groupPolicy, clientTools: [] });
    if (message) {
      expect(error?.message).toContain(message);
    } else {
      expect(error).toBeNull();
    }
  });

  it.each([
    { name: "one list", groupPolicy: { allow: ["read"] } },
    { name: "linked lists", groupPolicy: linked(["*"], ["read"]) },
  ])("names the model without tool support beside $name", async ({ groupPolicy }) => {
    const error = await diagnostic({ groupPolicy, toolsEnabled: false, clientTools: [] });
    expect(error?.message).toContain("the selected model does not support tools");
  });

  it("answers without tools when another list beside linked lists has an unknown entry", async () => {
    const groupPolicy = linked(["*"], ["read"]);
    expect(await diagnostic({ groupPolicy, configAllow: ["raed"], clientTools: [] })).toBeNull();
  });

  it("still enforces command-time allowlists beside linked lists", async () => {
    const groupPolicy = linked(["*"], ["read"]);
    const options = { groupPolicy, configAllow: ["raed"], clientTools: [] };
    const error = await diagnostic({ ...options, allow: ["query_db"] });
    expect(error?.message).toContain("(runtime toolsAllow: query_db)");
    expect(
      await diagnostic({ ...options, allow: ["mobile_ui"], mobileUiOtherwiseCallable: true }),
    ).toBeNull();
  });

  it("still enforces command-time allowlists for explicitly tool-less runs", async () => {
    const error = await diagnostic({
      configAllow: ["read"],
      allow: ["query_db"],
      effectiveToolsAllow: [],
    });
    expect(error?.message).toContain("runtime toolsAllow: query_db");
    expect(error?.message).not.toContain("tools.allow: read");
  });
});
