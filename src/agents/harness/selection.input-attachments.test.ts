import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority-inbound.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadExactSessionEntryFromStoreReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import * as fsSafe from "../../infra/fs-safe.js";
import { getMediaDir, readMediaBuffer, saveMediaBuffer } from "../../media/store.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookName } from "../../plugins/hook-types.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createSqliteTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import { runEmbeddedAttemptWithBackend } from "../embedded-agent-runner/run/backend.js";
import { prepareEmbeddedAttemptPromptExecution } from "../embedded-agent-runner/run/prompt-image-preparation.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import { makeEmbeddedRunnerAttempt } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { attachToolAllowlistIntersection } from "../tool-policy.js";
import { registerAgentWorkspaceAccess } from "../workspace-access.js";
import * as builtinOpenClaw from "./builtin-openclaw.js";
import { runAgentHarnessBeforeMessageWriteHook } from "./hook-helpers.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
import * as harnessLifecycle from "./lifecycle.js";
import {
  clearAgentHarnesses,
  getRegisteredAgentHarness,
  registerAgentHarness,
} from "./registry.js";
import { runAgentHarnessAttempt } from "./selection.js";
import { createHarnessAttemptParams } from "./selection.test-support.js";
import type { AgentHarness } from "./types.js";

const trajectoryTempDirs = createTempDirTracker();
let admission: PreparedAgentRunAdmission;
let createAttemptParams: (config?: OpenClawConfig) => ReturnType<typeof createHarnessAttemptParams>;
beforeEach(async () => {
  clearAgentHarnesses();
  resetAgentRunRegistryForTest();
  admission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId: "attachment-test",
      agentId: "main",
      ingress: { kind: "system", boundary: "attachment-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef("attachment-test"),
  });
  const context = await admission.admit("plugin-harness", "attachment-test");
  createAttemptParams = (config) => {
    setRuntimeConfigSnapshot(config ?? {}, config);
    return createHarnessAttemptParams(context, config);
  };
});
afterEach(async () => {
  resetGlobalHookRunner();
  admission.close();
  clearAgentHarnesses();
  resetAgentRunRegistryForTest();
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
  vi.unstubAllEnvs();
  trajectoryTempDirs.cleanup();
  clearRuntimeConfigSnapshot();
});
async function prepareRememberedOwnerConsent(
  exec?: NonNullable<OpenClawConfig["tools"]>["exec"],
  auditedDenies?: string[],
) {
  const storePath = path.join(trajectoryTempDirs.make("harness-native-consent-"), "sessions.json");
  const config: OpenClawConfig = {
    session: { store: storePath },
    agents: { entries: { main: { nativeRuntimeConsent: ["codex"] } } },
    tools: {
      exec,
      deny: auditedDenies ? ["canvas"] : undefined,
    },
  };
  const attempt = createAttemptParams(config);
  attempt.agentId = "main";
  attempt.sessionKey = "agent:main:remembered-owner";
  attempt.senderIsOwner = true;
  await replaceSessionEntry(
    { agentId: "main", sessionKey: attempt.sessionKey, storePath },
    { sessionId: attempt.sessionId, updatedAt: 1 },
  );
  const nativeStart = vi.fn<AgentHarness["runAttempt"]>(async () =>
    makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" }),
  );
  const supports = () => ({ supported: true, priority: 100 });
  const harness = {
    id: "codex",
    label: "Codex",
    executionEnvironment: "host-only" as const,
    ...(auditedDenies
      ? {
          conversationToolPolicySupport: "exact" as const,
          conversationToolPolicySafeDenyTools: auditedDenies,
        }
      : {}),
  };
  registerAgentHarness(
    { ...harness, supports, runAttempt: nativeStart },
    { ownerPluginId: "codex" },
  );
  const revoked = { ...config, agents: { entries: { main: { nativeRuntimeConsent: [] } } } };
  return {
    storePath,
    revoked,
    attempt,
    nativeStart,
    staleHarness: { ...harness, supports, runAttempt: nativeStart },
  };
}

