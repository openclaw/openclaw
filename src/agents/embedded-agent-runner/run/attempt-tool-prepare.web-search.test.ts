import path from "node:path";
import { afterAll, afterEach, assert, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runWithAgentToolExecutionContext } from "../../../../packages/agent-core/src/tool-execution-context.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.entry.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { SessionWorkStartInvalidatedError } from "../../../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { collectForRetentionCheck, expectCollected } from "../../../test-utils/retention.js";
import {
  prepareSystemAgentRunAdmission,
  prepareAgentRunAdmission,
  createOperationalRunInstanceRef,
} from "../../admitted-run-context.js";
import { createTestOperatorAuthority } from "../../admitted-run-context.test-support.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.js";
import type { AnyAgentTool } from "../../agent-tools.types.js";
import { markCodeModePermissionChangeResult } from "../../code-mode-permission-change.js";
import { resetCodeModeTestState, resultText } from "../../code-mode.test-support.js";
import { prepareCoreToolPolicy } from "../../prepared-tool-surface.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../../subagents/registry/subagent-registry-memory.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "../../tool-search-catalog.js";
import { createToolSearchTools } from "../../tool-search.js";
import { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { getHoisted, resetEmbeddedAttemptHarness } from "./attempt-spawn-workspace.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

const { createOpenClawCodingToolsMock: codingTools } = getHoisted();
beforeEach(() => resetEmbeddedAttemptHarness());
afterEach(() => vi.restoreAllMocks());

async function createFixture(
  overrides: Partial<EmbeddedRunAttemptInternalParams> = {},
  authority?: Parameters<typeof prepareSystemAgentRunAdmission>[5],
  runAbortController = new AbortController(),
) {
  await using resources = new AsyncDisposableStack();
  const config = overrides.config ?? { tools: { codeMode: false, toolSearch: { enabled: false } } };
  const admission = prepareSystemAgentRunAdmission(
    config,
    overrides.runId ?? "attribution",
    "main",
    "test",
    undefined,
    authority,
  );
  resources.defer(() => admission.close());
  const provider = overrides.provider ?? "anthropic";
  const openai = provider === "openai";
  const attempt = {
    config,
    runId: "attribution",
    sessionId: "attribution",
    sessionKey: "agent:main:attribution",
    modelId: "test-model",
    authProfileId: "selected-search-profile",
    provider,
    model: makeProviderModelFixture({
      id: "test-model",
      provider,
      api: openai ? "openai-responses" : "anthropic-messages",
      baseUrl: openai ? "https://api.openai.com/v1" : "https://api.anthropic.com",
    }),
    authProfileStore: { version: 1, profiles: {} },
    admittedRunContext: await admission.admit("embedded"),
    ...overrides,
  } as EmbeddedRunAttemptInternalParams;
  const result = await prepareEmbeddedAttemptToolBase({
    attempt,
    agentDir: attempt.agentDir ?? "/tmp/attribution-agent",
    setup: createAttemptSetupFixture({
      sandboxSessionKey: attempt.sandboxSessionKey ?? attempt.sessionKey!,
    }),
    markCoreToolStage: () => {},
    onYield: async () => {},
    runAbortController,
    runTrace: { traceId: "1234567890abcdef1234567890abcdef" },
    skillUsagePaths: [],
    skillsSnapshot: undefined,
    skillEnv: { SKILL_FIXTURE_KEY: "own" },
    codeModeSkills: [],
    toolSearchCatalogExecutor: async () => ({ content: [], details: {} }),
  });
  resources.defer(() => result.toolSurfaceRuntime.cleanup());
  resources.defer(() => result.releaseTools("test-complete"));
  const lifetime = resources.move();
  return { attempt, result, admission, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}

let state: OpenClawTestState;
let storePath: string;
const dashboardSessionKey = "agent:main:dashboard:search-guidance";
const childSessionKey = "agent:main:dashboard:search-denied-child";

beforeAll(async () => {
  state = await createOpenClawTestState({
    label: "prepared-search-guidance",
    scenario: "minimal",
  });
  storePath = path.join(state.sessionsDir(), "sessions.json");
  await replaceSessionEntry(
    { storePath, sessionKey: dashboardSessionKey },
    { sessionId: "search-guidance", updatedAt: 1 },
  );
  await replaceSessionEntry(
    { storePath, sessionKey: childSessionKey },
    {
      sessionId: "search-denied-child",
      updatedAt: 1,
      spawnDepth: 1,
      spawnedBy: dashboardSessionKey,
      inheritedToolPolicyVersion: 1,
      inheritedToolDeny: ["web_search"],
    },
  );
});
afterAll(async () => await state?.cleanup());

it("passes the current sender and trigger to embedded tool hooks", async () => {
  await using fixture = await createFixture({
    trigger: "user",
    messageChannel: "whatsapp",
    agentAccountId: "work",
    senderId: "alice",
    currentMessagingTarget: "direct",
    currentThreadTs: "thread",
  });
  expect(fixture.result.toolHookContext).toMatchObject({
    trigger: "user",
    turnSourceChannel: "whatsapp",
    turnSourceTo: "direct",
    turnSourceAccountId: "work",
    turnSourceThreadId: "thread",
    requester: { channel: "whatsapp", accountId: "work", senderId: "alice" },
  });
});

it("keeps scheduled tool hooks distinct from user turns", async () => {
  await using fixture = await createFixture({ trigger: "cron" });
  expect(fixture.result.toolHookContext.trigger).toBe("cron");
  expect(fixture.result.toolHookContext.requester?.senderId).toBeUndefined();
});

it("shows pending results for the shared-main DM execution session in Code Mode", async () => {
  const sessionKey = "agent:main:main";
  const sandboxSessionKey = "agent:main:telegram:direct:123";
  const config = { session: { store: storePath }, tools: { codeMode: true } };
  codingTools.mockReturnValue([createStubTool("read")]);
  await using fixture = await createFixture({ sessionKey, sandboxSessionKey, config });
  const run = createSubagentRunRecord({
    runId: "dm-child",
    requesterSessionKey: sessionKey,
    requesterStorePath: resolvePhysicalSessionStorePath({ sessionKey, agentId: "main" }, config),
    expectsCompletionMessage: true,
    endedAt: Date.now(),
  });
  subagentRuns.set(run.runId, run);
  try {
    const { result } = fixture;
    expect(codingTools.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: sandboxSessionKey,
      runSessionKey: sessionKey,
    });
    const { tools } = result.toolSurfaceRuntime.compactTools(result.toolsRaw, {
      hookContext: result.toolHookContext,
    });
    const exec = tools.find((tool) => tool.name === "exec")!;
    const output = await exec.execute("dm-cell", { code: 'text("done");' });
    expect(resultText(output)).toContain("done");
    expect(resultText(output)).toMatch(/1 queued.*sessions_yield/);
  } finally {
    subagentRuns.delete(run.runId);
    await resetCodeModeTestState();
  }
});

it.each(["completion", "permission change"] as const)(
  "retained %s signals release the retiring run without changing cancellation",
  async (outcome) => {
    class RetiringRun {
      settle(result: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>) {
        return outcome === "completion"
          ? result.releaseTools("completion")
          : result.refreshPermissionMode(null, () => {});
      }
    }
    const retained = await (async () => {
      await using fixture = await createFixture();
      const signal = fixture.result.toolAbortSignal;
      let reasonAtAbort: unknown;
      signal.addEventListener("abort", () => (reasonAtAbort = signal.reason), { once: true });
      const run = new RetiringRun();
      await run.settle(fixture.result);
      return { signal, reasonAtAbort, run: new WeakRef(run) };
    })();
    await collectForRetentionCheck("retiring-run", 1);
    if (retained.run.deref() !== undefined) {
      await expectCollected(retained.run);
    }
    expect(retained.signal.aborted).toBe(true);
    expect(retained.signal.reason).toBe(retained.reasonAtAbort);
    if (outcome === "completion") {
      expect(retained.signal.reason).toBeInstanceOf(DOMException);
      expect(retained.signal.reason).toHaveProperty("name", "AbortError");
    } else {
      const details = { status: "failed", code: "aborted", error: "original failure" };
      markCodeModePermissionChangeResult(details, retained.signal);
      expect(details.error).toContain("Permission change interrupted this Code Mode program.");
    }
  },
);

it.each(
  (["built-in", "catalog"] as const).flatMap((surface) =>
    (["retired source", "capture invalidated"] as const).map((outcome) => ({ surface, outcome })),
  ),
)(
  "aborts $surface tools before parameter preparation or effects ($outcome)",
  async ({ surface, outcome }) => {
    const authority = createTestOperatorAuthority({
      profileId: "reviewer-caller",
      scopes: [],
    });
    const skillsSnapshot = {
      prompt: "",
      skills: [
        {
          name: "autoreview",
          source: { filePath: "/managed/autoreview/SKILL.md", fileHost: "gateway" as const },
        },
      ],
    };
    const entered = createDeferred();
    const baseline = createDeferred();
    const runAbortController = new AbortController();
    const failure = new SessionWorkStartInvalidatedError("capture invalidated");
    const prepare = vi.fn(async (params: unknown) => params);
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    const fixtureTool: AnyAgentTool = {
      ...createStubTool("write"),
      prepareBeforeToolCallParams: prepare,
      execute,
    };
    let pending: ReturnType<AnyAgentTool["execute"]> | undefined;
    codingTools.mockImplementation((options) =>
      surface === "built-in"
        ? [
            wrapToolWithBeforeToolCallHook(fixtureTool, {
              awaitSessionDiffBaseline: options?.awaitSessionDiffBaseline,
            }),
          ]
        : [],
    );
    await using fixture = await createFixture(
      {
        skillsSnapshot,
        awaitSessionDiffBaseline: async () => {
          entered.resolve();
          await baseline.promise;
        },
      },
      authority,
      runAbortController,
    );
    const { result, admission } = fixture;
    try {
      const builtInOptions = codingTools.mock.calls[0]?.[0];
      expect(builtInOptions?.pluginExecutionAuthority).toBe(authority);
      expect(builtInOptions?.pluginExecutionSkillsSnapshot).toBe(skillsSnapshot);
      expect(() => builtInOptions?.assertInvocationCurrent?.()).not.toThrow();
      const tool =
        surface === "built-in"
          ? result.toolsRaw[0]
          : wrapToolWithBeforeToolCallHook(fixtureTool, result.toolHookContext);
      assert(tool);
      pending = tool.execute(`${surface}-attribution`, {});
      await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        `${surface} tool bypassed attribution`,
      );
      expect([prepare.mock.calls, execute.mock.calls]).toEqual([[], []]);
      if (outcome === "retired source") {
        admission.close();
        baseline.resolve();
      } else {
        baseline.reject(failure);
      }
      await expect(pending).rejects.toThrow();
      expect(runAbortController.signal.aborted).toBe(true);
      expect(() => builtInOptions?.assertInvocationCurrent?.()).toThrow();
      if (outcome === "capture invalidated") {
        expect(runAbortController.signal.reason).toBe(failure);
      }
      expect([prepare.mock.calls, execute.mock.calls]).toEqual([[], []]);
    } finally {
      baseline.resolve();
      await pending?.catch(() => undefined);
    }
  },
);

