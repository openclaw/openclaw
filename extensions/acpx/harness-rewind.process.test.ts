import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createFileSessionStore } from "acpx/runtime";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessV2,
  EmbeddedRunAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createMockPluginRegistry,
  createPluginRuntimeMock,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentityStrict } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  appendSqliteSessionTranscriptEventForTest,
  withNativeSessionMutationForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createEmptyAcpxKeyedStore } from "./src/empty-keyed-store.test-support.js";
import { ownerAgentScript } from "./src/runtime-process.test-support.js";

type OwnerAgentReply = {
  sessionId: string;
  history: string[];
};

type FixtureScope = { agentId: string; sessionKey: string; sessionId: string; storePath: string };

type FixtureAttemptOptions = Pick<
  AgentHarnessAttemptParamsV2,
  | "onPartialReply"
  | "suppressNextUserMessagePersistence"
  | "beforeAgentFinalizeRevisionAttempts"
  | "maxBeforeAgentFinalizeRevisions"
>;

async function withAcpxHarnessFixture(
  label: string,
  run: (ctx: {
    harness: AgentHarnessV2;
    agentId: string;
    storePath: string;
    workspaceDir: string;
    initSession: (sessionKey: string, sessionId: string) => Promise<FixtureScope>;
    runAttempt: (
      scope: FixtureScope,
      prompt: string,
      runId: string,
      options?: FixtureAttemptOptions,
    ) => Promise<{ entryId: string; result: EmbeddedRunAttemptResult }>;
    runTurn: (
      scope: FixtureScope,
      prompt: string,
      runId: string,
    ) => Promise<{ entryId: string; nativeSessionId: string; history: string[] }>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label, applyEnv: true }, async (state) => {
    const peerDir = path.join(state.root, "peer");
    await fs.mkdir(peerDir, { recursive: true });
    const agentCommand = `${process.execPath} ${ownerAgentScript} ${peerDir} --model-controls`;
    const pluginConfig = {
      cwd: state.workspaceDir,
      permissionMode: "deny-all" as const,
      nonInteractivePermissions: "fail" as const,
      pluginToolsMcpBridge: false,
      openClawToolsMcpBridge: false,
      timeoutSeconds: 15,
      agents: {
        pi: { command: agentCommand },
      },
    };
    const appConfig = {
      plugins: {
        entries: {
          acpx: {
            enabled: true,
            config: pluginConfig,
          },
        },
      },
    };

    const harnesses: AgentHarnessV2[] = [];
    plugin.register(
      createTestPluginApi({
        config: appConfig,
        pluginConfig,
        runtime: createPluginRuntimeMock({
          config: { current: () => appConfig },
          state: {
            resolveStateDir,
            openKeyedStoreV2: createEmptyAcpxKeyedStore,
          },
        }),
        registerAgentHarness: (harness) => harnesses.push(harness),
      }),
    );

    const harness = harnesses.find((entry) => entry.id === "acp-pi");
    assert(harness, "acp-pi harness must be registered");

    const agentId = "main";
    const storePath = resolveStorePath(undefined, { agentId });

    const initSession = async (sessionKey: string, sessionId: string) => {
      await upsertSessionEntry({
        agentId,
        sessionKey,
        storePath,
        entry: {
          sessionId,
          updatedAt: Date.now(),
          agentHarnessId: "acp-pi",
        },
      });
      await appendSqliteSessionTranscriptEventForTest({
        agentId,
        sessionKey,
        sessionId,
        storePath,
        event: {
          type: "session",
          version: 3,
          id: sessionId,
          timestamp: new Date().toISOString(),
        },
      });
      return { agentId, sessionKey, sessionId, storePath };
    };

    const runAttempt = async (
      scope: FixtureScope,
      prompt: string,
      runId: string,
      options: FixtureAttemptOptions = {},
    ) => {
      let persisted = false;
      let entryId = "";
      const recorder = {
        hasPersisted: () => persisted,
        isBlocked: () => false,
        getAdmissionReceipt: () => (entryId ? { entryId } : undefined),
        persistApproved: async () => {
          const appended = await appendSessionTranscriptMessageByIdentityStrict({
            agentId: scope.agentId,
            sessionId: scope.sessionId,
            sessionKey: scope.sessionKey,
            storePath: scope.storePath,
            message: { role: "user", content: prompt, timestamp: Date.now() },
          });
          assert.equal(appended.kind, "result");
          assert(appended.result.anchor, "appended transcript anchor must exist");
          entryId = appended.result.anchor.entryId;
          persisted = true;
        },
        markSentToProvider: () => {},
      };

      const input = {
        agentId: scope.agentId,
        config: appConfig,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: async () => ({ decision: "deny" }),
          waitForApproval: async () => ({ decision: "deny" }),
        },
        model: { api: "acp", id: "selected", contextWindow: 128_000 },
        modelId: "selected",
        prompt,
        provider: "acp-pi",
        runId,
        sessionFile: `${scope.sessionId}.jsonl`,
        sessionId: scope.sessionId,
        sessionKey: scope.sessionKey,
        timeoutMs: 15_000,
        userTurnTranscriptRecorder: options.suppressNextUserMessagePersistence
          ? undefined
          : recorder,
        workspaceDir: state.workspaceDir,
        ...options,
      } as unknown as AgentHarnessAttemptParamsV2;

      const result = await runInHarnessToolAuthorityForTest(input, "acp-pi", async (prepared) =>
        harness.runAttempt(prepared as AgentHarnessAttemptParamsV2),
      );
      assert("terminal" in result, "ACP harness attempt must return a V2 terminal result");
      expect(
        result.terminal,
        JSON.stringify(result.terminal, (_k, v) => (v instanceof Error ? v.message : v)),
      ).toEqual({ kind: "ok" });
      return { entryId, result };
    };

    const runTurn = async (scope: FixtureScope, prompt: string, runId: string) => {
      const { entryId, result } = await runAttempt(scope, prompt, runId);
      const parsed = JSON.parse(result.assistantTexts.join("")) as OwnerAgentReply;
      return { entryId, nativeSessionId: parsed.sessionId, history: parsed.history };
    };

    try {
      await run({
        harness,
        agentId,
        storePath,
        workspaceDir: state.workspaceDir,
        initSession,
        runAttempt,
        runTurn,
      });
    } finally {
      for (const entry of harnesses) {
        await entry.dispose?.();
      }
    }
  });
}

