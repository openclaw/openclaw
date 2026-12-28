import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { AgentDefaultsBaseSchema } from "../../../config/zod-schema.agent-defaults-base.js";
import type { ProviderDecisionOutcome } from "../../../decisions/provider-outcomes.js";
import type { DecisionProviderV1 } from "../../../decisions/provider-types.js";
import { registered } from "../../../decisions/runtime.test-support.js";
import * as operatorInvocation from "../../../gateway/operator-invocation-authority.js";
import type { Tool } from "../../../llm/types.js";
import type { PluginHookBeforePromptBuildResult } from "../../../plugins/hook-types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createOwnershipRecord } from "../../../plugins/registry-ownership.test-support.js";
import { createTestPluginRegistry } from "../../../plugins/registry-runtime.test-helpers.js";
import { resetPluginRuntimeStateForTest } from "../../../plugins/runtime.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { disposeAllCodeModeRuns } from "../../code-mode-state.js";
import { createCodeModeTools } from "../../code-mode.js";
import { forgetPromptBuildDrainCacheForRun } from "../../plugin-turn-context.js";
import {
  createAssistant,
  createAssistantResultStream,
  mockToolTurn,
  streamMocks,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "../../tool-search-catalog.js";
import { createToolSearchTools } from "../../tool-search.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptPromptAssembly } from "./attempt-prompt-build.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

vi.mock("../../../plugins/host-hook-state.js", () => ({
  drainPluginNextTurnInjectionContext: vi.fn(async () => ({ queuedInjections: [] })),
}));
registerAgentSessionLoopTestLifecycle();
afterEach(() => {
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
});
const result = (probabilityTrue = 0.1): ProviderDecisionOutcome => ({
  status: "ok",
  result: {
    model: "model",
    answers: {
      missing_request_context: { type: "boolean", probabilityTrue: 0.1 },
      next_response_needs_tools: { type: "boolean", probabilityTrue },
    },
  },
});
function config(enabled = true): OpenClawConfig {
  return {
    agents: {
      defaults: AgentDefaultsBaseSchema.parse({
        experimental: { decisionAssistance: enabled },
        decisionModel: "fixture/model",
      }),
    },
  };
}
function toolDefinitions(tools: readonly Tool[]) {
  return tools.map(({ name, description, parameters }) =>
    JSON.stringify({ name, description, parameters }),
  );
}
function captureRequests(reply = () => "done") {
  const captures: string[][] = [];
  streamMocks.streamSimple.mockImplementation((model, context) => {
    captures.push(toolDefinitions(context.tools ?? []));
    return createAssistantResultStream(createAssistant(model, reply()));
  });
  return captures;
}
const modes = ["structured", "search", "code"] as const;
const lookupRequests = {
  structured: { name: "inspect_file", arguments: {} },
  search: { name: "dispatch_action", arguments: { id: "inspect_file", args: {} } },
  code: { name: "exec", arguments: { code: "return await inspect_file({});" } },
};
const authorityChanges = ["opt-out", "owner-close", "abort"] as const;
function recallRunner(
  requiresToolAuthority: true | "after-prefilter" = "after-prefilter",
  fields?: PluginHookBeforePromptBuildResult,
) {
  const builder = createTestPluginRegistry();
  const record = createOwnershipRecord("recall", { origin: "bundled" });
  builder.registry.plugins.push(record);
  const api = builder.createApi(record, { config: {} });
  if (fields) {
    api.on("before_prompt_build", () => fields);
  }
  api.on(
    "before_prompt_build",
    (_event, ctx) =>
      ctx.toolAuthority?.allows("inspect_file") ? { appendContext: "Saved context" } : undefined,
    { requiresToolAuthority },
  );
  return createHookRunner(builder.registry);
}
let sequence = 0;
async function fixture(
  cfg = config(),
  mode: "structured" | "search" | "code" = "structured",
  hookRunner: Parameters<
    typeof prepareEmbeddedAttemptPromptAssembly
  >[0]["hookRunner"] = recallRunner(),
  toolSurface: { names?: string[]; forceToolNames?: string[]; clientOnly?: boolean } = {},
) {
  const call = vi.fn<DecisionProviderV1["evaluate"]>(async () => result());
  registered(call);
  const runId = "prefilter-" + ++sequence;
  const tools = (toolSurface.names ?? ["inspect_file", "message", "decision_evaluate"]).map(
    createStubTool,
  );
  const lookup = vi.spyOn(tools[0]!, "execute").mockResolvedValue({
    content: [{ type: "text", text: "Found the notes." }],
    details: { result: "Found the notes." },
  });
  const catalogRef = mode === "structured" ? undefined : createToolSearchCatalogRef();
  if (mode === "code") {
    onTestFinished(disposeAllCodeModeRuns);
  }
  const controlTools =
    mode === "search"
      ? createToolSearchTools({ runId, catalogRef })
      : mode === "code"
        ? createCodeModeTools({ runId, catalogRef })
        : [];
  const { session, sessionManager } = await createTestSession({
    customTools: [...tools, ...controlTools],
  });
  session.setActiveToolsByName(
    mode === "structured"
      ? tools.map((t) => t.name)
      : [...controlTools.map((t) => t.name), "message"],
  );
  if (catalogRef) {
    registerHeadlessToolSearchCatalog({
      catalogRef,
      tools: tools.filter((tool) => tool.name !== "message"),
    });
  }
  const policy = createPromptBuildToolPolicy({
    session,
    effectiveTools: toolSurface.clientOnly
      ? []
      : mode === "structured"
        ? tools
        : [...controlTools, tools[1]!],
    uncompactedEffectiveTools: toolSurface.clientOnly ? [] : tools,
    tools: toolSurface.clientOnly ? [] : tools,
    catalogRef,
    codeModeControlsEnabled: mode === "code",
    forceToolNames: toolSurface.forceToolNames ?? ["message", "denied"],
  });
  const owner = prepareSystemAgentRunAdmission(cfg, runId, "main", "prefilter-test");
  onTestFinished(() => {
    owner.close();
    forgetPromptBuildDrainCacheForRun(runId);
  });
  const controller = new AbortController();
  const attempt: Parameters<typeof prepareEmbeddedAttemptPromptAssembly>[0]["attempt"] = {
    admittedRunContext: await owner.admit("embedded"),
    config: cfg,
    model: testModel,
    provider: testModel.provider,
    prompt: "Hello",
    runId,
    sessionId: runId,
    sessionPersistence: "detached",
    trigger: "user",
    toolAuthorityFingerprint: "turn-policy",
    workspaceDir: "/synthetic",
    abortSignal: controller.signal,
    supportsTurnScopedToolRestrictions: true,
  };
  const assemble = (overrides: Partial<EmbeddedRunAttemptParams> = {}) =>
    prepareEmbeddedAttemptPromptAssembly({
      attempt: { ...attempt, ...overrides },
      activeSession: session,
      sessionManager,
      hookRunner,
      hookAgentId: "main",
      diagnosticTrace: { traceId: "11111111111111111111111111111111" },
      isRawModelRun: false,
      sessionAgentId: "main",
      runtimeModel: testModel.id,
      systemPromptText: "System",
      hasBaselineTools: policy.hasBaselineTools,
      applyPromptBuildToolsAllow: (...args) => policy.apply(...args).callableToolNames,
      setActiveSessionSystemPrompt: () => {},
    });
  const submit = async (
    assembly: Awaited<ReturnType<typeof assemble>>,
    persistToolResultProjections: () => Promise<void>,
  ) =>
    submitEmbeddedAttemptPrompt({
      attempt,
      activeSession: session,
      contextTokenBudget: 8000,
      images: [],
      modelPrompt: assembly.effectivePrompt,
      transcriptPrompt: assembly.effectivePrompt,
      systemPrompt: session.agent.state.systemPrompt,
      runtimeOnly: false,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      toolResultMaxChars: 4000,
      toolResultAggregateMaxChars: 8000,
      trajectoryRecorder: null,
      onFinalPromptText: () => {},
      assertHostActive: assembly.assertHostActive,
      persistToolResultProjections,
      promptActiveSession: (prompt, options) => session.prompt(prompt, options),
    });
  return { call, assemble, submit, session, policy, catalogRef, controller, owner, tools, lookup };
}

describe("prompt assembly with registered Decision runtime", () => {
  it.each(modes)(
    "runs an allowed %s call when the Decision model predicts text only",
    async (mode) => {
      const f = await fixture(config(), mode, undefined, { forceToolNames: [] });
      const prompt = "Look up the project notes.";
      const assembly = await f.assemble({ prompt });
      expect(f.call).toHaveBeenCalledOnce();
      expect(assembly.promptBuildAppendContext).toBeUndefined();
      mockToolTurn([{ type: "toolCall", id: "lookup", ...lookupRequests[mode] }]);
      await f.session.prompt(prompt);
      expect(f.lookup).toHaveBeenCalledOnce();
      expect(f.session.messages).toContainEqual(
        expect.objectContaining({
          role: "toolResult",
          toolCallId: "lookup",
          content: [expect.objectContaining({ text: expect.stringContaining("Found the notes.") })],
        }),
      );
    },
  );

  it.each([true, "after-prefilter"] as const)(
    "preserves required actions and filters optional recall on a resumed turn (%s)",
    async (mode) => {
      const f = await fixture(config(), "structured", recallRunner(mode));
      f.call.mockResolvedValue(result(0.1));
      captureRequests(() => "Hello.");
      await f.session.prompt("Hello.");
      const assembly = await f.assemble({ prompt: "Thanks." });
      expect(f.call).toHaveBeenCalledTimes(mode === true ? 0 : 1);
      expect(assembly.promptBuildAppendContext).toBe(mode === true ? "Saved context" : undefined);
    },
  );
  it.each([false, true])(
    "keeps host and client tools callable across predictions (client-only=%s)",
    async (clientOnly) => {
      const names = [clientOnly ? "client_lookup" : "inspect_file"];
      const { call, ...f } = await fixture(config(), "structured", undefined, {
        names,
        forceToolNames: clientOnly ? undefined : [],
        clientOnly,
      });
      await f.assemble();
      expect(f.policy.current.callableToolNames).toEqual(names);
      expect(f.session.getActiveToolNames()).toEqual(names);
      expect(f.policy.current.effectiveTools).toEqual(clientOnly ? [] : f.tools);
      call.mockResolvedValue(result(0.9));
      await f.assemble();
      expect(call).toHaveBeenCalledTimes(2);
      expect(f.session.getActiveToolNames()).toEqual(names);
    },
  );

  it("skips prediction without optional recall", async () => {
    const f = await fixture(config(), "structured", null);
    await f.assemble();
    expect(f.call).not.toHaveBeenCalled();
    expect(f.policy.current.callableToolNames).toContain("inspect_file");
  });

  it("enforces an explicit empty hook allowlist even when a listed tool is requested", async () => {
    const f = await fixture(config(), "code", recallRunner("after-prefilter", { toolsAllow: [] }), {
      forceToolNames: [],
    });
    const prompt = "Look up the project notes.";
    await f.assemble({ prompt });
    mockToolTurn([{ type: "toolCall", id: "lookup", ...lookupRequests.code }]);
    await f.session.prompt(prompt);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.catalogRef?.current?.entries).toEqual([]);
    expect(f.session.messages).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "lookup",
        details: expect.objectContaining({ gated: true }),
      }),
    );
  });

  it("retains tools when the harness does not support turn-scoped restrictions", async () => {
    const { call, ...f } = await fixture();
    await f.assemble({ supportsTurnScopedToolRestrictions: false });
    expect(call).not.toHaveBeenCalled();
    expect(f.session.getActiveToolNames()).toEqual([
      "inspect_file",
      "message",
      "decision_evaluate",
    ]);
  });
  it.each(modes)("keeps the admitted Decision result for final %s dispatch", async (mode) => {
    for (const change of ["opt-out", "model-change"] as const) {
      const cfg = config();
      setRuntimeConfigSnapshot(cfg);
      const f = await fixture(cfg, mode);
      const offeredToolNames = f.session.getActiveToolNames();
      const offered = toolDefinitions(f.session.agent.state.tools);
      const assembly = await f.assemble();
      expect(f.session.getActiveToolNames()).toEqual(offeredToolNames);
      expect(assembly.promptBuildAppendContext).toBeUndefined();
      expect(f.policy.current.callableToolNames).toContain("message");
      const entered = createDeferredCore();
      const barrier = createDeferredCore();
      const captured = captureRequests();
      const pending = f.submit(assembly, async () => {
        entered.resolve();
        await barrier.promise;
      });
      await entered.promise;
      expect(captured).toEqual([]);
      const next = config(change !== "opt-out");
      if (change === "model-change") {
        next.agents!.defaults!.decisionModel = "fixture/replacement";
      }
      setRuntimeConfigSnapshot(next);
      barrier.resolve();
      await pending;
      expect(captured).toEqual([offered]);
      expect(f.policy.current.callableToolNames).not.toContain("denied");
      if (f.catalogRef) {
        expect(f.catalogRef.current?.entries.map((entry) => entry.name)).toContain("inspect_file");
      }
    }
  });

  it.each(authorityChanges)("handles a pending evaluation after %s", async (change) => {
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const cfg = config();
    setRuntimeConfigSnapshot(cfg);
    const { call, ...f } = await fixture(cfg);
    call.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return result();
    });
    const pending = f.assemble();
    await entered.promise;
    if (change === "opt-out") {
      setRuntimeConfigSnapshot(config(false));
    } else if (change === "owner-close") {
      f.owner.close();
    } else {
      f.controller.abort(new Error("cancelled"));
    }
    release.resolve();
    if (change === "opt-out") {
      expect((await pending).promptBuildAppendContext).toBeUndefined();
      const next = await f.assemble({ config: config(false) });
      expect(next.promptBuildAppendContext).toBe("Saved context");
      expect(call).toHaveBeenCalledTimes(1);
    } else {
      await expect(pending).rejects.toThrow();
    }
    expect(f.policy.current.tools).toHaveLength(3);
  });
  it("retains baseline on provider unavailability and skips continuation/fallback inference", async () => {
    const { call, ...f } = await fixture();
    call.mockResolvedValue({ status: "unavailable", reason: "transport" });
    await f.assemble();
    expect(f.policy.current.tools).toHaveLength(3);
    await f.assemble({ skipPreparedUserTurnMessage: true });
    await f.assemble({ fallbackActive: true });
    expect(f.policy.current.tools).toHaveLength(3);
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("observes opt-out across operator preparation", async () => {
    let revoked = false;
    const cfg = config();
    setRuntimeConfigSnapshot(cfg);
    const { call, ...f } = await fixture(cfg);
    const original = operatorInvocation.captureAmbientGatewayOperatorAuthority;
    const capture = vi
      .spyOn(operatorInvocation, "captureAmbientGatewayOperatorAuthority")
      .mockImplementationOnce(async (params) => {
        const authority = await original(params);
        expect(call.mock.calls.length, "operator barrier must precede provider I/O").toBe(0);
        setRuntimeConfigSnapshot(config(false));
        revoked = true;
        return authority;
      });
    onTestFinished(() => capture.mockRestore());
    await f.assemble({ sessionKey: "agent:main:consent-transition" });
    expect(revoked).toBe(true);
    expect(call).not.toHaveBeenCalled();
    expect(f.policy.current.tools).toHaveLength(3);
  });

  it("keeps Code Mode callable when the earlier tool exchange no longer fits", async () => {
    const f = await fixture(config(), "code", undefined, { forceToolNames: [] });
    mockToolTurn([{ type: "toolCall", id: "check", ...lookupRequests.code }]);
    let reply = "Waiting for the device. " + "x".repeat(4_500);
    const captures = captureRequests(() => reply);
    await f.session.prompt("Check the device.");
    reply = "The last check is still pending. " + "y".repeat(1_500);
    await f.session.prompt("Where did we pause?");
    const prompt = "It's connected now.";
    await f.assemble({ prompt });
    const exec = f.session.agent.state.tools.find((tool) => tool.name === "exec")!;
    const resumed = await exec.execute("resume", lookupRequests.code.arguments);
    expect(resumed.content).toMatchObject([{ text: expect.stringContaining("Found the notes.") }]);
    expect(f.lookup).toHaveBeenCalledTimes(2);
    expect(f.policy.current.callableToolNames).toContain("inspect_file");
    expect(f.call).not.toHaveBeenCalled();
    await f.session.prompt(prompt);
    const chat = await f.assemble({ prompt: "Thanks." });
    expect(f.call).toHaveBeenCalledOnce();
    expect(chat.promptBuildAppendContext).toBeUndefined();
    expect(f.policy.current.callableToolNames).toContain("exec");
    await f.session.prompt("Thanks.");
    expect(captures.at(-1)).toEqual(captures[0]);
  });

  it.each(modes)("filters and restores optional recall without changing %s tools", async (mode) => {
    const hookFields = {
      prependContext: "  Operating guidance  ",
      appendSystemContext: "Guide suffix\n",
    };
    const { call, ...f } = await fixture(
      config(),
      mode,
      recallRunner("after-prefilter", hookFields),
    );
    call.mockResolvedValue(result(0.9));
    let reply = "Would you like an explanation?";
    const captures = captureRequests(() => reply);
    const submit = async (prompt: string) => {
      const assembly = await f.assemble({ prompt });
      await f.session.prompt(prompt);
      return assembly.promptBuildAppendContext;
    };
    expect(await submit("Help me understand this example.")).toBe("Saved context");
    call.mockResolvedValue(result(0.1));
    reply = "Here is the explanation.";
    expect(await submit("Yes")).toBeUndefined();
    expect(call.mock.calls[1]?.[0].state).toMatchObject({
      latestRequest: "Yes",
      beforePromptBuild: hookFields,
      recentConversation: [
        { user: "Help me understand this example.", assistant: "Would you like an explanation?" },
      ],
    });
    expect(captures[1]).toEqual(captures[0]);
    expect(f.policy.current.callableToolNames).toContain("inspect_file");
    call.mockResolvedValue(result(0.9));
    expect(await submit("Read package.json now.")).toBe("Saved context");
    expect(captures[2]).toEqual(captures[0]);
    expect(f.policy.current.callableToolNames).toContain("inspect_file");
    expect(f.policy.current.callableToolNames).not.toContain("denied");
  });
});