it.each([
  { name: "ordinary unconfigured", expected: true },
  { name: "dashboard unconfigured", dashboard: true, expected: true },
  { name: "configured", configured: true, expected: false },
  { name: "policy denied", deny: true, expected: false },
  { name: "inherited dashboard policy denied", inheritedDeny: true, expected: false },
  { name: "globally disabled", disabled: true, expected: false },
  { name: "session disabled", sessionDisabled: true, expected: false },
  { name: "native OpenAI", provider: "openai", expected: false, callable: true },
  { name: "native Anthropic", provider: "anthropic", expected: false, callable: true },
  {
    name: "native Anthropic inherited denial",
    provider: "anthropic",
    inheritedDeny: true,
    expected: false,
  },
  { name: "native denied", provider: "openai", deny: true, expected: false },
  { name: "native inherited denial", provider: "openai", inheritedDeny: true, expected: false },
  { name: "native disabled", provider: "openai", disabled: true, expected: false },
  { name: "native session disabled", provider: "openai", sessionDisabled: true, expected: false },
  { name: "native runtime denied", provider: "openai", runtimeDenied: true, expected: false },
  { name: "native execution denied", provider: "openai", executionDenied: true, expected: false },
  { name: "native tools disabled", provider: "openai", toolsDisabled: true, expected: false },
  { name: "native raw run", provider: "openai", raw: true, expected: false },
  {
    name: "native withheld from children by deployment policy",
    provider: "openai",
    gatewayPolicy: { allow: ["sessions_spawn"] },
    expected: false,
    callable: true,
  },
  {
    name: "native withheld from children by a deployment action rule",
    provider: "openai",
    gatewayPolicy: { allow: ["web_search"], actions: { web_search: ["query"] } },
    expected: false,
    callable: true,
  },
])("keeps search guidance and admission truthful for $name on rebuild", async (scenario) => {
  const config: OpenClawConfig = {
    session: { store: storePath },
    tools: {
      codeMode: true,
      allow: ["web_search"],
      toolSearch: { enabled: false },
      ...(scenario.deny ? { deny: ["web_search"] } : {}),
      ...(scenario.disabled ? { web: { search: { enabled: false } } } : {}),
      gatewayPolicy: scenario.gatewayPolicy,
    },
  };
  codingTools.mockImplementation((options) => {
    options?.onWebSearchConfiguration?.(scenario.configured === true);
    options?.inheritedToolAllowlistRef?.push("sessions_spawn");
    return [];
  });
  await using fixture = await createFixture({
    config,
    runId: "search-guidance",
    sessionId: scenario.inheritedDeny ? "search-denied-child" : "search-guidance",
    sessionKey: scenario.inheritedDeny
      ? childSessionKey
      : scenario.dashboard
        ? dashboardSessionKey
        : "agent:main:search-guidance",
    agentDir: state.agentDir(),
    provider: scenario.provider ?? "messages-proxy",
    toolsAllow: scenario.runtimeDenied ? ["exec"] : ["web_search", "exec"],
    toolExecutionAllow: scenario.executionDenied ? ["read"] : undefined,
    disableTools: scenario.toolsDisabled,
    modelRun: scenario.raw,
    toolOverrides: scenario.sessionDisabled ? { webSearch: false } : undefined,
  });
  const { result, attempt } = fixture;
  if (scenario.toolsDisabled || scenario.raw) {
    expect(codingTools).not.toHaveBeenCalled();
  } else {
    expect(codingTools.mock.calls[0]?.[0]?.modelAuthProfileId).toBe("selected-search-profile");
    expect(codingTools.mock.calls[0]?.[0]?.skillEnv).toEqual({ SKILL_FIXTURE_KEY: "own" });
  }
  expect(result.webSearchUnconfigured).toBe(scenario.expected);
  const setup = createAttemptSetupFixture({ sandboxSessionKey: attempt.sessionKey! });
  await prepareEmbeddedAttemptBundleTools({
    agentDir: state.agentDir(),
    attempt,
    setup,
    isRawModelRun: scenario.raw === true,
    preparedToolBase: result,
  });
  expect(result.inheritedToolAllowlist).toEqual(
    scenario.callable && !scenario.gatewayPolicy ? ["web_search"] : [],
  );
  const catalog = await prepareEmbeddedAttemptToolCatalog({
    attempt,
    setup,
    preparedToolBase: result,
    bundleTools: { clientTools: undefined, uncompactedEffectiveTools: result.toolsRaw },
    abortSignal: result.toolAbortSignal,
    executeCodeModeTool: async () => ({ content: [], details: {} }),
  });
  expect(catalog.toolSearch.catalogToolCount).toBe(0);
  expect(catalog.toolSearchRunPlan.hasCallableTools).toBe(scenario.callable === true);
  if (scenario.callable) {
    expect(catalog.emptyExplicitToolAllowlistError).toBeNull();
    expect(catalog.toolSearchRunPlan.liveAllowedToolNames.has("web_search")).toBe(false);
  }
  codingTools.mockImplementation(() => []);
  attempt.toolOverrides = { webSearch: false };
  await result.refreshPermissionMode(null, () => {});
  expect(result.webSearchUnconfigured).toBe(false);
  catalog.refreshTools(() => {});
  expect(catalog.toolSearchRunPlan.hasCallableTools).toBe(false);
});