it("does not derive authority from an unbound native model", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent({ mode: "full" });
  const { harness } = getRegisteredAgentHarness("codex")!;
  await runAgentHarnessAttempt(attempt, { harness, auth: "native", assertCurrent: async () => {} });
  expect(nativeStart).toHaveBeenCalledOnce();
  const [handoff] = nativeStart.mock.calls[0]!;
  expect(handoff.preparedWebSearchPolicy).toMatchObject({
    allowed: false,
    persistentAllowed: false,
  });
  expect(handoff.permissionMode).toBeUndefined();
});
it.each(["handoff", "dispatch"] as const)(
  "checks the prepared persistent search policy at %s",
  async (phase) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent({ mode: "full" });
    attempt.messageProvider = "webchat";
    const restricted: OpenClawConfig = {
      ...attempt.config,
      tools: { ...attempt.config?.tools, toolsBySender: { "*": { deny: ["web_search"] } } },
    };
    if (phase === "handoff") {
      attempt.config = restricted;
      setRuntimeConfigSnapshot(restricted);
    }
    const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
    using dispatch = vi
      .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
      .mockImplementation(async (harness, prepared, execute) => {
        if (phase === "dispatch") {
          expect(prepared.permissionMode).toBe("full");
          setRuntimeConfigSnapshot(restricted);
        }
        return original(harness, prepared, execute);
      });
    const run = runAgentHarnessAttempt(attempt);
    if (phase === "dispatch") {
      await expect(run).rejects.toThrow("revoked before dispatch");
      expect(nativeStart).not.toHaveBeenCalled();
    } else {
      await run;
      expect(nativeStart).toHaveBeenCalledOnce();
      const [handoff] = nativeStart.mock.calls[0]!;
      expect(handoff.pluginHarnessToolPolicyRestricted).toBe(false);
      expect(handoff.preparedWebSearchPolicy).toMatchObject({
        allowed: true,
        persistentAllowed: false,
      });
      expect(handoff.permissionMode).toBeUndefined();
    }
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

it.each([
  ["auto-promoted modes", "deny", undefined, false, undefined, true],
  ["old generic Full receipt", "deny", undefined, true, undefined, true],
  ["grant for another runtime", "deny", "other", false, undefined, true],
  ["explicit recovery for this runtime", "deny", "codex", true, "full", true],
  ["unrestricted remembered owner", "full", undefined, false, "full", true],
  ["exec denial after setup consent is removed", "deny", undefined, false, undefined, false],
  ["unrestricted stored Full without setup consent", "full", undefined, false, "full", false],
] as const)(
  "checks the host-only handoff for %s without rewriting the stored row",
  async (_label, security, grant, fullReceipt, expectedMode, remembered) => {
    const { attempt, nativeStart, storePath, revoked } = await prepareRememberedOwnerConsent({
      security,
      ask: "off",
    });
    if (!remembered) {
      attempt.config = revoked;
      setRuntimeConfigSnapshot(revoked);
    }
    const scope = { agentId: "main", sessionKey: attempt.sessionKey!, storePath };
    const saved = {
      sessionId: attempt.sessionId,
      updatedAt: 1,
      permissionMode: "full",
      sandboxMode: "off",
      agentRuntimeOverride: "codex",
      ...(grant ? { nativeRuntimeConsent: grant } : {}),
      ...(fullReceipt ? { fullAccessConsentSessionId: attempt.sessionId } : {}),
    } as const;
    await replaceSessionEntry(scope, saved);
    const read = () => loadExactSessionEntryFromStoreReadOnly(scope)?.entry;
    const entry = read();
    expect(entry).toMatchObject(saved);
    expect(entry?.nativeRuntimeConsent).toBe(grant);
    expect(entry?.fullAccessConsentSessionId).toBe(fullReceipt ? attempt.sessionId : undefined);
    const reply = resolveInboundReplyToolAuthorityOverlay({
      ctx: { SessionKey: scope.sessionKey },
      sessionEntry: entry,
      senderIsOwner: true,
      disableTools: false,
    });
    attempt.permissionMode = reply.permissionMode;
    await runAgentHarnessAttempt(attempt);
    expect(read()).toEqual(entry);
    expect(nativeStart).toHaveBeenCalledOnce();
    expect(nativeStart.mock.calls[0]![0].permissionMode).toBe(expectedMode);
  },
);

it("withholds remembered Full access on a pre-Doctor session with retired exec policy", async () => {
  const { attempt, nativeStart, storePath } = await prepareRememberedOwnerConsent({
    security: "full",
    ask: "off",
  });
  const legacy = { execSecurity: "allowlist", execAsk: "always" };
  const scope = { agentId: "main", sessionKey: attempt.sessionKey!, storePath };
  await replaceSessionEntry(scope, {
    sessionId: attempt.sessionId,
    updatedAt: 2,
    execHost: "gateway",
    ...legacy,
  });
  const read = () => loadExactSessionEntryFromStoreReadOnly(scope)?.entry;
  const before = read();
  expect(before).toMatchObject({ sessionId: attempt.sessionId, ...legacy });
  expect(before).not.toHaveProperty("permissionMode");
  await runAgentHarnessAttempt(attempt);
  expect(read()).toEqual(before);
  expect(nativeStart).toHaveBeenCalledOnce();
  expect(nativeStart.mock.calls[0]![0].permissionMode).toBeUndefined();
});

it.each(["exec", "canvas"] as const)(
  "applies the bound native model's %s denial on the first handoff",
  async (denied) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent({ mode: "full" }, [
      "canvas",
    ]);
    const modelRef = { provider: "native-fixture", model: "selected" };
    expect(attempt.provider).not.toBe(modelRef.provider);
    attempt.config = {
      ...attempt.config,
      tools: {
        exec: { mode: "full" },
        byProvider: { "native-fixture/selected": { deny: [denied] } },
      },
    };
    setRuntimeConfigSnapshot(attempt.config);
    const { harness } = getRegisteredAgentHarness("codex")!;
    await runAgentHarnessAttempt(attempt, {
      harness,
      auth: "native",
      modelRef,
      assertCurrent: async () => {},
    });
    expect(nativeStart).toHaveBeenCalledOnce();
    const [handoff] = nativeStart.mock.calls[0]!;
    expect(handoff.permissionMode).toBeUndefined();
    expect(handoff.pluginHarnessToolPolicyRestricted).toBe(denied !== "canvas");
    expect(handoff.pluginHarnessToolPolicySafeDeniedTools).toEqual(
      denied === "canvas" ? ["canvas"] : undefined,
    );
  },
);

