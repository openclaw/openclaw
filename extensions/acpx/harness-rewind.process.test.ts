import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createFileSessionStore } from "acpx/runtime";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  OpenClawPluginCommandDefinition,
  PluginCommandContext,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  OpenAsyncKeyedStoreOptions,
  PluginStateActionAuthority,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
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
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";
import { createEmptyAcpxKeyedStore } from "./src/empty-keyed-store.test-support.js";
import { ownerAgentScript } from "./src/runtime-process.test-support.js";

type OwnerAgentReply = {
  sessionId: string;
  history: string[];
  refreshLaunchId?: string | null;
};

async function withAcpxHarnessFixture(
  label: string,
  run: (ctx: {
    harness: AgentHarnessV2;
    agentId: string;
    storePath: string;
    workspaceDir: string;
    runCommand: (
      scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string },
      args: string,
    ) => Promise<string | undefined>;
    initSession: (
      sessionKey: string,
      sessionId: string,
    ) => Promise<{
      agentId: string;
      sessionKey: string;
      sessionId: string;
      storePath: string;
    }>;
    runTurn: (
      scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string },
      prompt: string,
      runId: string,
    ) => Promise<Omit<OwnerAgentReply, "sessionId"> & { entryId: string; nativeSessionId: string }>;
  }) => Promise<void>,
  passRefreshLaunchId?: boolean,
) {
  await withOpenClawTestState({ label, applyEnv: true }, async (state) => {
    const peerDir = path.join(state.root, "peer");
    await fs.mkdir(peerDir, { recursive: true });
    const pluginConfig = {
      cwd: state.workspaceDir,
      permissionMode: "deny-all" as const,
      nonInteractivePermissions: "fail" as const,
      pluginToolsMcpBridge: false,
      openClawToolsMcpBridge: false,
      timeoutSeconds: 15,
      agents: {
        pi: {
          command: process.execPath,
          args: [ownerAgentScript, peerDir, "--model-controls", "--capture-refresh-launch-id"],
          ...(passRefreshLaunchId ? { passRefreshLaunchId } : {}),
        },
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
    const commands = new Map<string, OpenClawPluginCommandDefinition>();
    const values = new Map<string, { value: unknown; revision: number }>();
    plugin.register(
      createTestPluginApi({
        config: appConfig,
        pluginConfig,
        runtime: createPluginRuntimeMock({
          config: { current: () => appConfig },
          agent: { resolveAgentWorkspaceDir: () => state.workspaceDir },
          state: {
            resolveStateDir,
            openKeyedStoreV2: <T>(
              options: OpenAsyncKeyedStoreOptions,
              authority?: PluginStateActionAuthority,
            ): PluginStateKeyedStore<T, 2> => {
              const empty = createEmptyAcpxKeyedStore<T>();
              if (options.namespace !== "native-session-bindings") {
                return empty;
              }
              return {
                ...empty,
                lookup: async (key) => values.get(key)?.value as T | undefined,
                observe: async (key) => ({
                  value: values.get(key)?.value as T | undefined,
                  comparison: String(values.get(key)?.revision ?? 0),
                }),
                compareAndApply: async (key, comparison, intent) => {
                  authority?.assertCurrent();
                  const current = values.get(key);
                  const revision = current?.revision ?? 0;
                  if (comparison !== String(revision)) {
                    return {
                      status: "conflict",
                      current: {
                        value: current?.value as T | undefined,
                        comparison: String(revision),
                      },
                    };
                  }
                  assert(intent.action === "set");
                  values.set(key, { value: intent.value, revision: revision + 1 });
                  return { status: "applied" };
                },
              };
            },
          },
        }),
        registerAgentHarness: (harness) => harnesses.push(harness),
        registerCommand: (command) => commands.set(command.name, command),
      }),
    );

    const harness = harnesses.find((entry) => entry.id === "acp-pi");
    assert(harness, "acp-pi harness must be registered");

    const agentId = "main";
    const storePath = resolveStorePath(undefined, { agentId });
    const runCommand = async (
      scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string },
      args: string,
    ) => {
      const command = commands.get("acpx");
      assert(command, "ACPX command must be registered");
      const assertCurrent = () => {};
      return (
        await command.handler({
          ...scope,
          sessionTarget: scope,
          channel: "webchat",
          config: appConfig,
          args,
          commandBody: `/acpx ${args}`,
          isAuthorizedSender: true,
          senderIsOwner: true,
          assertOwnerCurrent: assertCurrent,
          runtimeContext: { withIdleSession: async (mutate) => mutate(assertCurrent) },
          requestConversationBinding: async () => ({ status: "error", message: "Unavailable" }),
          detachConversationBinding: async () => ({ removed: false }),
          getCurrentConversationBinding: async () => null,
        } satisfies PluginCommandContext)
      ).text;
    };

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

    const runTurn = async (
      scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string },
      prompt: string,
      runId: string,
    ) => {
      let persisted = false;
      let entryId = "";
      const recorder = {
        hasPersisted: () => persisted,
        isBlocked: () => false,
        getAdmissionReceipt: () => (entryId ? { entryId } : undefined),
        resolveMessage: async () => undefined,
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
        model: { api: "acp", id: "selected", input: ["text"], contextWindow: 128_000 },
        modelId: "selected",
        prompt,
        provider: "acp-pi",
        runId,
        sessionFile: `${scope.sessionId}.jsonl`,
        sessionId: scope.sessionId,
        sessionKey: scope.sessionKey,
        timeoutMs: 15_000,
        userTurnTranscriptRecorder: recorder,
        workspaceDir: state.workspaceDir,
      } as unknown as AgentHarnessAttemptParamsV2;

      const result = await runInHarnessToolAuthorityForTest(input, "acp-pi", async (prepared) =>
        harness.runAttempt(prepared as AgentHarnessAttemptParamsV2),
      );
      assert("terminal" in result, "ACP harness attempt must return a V2 terminal result");
      expect(
        result.terminal,
        JSON.stringify(result.terminal, (_k, v) => (v instanceof Error ? v.message : v)),
      ).toEqual({ kind: "ok" });
      const parsed = JSON.parse(result.assistantTexts.join("")) as OwnerAgentReply;
      return {
        entryId,
        nativeSessionId: parsed.sessionId,
        history: parsed.history,
        refreshLaunchId: parsed.refreshLaunchId,
      };
    };

    try {
      await run({
        harness,
        agentId,
        storePath,
        workspaceDir: state.workspaceDir,
        runCommand,
        initSession,
        runTurn,
      });
    } finally {
      for (const entry of harnesses) {
        await entry.dispose?.();
      }
    }
  });
}