it("continues a rejected draft on the same ACP session without persisting the retry prompt", async () => {
  await withAcpxHarnessFixture("acpx-finalize-revision", async (ctx) => {
    const scope = await ctx.initSession("agent:main:acp-finalize-revision", "acp-revision-1");
    const finalize = vi.fn((event: unknown) => {
      const lastAssistantMessage = asOptionalRecord(event)?.lastAssistantMessage;
      assert(typeof lastAssistantMessage === "string");
      const draft = JSON.parse(lastAssistantMessage) as OwnerAgentReply;
      return draft.history.length === 1 ? { action: "revise", reason: "Use SECOND" } : undefined;
    });
    const agentEnd = vi.fn();
    const onPartialReply = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_agent_finalize", handler: finalize },
        { hookName: "agent_end", handler: agentEnd },
      ]),
    );
    try {
      const { result: rejected } = await ctx.runAttempt(scope, "FIRST", "run-1", {
        maxBeforeAgentFinalizeRevisions: 1,
        onPartialReply,
      });
      expect(rejected.beforeAgentFinalizeRevisionReason).toBe("Use SECOND");
      const { result: accepted } = await ctx.runAttempt(scope, "Use SECOND", "run-1", {
        beforeAgentFinalizeRevisionAttempts: 1,
        maxBeforeAgentFinalizeRevisions: 1,
        suppressNextUserMessagePersistence: true,
        onPartialReply,
      });

      const firstDraft = asOptionalRecord(finalize.mock.calls[0]?.[0])?.lastAssistantMessage;
      const [answer] = accepted.assistantTexts;
      assert(typeof firstDraft === "string");
      assert(answer);
      const first = JSON.parse(firstDraft) as OwnerAgentReply;
      const second = JSON.parse(answer) as OwnerAgentReply;
      expect(first.history).toEqual([expect.stringContaining("FIRST")]);
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.history).toEqual([...first.history, expect.stringContaining("Use SECOND")]);
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(onPartialReply).toHaveBeenCalledExactlyOnceWith({ text: answer });
      expect(accepted.messagesSnapshot).toMatchObject([
        { role: "user", content: "FIRST" },
        { role: "assistant", content: [{ type: "text", text: answer }] },
      ]);
      expect(agentEnd).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ messages: accepted.messagesSnapshot, success: true }),
        expect.anything(),
      );
    } finally {
      resetGlobalHookRunner();
    }
  });
});