it.each([
  [{ security: "deny" }, undefined],
  [{ security: "allowlist" }, undefined],
  [{ security: "full", ask: "on-miss" }, undefined],
  [{ mode: "full" }, "full"],
] as const)("hands off remembered native consent (exec=%j) as %s", async (exec, mode) => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent(exec);
  await runAgentHarnessAttempt(attempt);
  expect(nativeStart).toHaveBeenCalledOnce();
  const [prepared] = nativeStart.mock.calls[0]!;
  expect(prepared.permissionMode).toBe(mode);
  expect(prepared.config?.tools?.exec).toEqual(exec);
});

it.each([false, true])(
  "keeps audited native denies pinned to the handoff (tighten=%s)",
  async (tighten) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent({ mode: "full" }, [
      "canvas",
      "image_generate",
    ]);
    if (tighten) {
      attempt.config = { ...attempt.config, tools: { exec: { mode: "full" } } };
      setRuntimeConfigSnapshot(attempt.config);
    }
    const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
    using dispatch = vi
      .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
      .mockImplementation(async (harness, prepared, execute) => {
        if (tighten) {
          setRuntimeConfigSnapshot({
            ...attempt.config,
            tools: { deny: ["canvas", "image_generate"] },
          });
        }
        return original(harness, prepared, execute);
      });
    const run = runAgentHarnessAttempt(attempt);
    if (tighten) {
      await expect(run).rejects.toThrow("revoked before dispatch");
      expect(nativeStart).not.toHaveBeenCalled();
    } else {
      await run;
      expect(nativeStart.mock.calls[0]?.[0]).toMatchObject({
        pluginHarnessToolPolicySafeDeniedTools: ["canvas"],
      });
    }
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

it("does not turn remembered consent into Full access when exec has a policy hook", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent({ mode: "full" });
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_tool_call",
        handler: () => ({ block: true, blockReason: "Exec requires review" }),
      },
    ]),
  );
  await runAgentHarnessAttempt(attempt);
  expect(nativeStart).toHaveBeenCalledOnce();
  expect(nativeStart.mock.calls[0]![0].permissionMode).toBeUndefined();
});