it.each([false, true])("switches the selected chat with launcher ID opt-in %s", async (optIn) => {
  await withAcpxHarnessFixture(
    "acpx-refresh-host",
    async (ctx) => {
      const scope = await ctx.initSession("agent:main:acp-refresh-host", "acp-refresh-1");
      const other = await ctx.initSession("agent:main:acp-refresh-sibling", "acp-sibling-1");
      const original = await ctx.runTurn(scope, "retained original context", "run-1");
      const sibling = await ctx.runTurn(other, "sibling remains active", "run-2");
      expect(original.refreshLaunchId).toBeNull();
      expect(sibling.refreshLaunchId).toBeNull();
      expect(await ctx.runCommand(scope, "binding")).toBe("Native binding initial.");
      const reservation = await ctx.runCommand(scope, "refresh initial request-1");
      expect(reservation).toContain("Refresh request-1 is queued");
      const launchId = reservation?.match(/Candidate launch ID ([a-f0-9-]{36})\./)?.[1] ?? null;
      if (optIn) {
        assert(launchId, "opted-in refresh returned a candidate launch ID");
      } else {
        expect(launchId).toBeNull();
      }
      const refreshed = await ctx.runTurn(scope, "the next message exactly once", "run-3");
      expect(refreshed.nativeSessionId).not.toBe(original.nativeSessionId);
      expect(refreshed.refreshLaunchId).toBe(launchId);
      expect(refreshed.history).toHaveLength(1);
      expect(refreshed.history[0]).toContain("retained original context");
      expect(refreshed.history[0]?.match(/the next message exactly once/g)).toHaveLength(1);
      expect(await ctx.runCommand(scope, "refresh initial request-1")).toContain(
        "Refresh request-1 committed",
      );
      const continued = await ctx.runTurn(other, "sibling continues", "run-4");
      expect(continued.nativeSessionId).toBe(sibling.nativeSessionId);
      expect(continued.refreshLaunchId).toBeNull();
      if (optIn) {
        assert(launchId);
        const siblingReservation = await ctx.runCommand(other, "refresh initial request-1");
        expect(siblingReservation).toMatch(/Candidate launch ID [a-f0-9-]{36}\./);
        expect(siblingReservation).not.toContain(launchId);
      }
    },
    optIn,
  );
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