it.each(["full", null] as const)(
  "retains participation through live permission refresh to %s",
  async (mode) => {
    const participationCeiling = {
      kind: "send" as const,
      profileId: "guest",
      sessionKey: dashboardSessionKey,
      tools: ["read"],
      permission: "guarded" as const,
      source: {
        agentId: "main",
        sessionId: "test",
        lifecycleRevision: null,
        creatorProfileId: "creator",
        root: "/tmp/workspace",
      },
    };
    await using fixture = await createFixture(
      {
        config: {
          tools: { exec: { mode: "deny" }, codeMode: false, toolSearch: { enabled: false } },
        },
        permissionMode: "full",
        approvalReviewerDeviceId: "guest-device",
      },
      createTestOperatorAuthority({
        canonicalIdentity: null,
        profileId: "guest",
        scopes: [],
        participationCeiling,
      }),
    );
    fixture.attempt.execOverrides = { mode: "full" };
    await fixture.result.refreshPermissionMode(mode, () => {});
    const options = codingTools.mock.calls.at(-1)?.[0];
    assert(options);
    expect(options.pluginExecutionAuthority?.participationCeiling).toEqual(participationCeiling);
    expect(prepareCoreToolPolicy(options).readOnly).toBe(mode === null);
    expect(options.sessionPermissionPolicy?.root).toBe("/tmp/workspace");
  },
);