describe("ACP harness withSessionContextReset", () => {
  it("invokes ACPX context retirement when the host commits a rewind", async () => {
    await withAcpxHarnessFixture("acpx-rewind-host", async (ctx) => {
      const scope = await ctx.initSession("agent:main:acp-rewind-host", "acp-host-1");
      const turn1 = await ctx.runTurn(scope, "alpha-keep", "run-1");
      const turn2 = await ctx.runTurn(scope, "beta-discard", "run-2");
      expect(turn2.nativeSessionId).toBe(turn1.nativeSessionId);

      const storeBefore = createFileSessionStore({
        stateDir: path.join(resolveStateDir(), "acpx"),
      });
      const activeBefore = await storeBefore.load(
        `agent:${scope.agentId}:harness:acp-pi:${scope.sessionId}`,
      );
      expect(activeBefore).toBeDefined();
      expect(activeBefore?.closed).toBeFalsy();

      await withNativeSessionMutationForTest({
        pluginId: "acpx",
        harness: ctx.harness,
        hook: "withSessionContextReset",
        target: {
          ...scope,
          assertCurrent() {},
        },
        run: async (settle) => {
          await settle("commit");
        },
      });

      const store = createFileSessionStore({ stateDir: path.join(resolveStateDir(), "acpx") });
      const resourceKey = `agent:${scope.agentId}:harness:acp-pi:${scope.sessionId}`;
      const retiredRecord = await store.load(resourceKey);
      expect(retiredRecord?.closed ?? true).toBe(true);
    });
  });

  it("preserves native ACPX context when a context reset rolls back or throws before commit", async () => {
    await withAcpxHarnessFixture("acpx-rewind-rollback", async (ctx) => {
      const scope = await ctx.initSession("agent:main:acp-rewind-rollback", "acp-rollback-1");
      const turn1 = await ctx.runTurn(scope, "before-rollback", "run-1");

      const hook = ctx.harness.withSessionContextReset;
      assert(hook, "withSessionContextReset must be defined");

      await hook(
        {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          sessionId: scope.sessionId,
          assertCurrent() {},
        },
        async (mutation) => {
          mutation.rollback();
        },
      );

      await expect(
        hook(
          {
            agentId: scope.agentId,
            sessionKey: scope.sessionKey,
            sessionId: scope.sessionId,
            assertCurrent() {},
          },
          async () => {
            throw new Error("aborted rewind");
          },
        ),
      ).rejects.toThrow("aborted rewind");

      const turn2 = await ctx.runTurn(scope, "after-rollback", "run-2");
      expect(turn2.nativeSessionId).toBe(turn1.nativeSessionId);
    });
  });

  it("also retires a recorded previousSessionId when rewind commits after interrupted compaction", async () => {
    await withAcpxHarnessFixture("acpx-rewind-predecessor", async (ctx) => {
      const predecessorScope = await ctx.initSession(
        "agent:main:acp-rewind-pred",
        "acp-predecessor-1",
      );
      const turn1 = await ctx.runTurn(predecessorScope, "predecessor-turn", "run-1");

      const hook = ctx.harness.withSessionContextReset;
      assert(hook, "withSessionContextReset must be defined");
      await hook(
        {
          agentId: predecessorScope.agentId,
          sessionKey: predecessorScope.sessionKey,
          sessionId: "acp-successor-2",
          previousSessionId: predecessorScope.sessionId,
          assertCurrent() {},
        },
        async (mutation) => {
          mutation.commit();
        },
      );

      const turn2 = await ctx.runTurn(predecessorScope, "after-predecessor-retire", "run-2");
      expect(turn2.nativeSessionId).not.toBe(turn1.nativeSessionId);
      expect(turn2.history).toHaveLength(1);
      expect(turn2.history[0]).toContain("after-predecessor-retire");
    });
  });
});