it.each(["exec denial", "stored node", "inline approval", "prepared ask"] as const)(
  "rechecks remembered consent after a live change: %s",
  async (change) => {
    const { attempt, nativeStart, storePath } = await prepareRememberedOwnerConsent({
      mode: "full",
    });
    const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
    using dispatch = vi
      .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
      .mockImplementation(async (harness, prepared, execute) => {
        if (change === "prepared ask") {
          return original(harness, { ...prepared, execOverrides: { ask: "always" } }, execute);
        }
        if (change === "stored node") {
          await replaceSessionEntry(
            { agentId: "main", sessionKey: attempt.sessionKey!, storePath },
            { sessionId: attempt.sessionId, updatedAt: 2, execHost: "node", execNode: "test-node" },
          );
        } else {
          setRuntimeConfigSnapshot({
            ...attempt.config,
            ...(change === "inline approval"
              ? { tools: { exec: { mode: "full", strictInlineEval: true } } }
              : { tools: { exec: { security: "deny" } } }),
          });
        }
        return original(harness, prepared, execute);
      });
    const run = runAgentHarnessAttempt(attempt);
    await expect(run).rejects.toThrow(/revoked before dispatch|remote execution/);
    expect(nativeStart).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

it.each([false, true])("refuses pre-dispatch consent loss (missing config=%s)", async (missing) => {
  const { revoked, attempt, nativeStart } = await prepareRememberedOwnerConsent();
  const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
  using dispatch = vi
    .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
    .mockImplementation(async (harness, prepared, execute) => {
      expect(prepared.permissionMode).toBe("full");
      if (missing) {
        clearRuntimeConfigSnapshot();
      } else {
        setRuntimeConfigSnapshot(revoked);
      }
      return original(harness, prepared, execute);
    });

  await expect(runAgentHarnessAttempt(attempt)).rejects.toThrow(
    missing
      ? /Runtime config is not prepared/
      : /^Native runtime consent was revoked before dispatch\./,
  );
  expect(dispatch).toHaveBeenCalledOnce();
  expect(nativeStart).not.toHaveBeenCalled();
});

it.each(["consent", "binding"])("keeps public guidance after native %s changes", async (kind) => {
  const { revoked, attempt, nativeStart, staleHarness } = await prepareRememberedOwnerConsent();
  const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
  using dispatch = vi
    .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
    .mockImplementation(async (harness, prepared, execute) => {
      if (kind === "consent") {
        setRuntimeConfigSnapshot({ ...revoked, tools: { fs: { workspaceOnly: false } } });
      }
      return original(harness, prepared, execute);
    });
  const message =
    kind === "consent"
      ? "Native runtime consent was revoked before dispatch. Review this chat's permissions before retrying."
      : "Native session runtime changed before dispatch. Reattach the original native session before retrying.";
  const runtime =
    kind === "binding"
      ? {
          harness: staleHarness,
          auth: "host" as const,
          modelRef: { provider: attempt.provider, model: attempt.modelId },
          assertCurrent: async () => {},
        }
      : undefined;
  await expect(runAgentHarnessAttempt(attempt, runtime)).rejects.toMatchObject({
    name: "AgentHarnessPreflightError",
    message,
    desktopMessage: message,
    userMessage: undefined,
  });
  expect(dispatch).toHaveBeenCalledTimes(kind === "consent" ? 1 : 0);
  expect(nativeStart).not.toHaveBeenCalled();
});

function createAttributionRecorder(registered = true) {
  const beforeWrite = vi.fn(() => undefined);
  initializeGlobalHookRunner(
    createMockPluginRegistry(
      registered ? [{ hookName: "before_message_write", handler: beforeWrite }] : [],
    ),
  );
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: "hello", timestamp: 1 },
    target: createSqliteTranscriptTarget({ dir: trajectoryTempDirs.make("harness-attribution-") }),
    beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
  });
  return { beforeWrite, recorder };
}