it("keeps the scheduling owner's read-only policy when refreshing destination tools", async () => {
  const runId = "attribution";
  const admission = prepareAgentRunAdmission({
    cfg: {},
    operationalRunInstance: createOperationalRunInstanceRef(runId),
    executionGrant: { permissionMode: "read-only", scheduledOwnerReadOnly: true },
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "test", state: "present" },
    },
  });
  await using resources = new AsyncDisposableStack();
  resources.defer(() => admission.close());
  await using fixture = await createFixture({
    admittedRunContext: await admission.admit("embedded"),
    permissionMode: "read-only",
    execOverrides: { mode: "full" },
  });
  for (const mode of ["workspace", null] as const) {
    await fixture.result.refreshPermissionMode(mode, () => {});
    const options = codingTools.mock.calls.at(-1)?.[0];
    assert(options);
    expect(prepareCoreToolPolicy(options).readOnly).toBe(true);
    expect(fixture.attempt.permissionMode).toBe("read-only");
    expect(fixture.attempt.execOverrides?.mode).toBe("deny");
    expect(options.exec?.mode).toBe("deny");
  }
});

it("keeps owner default permission refresh unrestricted", async () => {
  await using fixture = await createFixture({
    permissionMode: "full",
    config: { tools: { exec: { mode: "deny" }, codeMode: false, toolSearch: { enabled: false } } },
  });
  await fixture.result.refreshPermissionMode(null, () => {});
  const options = codingTools.mock.calls.at(-1)?.[0];
  assert(options);
  expect(options.sessionPermissionPolicy).toBeUndefined();
  expect(prepareCoreToolPolicy(options).readOnly).toBe(false);
});

it("preserves one logical Knowledge call across dispatch redelivery and reused provider IDs", async () => {
  await using fixture = await createFixture();
  const binding = codingTools.mock.calls[0]?.[0]?.toolBindings?.knowledge_remember;
  const deliveries: Array<{ execution: string; key: unknown }> = [];
  const catalogRef = createToolSearchCatalogRef();
  const target = createStubTool("knowledge_remember");
  target.execute = async (execution) => {
    deliveries.push({
      execution,
      key: typeof binding === "function" ? binding(execution) : execution,
    });
    return { content: [], details: {} };
  };
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [target] });
  const dispatch = createToolSearchTools({
    catalogRef,
    config: { tools: { toolSearch: true } },
  }).find((tool) => tool.name === "dispatch_action");
  assert(dispatch);
  const call = {
    type: "toolCall" as const,
    id: "reused_0",
    name: dispatch.name,
    arguments: { id: target.name, args: {} },
  };
  const deliver = (turnId: string) =>
    runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAgentAssistantMessage({
          content: [call],
          turnId,
          stopReason: "toolUse",
        }),
        toolCall: call,
      },
      () => dispatch.execute(call.id, call.arguments),
    );
  await deliver(fixture.attempt.runId);
  await deliver(fixture.attempt.runId);
  await deliver("next");
  expect(deliveries).toHaveLength(3);
  expect(deliveries[1]!.execution).not.toBe(deliveries[0]!.execution);
  expect(deliveries[1]!.key).toBe(deliveries[0]!.key);
  expect(deliveries[2]!.key).not.toBe(deliveries[0]!.key);
});