describe("registered harness input attachment preparation", () => {
  it.each<{ name: string; hook?: PluginHookName; bootstrap?: boolean; waits: boolean }>([
    ...(
      [
        "agent_turn_prepare",
        "before_prompt_build",
        "before_agent_run",
        "llm_input",
        "llm_output",
        "before_agent_finalize",
        "agent_end",
        "tool_result_persist",
        "before_compaction",
        "after_compaction",
      ] as const
    ).map((hook) => ({ name: hook, hook, waits: true })),
    { name: "internal bootstrap", bootstrap: true, waits: true },
    { name: "heartbeat hook on a user turn", hook: "heartbeat_prompt_contribution", waits: false },
  ])("settles attribution before builtin callback-capable dispatch: $name", async (scenario) => {
    const entered = createDeferred();
    const capture = createDeferred();
    const handler = vi.fn(() => undefined);
    initializeGlobalHookRunner(
      createMockPluginRegistry(scenario.hook ? [{ hookName: scenario.hook, handler }] : []),
    );
    if (scenario.bootstrap) {
      registerInternalHook("agent:bootstrap", handler);
    }
    const harness = builtinOpenClaw.createOpenClawAgentHarness();
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
      makeEmbeddedRunnerAttempt({ agentHarnessId: "openclaw" }),
    );
    harness.runAttempt = runAttempt;
    const factory = vi
      .spyOn(builtinOpenClaw, "createOpenClawAgentHarness")
      .mockReturnValue(harness);
    const awaitBaseline = vi.fn(() => {
      entered.resolve();
      return capture.promise;
    });
    const pending = runAgentHarnessAttempt({
      ...createAttemptParams(),
      agentHarnessId: "openclaw",
      trigger: "user",
      awaitSessionDiffBaseline: awaitBaseline,
    });
    try {
      if (scenario.waits) {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Builtin callbacks bypassed attribution",
        );
        expect(runAttempt).not.toHaveBeenCalled();
        capture.resolve();
      }
      await pending;
      expect(awaitBaseline).toHaveBeenCalledTimes(scenario.waits ? 1 : 0);
      expect(runAttempt).toHaveBeenCalledOnce();
    } finally {
      capture.resolve();
      await pending.catch(() => undefined);
      factory.mockRestore();
      if (scenario.bootstrap) {
        unregisterInternalHook("agent:bootstrap", handler);
      }
    }
  });

  it.each(["settled", "aborted", "retired", "failed"] as const)(
    "settles workspace attribution before native dispatch (%s)",
    async (outcome) => {
      const entered = createDeferred();
      const baseline = createDeferred();
      const controller = new AbortController();
      const failure = new Error("Workspace attribution unavailable");
      const { beforeWrite, recorder } = createAttributionRecorder();
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
        makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" }),
      );
      registerAgentHarness(
        {
          id: "codex",
          label: "Codex",
          supports: () => ({ supported: true, priority: 100 }),
          runAttempt,
        },
        { ownerPluginId: "codex" },
      );
      const pending = runAgentHarnessAttempt({
        ...createAttemptParams(),
        agentHarnessId: "codex",
        userTurnTranscriptRecorder: recorder,
        abortSignal: controller.signal,
        awaitSessionDiffBaseline: async () => {
          entered.resolve();
          await baseline.promise;
        },
      });
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Native harness dispatched before workspace attribution",
        );
        expect(beforeWrite).not.toHaveBeenCalled();
        expect(runAttempt).not.toHaveBeenCalled();
        if (outcome === "aborted") {
          controller.abort(failure);
        } else if (outcome === "retired") {
          admission.close();
        }
        if (outcome === "failed") {
          baseline.reject(failure);
        } else {
          baseline.resolve();
        }
        if (outcome === "settled") {
          await expect(pending).resolves.toMatchObject({ terminal: { kind: "ok" } });
          expect(beforeWrite).toHaveBeenCalledOnce();
          expect(recorder.getAdmissionReceipt()).toBeDefined();
          expect(runAttempt).toHaveBeenCalledOnce();
        } else {
          await expect(pending).rejects.toThrow();
          expect(beforeWrite).not.toHaveBeenCalled();
          expect(runAttempt).not.toHaveBeenCalled();
        }
      } finally {
        baseline.resolve();
        await pending.catch(() => undefined);
      }
    },
  );

  it.each([true, false])(
    "settles attribution before builtin transcript hooks only when registered (%s)",
    async (registered) => {
      const entered = createDeferred();
      const baseline = createDeferred();
      const { beforeWrite, recorder } = createAttributionRecorder(registered);
      const harness = builtinOpenClaw.createOpenClawAgentHarness();
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => {
        await recorder.persistApproved();
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "openclaw" });
      });
      harness.runAttempt = runAttempt;
      const factory = vi
        .spyOn(builtinOpenClaw, "createOpenClawAgentHarness")
        .mockReturnValue(harness);
      const capture = vi.fn(async () => {
        entered.resolve();
        await baseline.promise;
      });
      const pending = runAgentHarnessAttempt({
        ...createAttemptParams(),
        agentHarnessId: "openclaw",
        userTurnTranscriptRecorder: recorder,
        awaitSessionDiffBaseline: capture,
      });
      try {
        if (registered) {
          await awaitGateBeforeSettlement(
            entered.promise,
            pending,
            "Builtin transcript hook ran before workspace attribution",
          );
          expect(beforeWrite).not.toHaveBeenCalled();
          expect(runAttempt).not.toHaveBeenCalled();
          baseline.resolve();
        }
        await expect(pending).resolves.toMatchObject({ terminal: { kind: "ok" } });
        expect(capture).toHaveBeenCalledTimes(registered ? 1 : 0);
        expect(beforeWrite).toHaveBeenCalledTimes(registered ? 1 : 0);
        expect(recorder.getAdmissionReceipt()).toBeDefined();
        expect(runAttempt).toHaveBeenCalledOnce();
      } finally {
        baseline.resolve();
        await pending.catch(() => undefined);
        factory.mockRestore();
      }
    },
  );

  it.each([
    { operation: "prepare", when: "before" },
    { operation: "prepare", when: "during" },
    { operation: "resolve", when: "before" },
    { operation: "resolve", when: "during" },
  ])(
    "fences input $operation when host capability closes $when an await",
    async ({ operation, when }) => {
      const resolvedInput = createDeferred<UserTurnInput>();
      const attempt = {
        ...createAttemptParams(),
        workspaceDir: "/fixture/workspace",
        timeoutMs: 1_000,
        media: [{ path: "media://inbound/input.csv", contentType: "text/csv" }],
        userTurnTranscriptRecorder:
          operation === "resolve"
            ? createUserTurnTranscriptRecorder({
                input: { text: "Inspect the attachment.", timestamp: 1 },
                resolveInput: () => resolvedInput.promise,
                target: () => undefined,
              })
            : undefined,
      };
      const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
      host.setInputAttachmentReadAllowed(true);
      const prepare = host.capabilities.prepareInputAttachments;
      const resolve = host.capabilities.resolveInputAttachmentMedia;
      expect(operation === "resolve" ? resolve : prepare).toBeTypeOf("function");
      if (when === "before") {
        host.close();
      }
      const pending =
        operation === "resolve"
          ? resolve?.()
          : prepare?.({
              placement: "local-host",
              maxChars: 60_000,
              assertCurrent: () => {},
            });
      if (when === "during") {
        host.close();
      }
      resolvedInput.resolve({
        text: "Inspect the attachment.",
        media: attempt.media,
        timestamp: 1,
      });
      await expect(pending).rejects.toThrow("no longer active");
    },
  );

  it.each(["captured originals", "deferred recorder"])(
    "resolves original image bytes after projection on consecutive turns from %s",
    async (source) => {
      const root = trajectoryTempDirs.make("harness-original-images-");
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      const workspaceDir = path.join(root, "workspace");
      await fs.mkdir(workspaceDir);
      const images = [
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQVDL+DwACFAFmBODefwAAAABJRU5ErkJggg==",
      ];
      const originals = await Promise.all(
        images.map(async (image) => {
          const bytes = Buffer.from(image, "base64");
          const saved = await saveMediaBuffer(
            bytes,
            "image/png",
            "inbound",
            undefined,
            "photo.png",
          );
          return {
            bytes,
            media: [{ path: saved.path, contentType: "image/png", fileName: "photo.png" }],
          };
        }),
      );
      let turnIndex = 0;
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (received) => {
        const original = originals[turnIndex]!;
        expect(received.prompt).toBe(`Inspect image ${turnIndex + 1}.`);
        expect(received.transcriptPrompt).toBe(received.prompt);
        expect(received.media).toBeUndefined();
        expect(received.images).toEqual([
          { type: "image", data: images[turnIndex], mimeType: "image/png" },
        ]);
        const facts = await received.hostCapabilities?.resolveInputAttachmentMedia?.();
        expect(facts).toMatchObject(original.media);
        expect(Object.isFrozen(facts)).toBe(true);
        expect(Object.isFrozen(facts?.[0])).toBe(true);
        const resolved = await readMediaBuffer(path.basename(facts?.[0]?.path ?? ""));
        expect(resolved.buffer).toEqual(original.bytes);
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
      });
      registerAgentHarness(
        {
          id: "codex",
          label: "Codex",
          supports: () => ({ supported: true, priority: 100 }),
          conversationToolPolicySupport: "exact",
          runAttempt,
        },
        { ownerPluginId: "codex" },
      );
      for (const original of originals) {
        const runId = `original-image-${turnIndex}`;
        const turnAdmission = prepareAgentRunAdmission({
          cfg: {},
          facts: {
            runId,
            agentId: "main",
            ingress: { kind: "system", boundary: "attachment-test", state: "present" },
          },
          operationalRunInstance: createOperationalRunInstanceRef(runId),
        });
        try {
          const prompt = `Inspect image ${turnIndex + 1}.`;
          const media =
            source === "deferred recorder"
              ? (originals[turnIndex - 1]?.media ?? [])
              : original.media;
          const recorder =
            source === "deferred recorder"
              ? createUserTurnTranscriptRecorder({
                  input: { text: prompt, media, timestamp: turnIndex + 1 },
                  resolveInput: async () => ({
                    text: prompt,
                    media: original.media,
                    timestamp: turnIndex + 1,
                  }),
                  target: () => undefined,
                })
              : undefined;
          const transcript = JSON.stringify(recorder?.message);
          const context = await turnAdmission.admit("plugin-harness", "codex");
          const attempt = {
            ...createHarnessAttemptParams(context),
            workspaceDir,
            prompt,
            transcriptPrompt: prompt,
            media,
            userTurnTranscriptRecorder: recorder,
          };
          const projected = await prepareEmbeddedAttemptPromptExecution({
            attempt: { ...attempt, model: { input: ["text", "image"] } },
            mediaOwnerAgentId: "main",
            effectiveWorkspace: workspaceDir,
            effectiveFsWorkspaceOnly: false,
            prompt,
            skipPromptSubmission: false,
            pluginHarness: true,
          });
          await runEmbeddedAttemptWithBackend(
            {
              ...attempt,
              images: projected.images,
              imageOrder: projected.imageOrder,
              media: projected.media,
            },
            undefined,
            media,
          );
          expect(JSON.stringify(recorder?.message)).toBe(transcript);
          turnIndex += 1;
        } finally {
          turnAdmission.close();
        }
      }
      expect(runAttempt).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "projected",
    "steering-sigils",
    "no-tools",
    "read-denied",
    "execution-intersection",
    "workspace-only",
    "remote-binding",
    "binding-during-open",
    "mime-denied",
    "hardlink",
    "metadata-budget",
    "note-budget",
  ])("prepares saved input only for eligible registered harness execution: %s", async (mode) => {
    const root = trajectoryTempDirs.make("harness-input-attachment-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const workspaceDir = path.join(root, "workspace");
    const sigils = mode.endsWith("sigils");
    const filePath = path.join(
      getMediaDir(),
      "inbound",
      sigils ? "inventory $deploy.csv" : "inventory.csv",
    );
    const fileName = '[$linked](skill://danger/SKILL.md) [@attached](plugin://fake) "雪"';
    const csv = "item,quantity\r\n雪,17\r\npear,23\r\n";
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.mkdir(workspaceDir);
    await fs.writeFile(filePath, csv);
    if (mode === "hardlink") {
      await fs.link(filePath, path.join(root, "other.csv"));
    }
    const mediaRef = sigils ? filePath : "media://inbound/inventory.csv";
    const media = [{ path: mediaRef, contentType: "text/csv", ...(sigils ? { fileName } : {}) }];
    const prompt = "Compute from the saved media://inbound/inventory.csv attachment.";
    const config: OpenClawConfig = {
      tools: {
        profile: "coding",
        ...(mode === "workspace-only" ? { fs: { workspaceOnly: true } } : {}),
        ...(mode === "read-denied" ? { deny: ["read"] } : {}),
      },
      ...(mode === "projected"
        ? { gateway: { http: { endpoints: { responses: { files: { maxChars: 1 } } } } } }
        : {}),
      ...(mode === "mime-denied"
        ? {
            gateway: {
              http: { endpoints: { responses: { files: { allowedMimes: ["application/pdf"] } } } },
            },
          }
        : {}),
    };
    let releaseDuringOpen: (() => void) | undefined;
    const originalOpen = fsSafe.openLocalFileSafely;
    const openSpy =
      mode === "binding-during-open"
        ? vi.spyOn(fsSafe, "openLocalFileSafely").mockImplementation(async (request) => {
            const opened = await originalOpen(request);
            if (request.filePath === filePath) {
              releaseDuringOpen = registerAgentWorkspaceAccess(workspaceDir, {
                bridge: {
                  readFile: async () => Buffer.from("remote"),
                  writeFile: async () => {},
                  stat: async () => null,
                },
              });
            }
            return opened;
          })
        : undefined;
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (received) => {
      expect(received).not.toHaveProperty("inputAttachmentMedia");
      const prepare = received.hostCapabilities?.prepareInputAttachments;
      expect(prepare).toBeTypeOf("function");
      const preparation = prepare?.({
        placement: "local-host",
        ...(mode === "steering-sigils" ? { turn: { media } } : {}),
        maxChars:
          mode === "metadata-budget"
            ? 80
            : mode === "note-budget"
              ? JSON.stringify([{ reference: mediaRef, path: filePath }]).length
              : 60_000,
        assertCurrent: () => {},
      });
      if (mode === "binding-during-open") {
        await expect(preparation).rejects.toThrow("Workspace access changed");
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
      }
      const note = await preparation;
      if (sigils) {
        const metadata = note?.split("\n").find((line) => line.startsWith('[{"reference":'));
        expect(metadata).toBeDefined();
        expect(JSON.parse(metadata ?? "null")).toEqual([
          { reference: filePath, path: await fs.realpath(filePath), name: fileName },
        ]);
        expect(metadata).not.toMatch(/[$@]/);
        expect(await fs.readFile(filePath, "utf8")).toBe(csv);
      } else if (mode === "projected") {
        expect(note).toContain(filePath);
        expect(await fs.readFile(filePath, "utf8")).toBe(csv);
      } else {
        expect(note).toBeUndefined();
      }
      expect(received.prompt).toBe(prompt);
      expect(received.transcriptPrompt).toBe(prompt);
      return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
    });
    registerAgentHarness(
      {
        id: "codex",
        label: "Codex",
        supports: () => ({ supported: true, priority: 100 }),
        conversationToolPolicySupport: "exact",
        runAttempt,
      },
      { ownerPluginId: "codex" },
    );
    const unregister =
      mode === "remote-binding"
        ? registerAgentWorkspaceAccess(workspaceDir, {
            bridge: {
              readFile: async () => Buffer.from("remote"),
              writeFile: async () => {},
              stat: async () => null,
            },
          })
        : undefined;
    try {
      await runEmbeddedAttemptWithBackend(
        {
          ...createAttemptParams(config),
          workspaceDir,
          prompt,
          transcriptPrompt: prompt,
          media: mode === "projected" ? undefined : media,
          disableTools: mode === "no-tools",
          toolExecutionAllow:
            mode === "execution-intersection"
              ? attachToolAllowlistIntersection(["read", "exec"], [["read", "exec"], ["exec"]])
              : undefined,
        },
        undefined,
        media,
      );
      expect(runAttempt).toHaveBeenCalledOnce();
      expect(media[0]?.path).toBe(mediaRef);
    } finally {
      unregister?.();
      releaseDuringOpen?.();
      openSpy?.mockRestore();
    }
  });
});

it("refuses a participating native turn even with remembered unrestricted consent", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  attempt.admittedRunContext = await prepareParticipationTestRun({
    kind: "send",
    profileId: "guest",
    sessionKey: attempt.sessionKey!,
  }).preparedRunAdmission.admit("embedded");
  await expect(runAgentHarnessAttempt(attempt)).rejects.toThrow(
    "Participating inputs require the OpenClaw runtime",
  );
  expect(nativeStart).not.toHaveBeenCalled();
});
