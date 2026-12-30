import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import {
  agentCommand,
  agentCommandFromGatewayIngress,
  compactionTestRuntime,
  compactionTestState as state,
  findCompactionSessionEntry as findStoredSessionEntry,
  makeCompactionResult as makeResult,
  readCompactionLifecyclePhases as readLifecyclePhases,
  registerAgentCommandCompactionTestHooks,
  requireCompactionStorePath as requireStorePath,
  COMPACTION_ERROR,
  GATEWAY_INGRESS_ARGS,
  type ProviderModelNormalizationParams,
} from "./agent-command.compaction.test-support.js";
import type { CompactionAccountingFact } from "./embedded-agent-runner/run/internal-params.js";
import { waitForSessionMaintenance } from "./session-maintenance/coordinator.js";

const {
  acceptCompactionSuccessor,
  appendTranscriptMessage,
  loadSessionEntry,
  patchSessionEntryCore,
  createSessionDiffBaselineCaptureClaim,
  formatSqliteSessionFileMarker,
  listSessionEntriesCore,
  loadTranscriptEvents,
  replaceSessionEntry,
  createAgentRunRestartAbortError,
  SessionWorkStartInvalidatedError,
} = compactionTestRuntime;

registerAgentCommandCompactionTestHooks();

const actorDirs = useAutoCleanupTempDirTracker(afterAll);
const actorAuthority = { assertCurrent() {}, authorize() {} };
let commandActor: ReturnType<typeof memorySessionActorOwners.get>;
beforeAll(async () => {
  const env = { OPENCLAW_STATE_DIR: actorDirs.make("agent-command-actor-") };
  commandActor = memorySessionActorOwners.get({
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
  });
});
afterAll(async () => {
  memorySessionActorOwners.closeDatabase(commandActor);
});

function discordTurn(sessionId: string, sessionKey: string) {
  return {
    message: "room message",
    sessionId,
    sessionKey,
    cwd: state.workspaceDir,
    channel: "discord",
    to: "discord:dm:123",
    accountId: "main",
    deliver: true,
  };
}

function expectDiscordTransportCustody(entry: SessionEntry | undefined) {
  const marker = expectDefined(entry?.pendingFinalDelivery, "pending transport custody");
  expect(marker).toEqual({
    kind: "transport-only",
    sourceRunId: expect.any(String),
    intentId: expect.any(String),
    deliveries: [{ id: expect.any(String), state: "prepared" }],
    createdAt: expect.any(Number),
    context: { channel: "discord", to: "discord:dm:123", accountId: "main" },
  });
  expect(marker.intentId).not.toBe("");
  expect(marker.deliveries?.[0]?.id).not.toBe("");
  return marker;
}

type CliCompactionArgs = Parameters<typeof state.runCliTurnCompactionLifecycleMock>;
type CommandDeliveryParams = Parameters<
  typeof import("./command/delivery.js").deliverAgentCommandResult
>[0];
async function commitCliCompaction([params, host]: CliCompactionArgs, sessionId: string) {
  const currentTarget = {
    agentId: params.sessionAgentId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    storePath: expectDefined(params.storePath, "command session store path"),
  };
  const predecessor = expectDefined(loadSessionEntry(currentTarget), "command predecessor");
  const accepted = await acceptCompactionSuccessor({
    currentTarget,
    currentSessionFile: params.sessionKey,
    expectedEntry: {
      sessionId: params.sessionId,
      lifecycleRevision: predecessor.lifecycleRevision,
      activeWriterRunId: predecessor.activeWriterRunId,
    },
    assertActive: expectDefined(host?.assertActive, "command compaction fence"),
    onCommitted: host?.onCommitted,
    result: {
      ok: true,
      compacted: true,
      result: { sessionId, tokensBefore: 120, tokensAfter: 42 },
    },
  });
  expectDefined(params.sessionStore, "command session store")[params.sessionKey] = accepted.entry;
  return accepted.entry;
}

function prepareReply(sessionId: string, text: string) {
  state.runAgentAttemptMock.mockResolvedValueOnce(makeResult({ sessionId, text }));
  return { sessionId, sessionKey: `agent:main:explicit:${sessionId}`, text };
}

async function commitAttemptCompaction(
  params: Parameters<typeof state.runAgentAttemptMock>[0],
  accounting: Pick<CompactionAccountingFact, "count" | "currentContextSnapshot"> = {
    count: 1,
    currentContextSnapshot: { tokens: 42 },
  },
) {
  const target = params.sessionTarget;
  if (!target) {
    throw new Error("expected command transcript target");
  }
  const entry = loadSessionEntry(target);
  if (!entry) {
    throw new Error("expected command predecessor");
  }
  const accepted = await acceptCompactionSuccessor({
    currentTarget: target,
    currentSessionFile: params.sessionFile,
    expectedEntry: {
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      activeWriterRunId: entry.activeWriterRunId,
    },
    assertActive: () => params.opts.abortSignal?.throwIfAborted(),
    result: {
      ok: true,
      compacted: true,
      result: { sessionId: "rotated-session", tokensBefore: 120, tokensAfter: 42 },
    },
  });
  params.onCompactionAccounting?.({
    kind: "durable",
    previousSessionId: accepted.previousSessionId,
    ...accounting,
    target: {
      ...accepted.sessionTarget,
      lifecycleRevision: accepted.entry.lifecycleRevision,
      activeWriterRunId: accepted.entry.activeWriterRunId,
    },
  });
  return accepted;
}

describe("agentCommand compaction transcript rotation", () => {
  it("admits an actor-bound command and persists its transcript through final delivery", async () => {
    const cfg = expectDefined(state.cfg, "command fixture config");
    const sessionId = "actor-command";
    const sessionKey = `agent:main:dashboard:incognito-${sessionId}`;
    const target = { agentId: "main", sessionId, sessionKey, storePath: commandActor.path };
    const actor = await commandActor.acquire(
      { database: commandActor.identity, sessionKey },
      { assertCurrent() {}, assertReadable() {} },
    );
    await actor.storage!.mutate(
      {
        type: "session.entry.create",
        input: {
          entry: {
            sessionId,
            incognito: true,
            lifecycleRevision: "initial",
            updatedAt: Date.now(),
            sessionStartedAt: Date.now(),
          },
        },
      },
      actorAuthority,
    );
    state.cfg = { ...cfg, session: { ...cfg.session, store: commandActor.path } };
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      const recorder = expectDefined(params.userTurnTranscriptRecorder, "command user recorder");
      expect(await recorder.persistApproved()).toBeDefined();
      return makeResult({ sessionId, text: "actor command answer", runner: "cli" });
    });
    try {
      await runWithSessionActorStorage(
        {
          actor,
          authority: actorAuthority,
          agentId: commandActor.agentId,
          path: commandActor.path,
        },
        async () => {
          const result = await agentCommand(discordTurn(sessionId, sessionKey));
          expect(result).toMatchObject({ deliverySucceeded: true });
          const events = await loadTranscriptEvents(target);
          expect(events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "message",
                message: expect.objectContaining({ role: "user" }),
              }),
              expect.objectContaining({
                type: "message",
                message: expect.objectContaining({ role: "assistant" }),
              }),
            ]),
          );
          expect(JSON.stringify(events)).toContain("room message");
          expect(JSON.stringify(events)).toContain("actor command answer");
          expect(state.deliveryFreshEntries.at(-1)).toMatchObject({ sessionId, incognito: true });
          const stored = commandActor.readSession(sessionKey, actorAuthority)?.entry;
          expect(stored?.sessionId).toBe(sessionId);
          expect(stored?.pendingFinalDelivery).toBeUndefined();
        },
      );
    } finally {
      state.cfg = cfg;
      await actor.release();
    }
  });

  it.each([
    ["settles a precreated baseline claim before embedded execution", false],
    ["does not execute after baseline work-start invalidation", true],
  ] as const)("%s", async (_name, invalidated) => {
    const sessionId = invalidated ? "invalidated-agent-command" : "precreated-agent-command",
      sessionKey = `agent:main:explicit:${sessionId}`;
    await replaceSessionEntry({ sessionKey, storePath: requireStorePath() }, {
      sessionId,
      sessionDiffBaselineCapture: createSessionDiffBaselineCaptureClaim(),
      updatedAt: Date.now(),
    } as InternalSessionEntry);
    if (invalidated) {
      const error = new SessionWorkStartInvalidatedError(
        "session changed during baseline settlement",
      );
      state.captureSessionDiffBaselineMock.mockRejectedValueOnce(error);
      await expect(
        agentCommand({ message: "must not execute", sessionId, sessionKey }),
      ).rejects.toBe(error);
      expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
      return;
    }
    state.captureSessionDiffBaselineMock.mockResolvedValueOnce({
      version: 1,
      sessionId,
      root: "/workspace",
      files: [],
    });
    state.runAgentAttemptMock.mockImplementationOnce(async () => {
      expect(findStoredSessionEntry(sessionKey)?.sessionDiffBaseline).toMatchObject({
        version: 1,
        sessionId,
      });
      return makeResult({ sessionId, text: "captured before execution" });
    });

    await agentCommand({ message: "write after capture", sessionId, sessionKey });
    expect(state.captureSessionDiffBaselineMock).toHaveBeenCalledOnce();
  });

  it("does not re-normalize an exact configured custom provider through plugin runtime", async () => {
    state.normalizeProviderModelIdWithRuntimeMock.mockImplementation(
      ({ provider }: ProviderModelNormalizationParams) => {
        if (provider === "tui-pty-mock") {
          throw new Error("custom provider should not use plugin runtime normalization");
        }
        return undefined;
      },
    );
    state.cfg = {
      ...state.cfg,
      plugins: {
        enabled: false,
      },
      agents: {
        defaults: {
          model: { primary: "tui-pty-mock/gpt-5.5" },
          models: {
            "tui-pty-mock/gpt-5.5": {},
          },
        },
      },
      models: {
        mode: "replace",
        providers: {
          "tui-pty-mock": {
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: "test",
            request: { allowPrivateNetwork: true },
            models: [
              {
                id: "gpt-5.5",
                name: "GPT 5.5",
                api: "openai-responses",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 16_384,
              },
            ],
          },
        },
      },
    } as OpenClawConfig;
    state.runAgentAttemptMock.mockResolvedValueOnce(
      makeResult({
        sessionId: "custom-provider-session",
        text: "custom answer",
      }),
    );

    await agentCommand({
      message: "custom provider prompt",
      sessionId: "custom-provider-session",
      cwd: state.workspaceDir,
    });

    expect(state.runAgentAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      providerOverride: "tui-pty-mock",
      modelOverride: "gpt-5.5",
      pluginsEnabled: false,
      userTurnTranscriptRecorder: { message: { __openclaw: { senderIsOwner: true } } },
    });
    expect(state.normalizeProviderModelIdWithRuntimeMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: "tui-pty-mock" }),
    );
    expect(state.loadManifestModelCatalogMock).not.toHaveBeenCalled();
  });

  it.each([
    ["external_user", true],
    ["internal_system", false],
  ] as const)("preserves human transcript ownership for %s", async (kind, owner) => {
    const inputProvenance = { kind, sourceTool: "test" };
    state.runAgentAttemptMock.mockResolvedValueOnce(makeResult({ sessionId: "owned", text: "ok" }));
    await agentCommand({ message: "remember", sessionId: "owned", inputProvenance });
    expect(state.runAgentAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      opts: { senderIsOwner: true, inputProvenance },
      userTurnTranscriptRecorder: {
        message: { provenance: inputProvenance, __openclaw: { senderIsOwner: owner } },
      },
    });
  });

  it.each([95_000, undefined])(
    "keeps successor context %s from the private ordered fact, not public snapshots",
    async (tokens) => {
      const storePath = requireStorePath();
      const onSessionIdChanged = vi.fn();
      const rotatedSessionFile = formatSqliteSessionFileMarker({
        agentId: "main",
        sessionId: "rotated-session",
        storePath,
      });
      const usage = { input: 100_000, output: 3_000, cacheRead: 20_000, cacheWrite: 1_000 };
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        const accepted = await commitAttemptCompaction(params, {
          count: 1,
          currentContextSnapshot: { tokens },
        });
        params.onSuccessfulAuthProfile?.({});
        await appendTranscriptMessage(accepted.sessionTarget, {
          message: { role: "assistant", content: "first answer after rotation", timestamp: 1 },
        });
        const result = makeResult({
          sessionId: "native-thread-is-not-host-identity",
          text: "first answer after rotation",
          runner: "embedded",
        });
        result.meta.agentMeta = {
          sessionId: "native-thread-is-not-host-identity",
          sessionFile: rotatedSessionFile,
          provider: "openai",
          model: "gpt-5.5",
          agentHarnessId: "openclaw",
          compactionCount: 99,
          compactionTokensAfter: 42,
          promptTokens: 95_000,
          lastCallUsage: { input: 91_000, output: 1_000, cacheRead: 4_000 },
          usage,
        };
        return result;
      });

      await agentCommand({
        message: "first prompt",
        sessionId: "old-session",
        cwd: state.workspaceDir,
        onSessionIdChanged,
      });
      await waitForSessionMaintenance("agent:main:explicit:old-session");

      expect(onSessionIdChanged.mock.calls).toEqual([["rotated-session"]]);
      const entries = listSessionEntriesCore({ storePath });
      expect(entries).toHaveLength(1);
      const { sessionKey, entry } = entries[0]!;
      expect(sessionKey).toBe("agent:main:explicit:old-session");
      expect(entry).toMatchObject({
        sessionId: "rotated-session",
        usageFamilyKey: sessionKey,
        usageFamilySessionIds: ["old-session", "rotated-session"],
        compactionCount: 1,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokensFresh: tokens !== undefined,
      });
      expect(entry.totalTokens).toBe(tokens);
      await expect(
        loadTranscriptEvents({ agentId: "main", sessionId: "rotated-session", storePath }),
      ).resolves.toContainEqual(
        expect.objectContaining({
          type: "message",
          message: expect.objectContaining({ role: "assistant" }),
        }),
      );
    },
  );

  it.each(["already-notified", "throwing-observer"] as const)(
    "records completed compaction before a rejected attempt releases its writer: %s",
    async (observer) => {
      const storePath = requireStorePath();
      const sessionId = "aborted-command-compaction";
      const sessionKey = `agent:main:explicit:${sessionId}`;
      const controller = new AbortController();
      const onSessionIdChanged = vi.fn(() => {
        if (observer === "throwing-observer") {
          throw new Error("session observer failed");
        }
      });
      const aborted = new Error("caller aborted after compaction");
      aborted.name = "AbortError";
      let released = false;
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        await patchSessionEntryCore({ sessionKey, storePath }, () => ({
          activeWriterRunId: params.runId,
        }));
        params.deferredLifecycle?.adopt({
          beginRetryWait: () => undefined,
          discard: () => {},
          complete: async () => {
            expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject({
              sessionId: "rotated-session",
              compactionCount: 2,
              activeWriterRunId: params.runId,
            });
            released = true;
          },
        });
        await commitAttemptCompaction(params, { count: 2, currentContextSnapshot: { tokens: 42 } });
        if (observer === "already-notified") {
          params.opts.onSessionIdChanged?.("rotated-session");
          expect(onSessionIdChanged).toHaveBeenCalledOnce();
        }
        controller.abort(aborted);
        throw aborted;
      });

      await expect(
        agentCommand({
          message: "compact then stop",
          sessionId,
          sessionKey,
          abortSignal: controller.signal,
          onSessionIdChanged,
        }),
      ).rejects.toThrow("caller aborted after compaction");

      expect(released).toBe(true);
      expect(onSessionIdChanged.mock.calls).toEqual([["rotated-session"]]);
      expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject({
        sessionId: "rotated-session",
        compactionCount: 2,
      });
      expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
    },
  );

  it.each(["maintenance-error", "replacement"] as const)(
    "cleans up BOOT's committed CLI compaction successor after %s",
    async (completion) => {
      const { runBootOnce } = await import("../gateway/boot.js");
      const cfg = expectDefined(state.cfg, "compaction config");
      const workspaceDir = expectDefined(state.workspaceDir, "compaction workspace");
      const storePath = requireStorePath();
      await fs.writeFile(path.join(workspaceDir, "BOOT.md"), "Check status.");
      let bootSessionKey = "";
      state.runAgentAttemptMock.mockImplementationOnce(async (params) =>
        makeResult({ sessionId: params.sessionId, text: "boot complete", runner: "cli" }),
      );
      state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (params, host) => {
        bootSessionKey = params.sessionKey;
        const entry = await commitCliCompaction([params, host], "boot-compaction-successor");
        if (completion === "maintenance-error") {
          throw new Error(COMPACTION_ERROR);
        }
        if (completion === "replacement") {
          await replaceSessionEntry(
            { sessionKey: params.sessionKey, storePath },
            {
              sessionId: "operator-replacement",
              updatedAt: Date.now(),
            },
          );
        }
        return entry;
      });

      const result = await runBootOnce({ cfg, deps: {}, workspaceDir });

      expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
      expect(result).toEqual({ status: "ran" });
      const entry = loadSessionEntry({ sessionKey: bootSessionKey, storePath });
      if (completion === "replacement") {
        expect(entry?.sessionId).toBe("operator-replacement");
      } else {
        expect(entry).toBeUndefined();
      }
    },
  );

  it("carries Gateway plugin generation through failed post-turn compaction and still delivers", async () => {
    const { sessionId, sessionKey, text } = prepareReply("cli-failure", "reply before compaction");
    const pluginGeneration = {
      pluginMetadataSnapshot: {
        ...createPluginMetadataSnapshotFixture(),
        workspaceDir: state.workspaceDir,
      },
    } as never;
    let storedEntryBeforeCompaction: SessionEntry | undefined;
    state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (params) => {
      expect(params.pluginGeneration).toBe(pluginGeneration);
      storedEntryBeforeCompaction = findStoredSessionEntry(sessionKey);
      throw new Error(COMPACTION_ERROR);
    });

    const result = await agentCommandFromGatewayIngress(
      {
        ...discordTurn(sessionId, sessionKey),
        allowModelOverride: false,
      },
      ...GATEWAY_INGRESS_ARGS,
      { config: state.cfg ?? {}, pluginGeneration },
    );

    const marker = expectDiscordTransportCustody(storedEntryBeforeCompaction);
    expect(result).toMatchObject({ deliverySucceeded: true });
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloads: [{ text }] }),
    );
    const delivery: CommandDeliveryParams = state.deliverAgentCommandResultMock.mock.calls[0]![0];
    expect(
      getReplyPayloadMetadata(expectDefined(delivery.payloads?.[0], "delivered final"))
        ?.pendingFinalDeliveryCompletion,
    ).toMatchObject({
      intentId: marker.intentId,
      deliveryId: marker.deliveries?.[0]?.id,
      sessionId,
      sessionKey,
    });
    expect(readLifecyclePhases()).toContain("end");
    expect(readLifecyclePhases()).not.toContain("error");
    const storedEntryAfterDelivery = findStoredSessionEntry(sessionKey);
    expect(storedEntryAfterDelivery?.pendingFinalDelivery).toBeUndefined();
  });

  it.each([true, false])(
    "returns a finished CLI answer when post-turn compaction fails (deliver: %s)",
    async (deliver) => {
      const { sessionId, sessionKey, text } = prepareReply(
        `finished-answer-deliver-${deliver}`,
        "the finished answer",
      );
      state.runCliTurnCompactionLifecycleMock.mockRejectedValueOnce(new Error(COMPACTION_ERROR));

      await agentCommand({ ...discordTurn(sessionId, sessionKey), deliver });

      expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
        expect.objectContaining({ payloads: [{ text }] }),
      );
      expect(readLifecyclePhases()).not.toContain("error");
    },
  );

  it.each(["replaced session", "Stop"] as const)(
    "keeps the failure for an undelivered answer after %s",
    async (cause) => {
      const { sessionId, sessionKey } = prepareReply("undelivered-interrupted", "the old answer");
      const storePath = requireStorePath();
      const controller = new AbortController();
      const stopped = new Error("stopped by the user");
      state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async () => {
        if (cause === "Stop") {
          controller.abort(stopped);
        } else {
          await replaceSessionEntry(
            { sessionKey, storePath },
            { sessionId: "replacement-session", updatedAt: Date.now() },
          );
        }
        throw new Error(COMPACTION_ERROR);
      });

      await expect(
        agentCommand({
          ...discordTurn(sessionId, sessionKey),
          deliver: false,
          abortSignal: controller.signal,
        }),
      ).rejects.toThrow(cause === "Stop" ? stopped.message : COMPACTION_ERROR);

      expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
    },
  );

  it("returns a finished CLI answer when the provider rejects the summary request", async () => {
    const summaryRequests: string[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        summaryRequests.push(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { type: "invalid_request_error", message: "summary refused by test provider" },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const cfg = expectDefined(state.cfg, "compaction config");
      cfg.models = {
        providers: {
          openai: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: "openai-completions",
            apiKey: "test-key",
            models: [
              {
                id: "gpt-5.5",
                name: "Test summary model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 16_000,
                maxTokens: 1_000,
              },
            ],
          },
        },
      };
      const { runCliTurnCompactionLifecycle } = await vi.importActual<
        typeof import("./command/cli-compaction.js")
      >("./command/cli-compaction.js");
      let compactionError: unknown;
      state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (...args) => {
        try {
          return await runCliTurnCompactionLifecycle(...args);
        } catch (error) {
          compactionError = error;
          throw error;
        }
      });
      const { sessionId, sessionKey, text } = prepareReply(
        "rejected-summary-request",
        "the finished answer",
      );

      await agentCommand({
        ...discordTurn(sessionId, sessionKey),
        message: "earlier project detail ".repeat(6_000),
        deliver: false,
      });

      expect(String(compactionError)).toContain("summary refused by test provider");
      expect(summaryRequests.join("\n")).toContain("earlier project detail");
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
        expect.objectContaining({ payloads: [{ text }] }),
      );
      expect(readLifecyclePhases()).not.toContain("error");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("excludes hidden reasoning from the pending final persisted before compaction", async () => {
    const sessionId = "reasoning-filter-compaction-failure";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    const hiddenReasoning = "private chain of thought";
    const visibleFinal = "visible final answer\nMEDIA:/tmp/chart.png";
    let entrySeenByCompaction: SessionEntry | undefined;
    state.runAgentAttemptMock.mockResolvedValueOnce(
      makeResult({
        sessionId,
        text: visibleFinal,
        payloads: [{ text: hiddenReasoning, isReasoning: true }, { text: visibleFinal }],
      }),
    );
    state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (params) => {
      entrySeenByCompaction = params.sessionEntry;
      throw new Error(COMPACTION_ERROR);
    });

    const result = await agentCommand(discordTurn(sessionId, sessionKey));

    const marker = expectDiscordTransportCustody(entrySeenByCompaction);
    expect(JSON.stringify(marker)).not.toContain(hiddenReasoning);
    expect(JSON.stringify(marker)).not.toContain(visibleFinal);
    expect(result).toMatchObject({ deliverySucceeded: true });
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
    const delivery: CommandDeliveryParams = state.deliverAgentCommandResultMock.mock.calls[0]![0];
    expect(delivery.payloads).toEqual([
      { text: hiddenReasoning, isReasoning: true },
      { text: visibleFinal },
    ]);
    expect(
      getReplyPayloadMetadata(expectDefined(delivery.payloads?.[0], "reasoning payload"))
        ?.pendingFinalDeliveryCompletion,
    ).toBeUndefined();
    expect(
      getReplyPayloadMetadata(expectDefined(delivery.payloads?.[1], "visible final"))
        ?.pendingFinalDeliveryCompletion,
    ).toMatchObject({ intentId: marker.intentId, deliveryId: marker.deliveries?.[0]?.id });
    const storedEntry = findStoredSessionEntry(sessionKey);
    expect(storedEntry?.pendingFinalDelivery).toBeUndefined();
  });

  it.each(["return", "maintenance-error", "abort"] as const)(
    "adopts a committed compaction successor after %s",
    async (completion) => {
      const { sessionId, sessionKey, text } = prepareReply("pre-compaction", "carried reply");
      const successorSessionId = "post-compaction-session";
      let predecessorMarker: SessionEntry["pendingFinalDelivery"];
      let successorBeforeCleanup: SessionEntry | undefined;
      const controller = new AbortController();
      const aborted = createAgentRunRestartAbortError();
      const onSessionIdChanged = vi.fn();
      state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(async (params, host) => {
        expect(params.sessionEntry).toBeDefined();
        predecessorMarker = expectDiscordTransportCustody(params.sessionEntry);
        successorBeforeCleanup = await commitCliCompaction([params, host], successorSessionId);
        expect(onSessionIdChanged).not.toHaveBeenCalled();
        if (completion === "maintenance-error") {
          throw new Error(COMPACTION_ERROR);
        }
        if (completion === "abort") {
          controller.abort(aborted);
          throw aborted;
        }
        return successorBeforeCleanup;
      });

      const command = agentCommand({
        ...discordTurn(sessionId, sessionKey),
        abortSignal: controller.signal,
        onSessionIdChanged,
      });

      if (completion === "abort") {
        await expect(command).rejects.toBe(aborted);
        expect(onSessionIdChanged.mock.calls).toEqual([[successorSessionId]]);
        expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
        const storedSuccessor = findStoredSessionEntry(sessionKey);
        expect(storedSuccessor?.sessionId).toBe(successorSessionId);
        expect(expectDiscordTransportCustody(storedSuccessor)).toEqual(predecessorMarker);
        return;
      }
      const result = await command;
      expect(onSessionIdChanged.mock.calls).toEqual([[successorSessionId]]);

      expect(successorBeforeCleanup?.sessionId).toBe(successorSessionId);
      expect(expectDiscordTransportCustody(successorBeforeCleanup)).toEqual(predecessorMarker);
      expect(result).toMatchObject({ deliverySucceeded: true });
      const freshEntry = state.deliveryFreshEntries.at(-1);
      expect(freshEntry?.sessionId).toBe(successorSessionId);
      const marker = expectDiscordTransportCustody(freshEntry);
      expect(marker).toEqual(predecessorMarker);
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
        expect.objectContaining({ payloads: [{ text }] }),
      );
      const delivery: CommandDeliveryParams = state.deliverAgentCommandResultMock.mock.calls[0]![0];
      expect(
        getReplyPayloadMetadata(expectDefined(delivery.payloads?.[0], "delivered successor final"))
          ?.pendingFinalDeliveryCompletion,
      ).toMatchObject({
        intentId: marker.intentId,
        deliveryId: marker.deliveries?.[0]?.id,
        sessionId: successorSessionId,
        sessionKey,
      });
      const storedSuccessor = findStoredSessionEntry(sessionKey);
      expect(storedSuccessor).toMatchObject({
        sessionId: successorSessionId,
      });
      expect(storedSuccessor?.pendingFinalDelivery).toBeUndefined();
    },
  );

  it("retains the pending final when delivery fails after compaction failure", async () => {
    const { sessionId, sessionKey, text } = prepareReply(
      "delivery-failure",
      "reply awaiting delivery",
    );
    state.runCliTurnCompactionLifecycleMock.mockRejectedValueOnce(new Error(COMPACTION_ERROR));
    state.deliverAgentCommandResultMock.mockResolvedValueOnce({ deliverySucceeded: false });

    const result = await agentCommand(discordTurn(sessionId, sessionKey));

    expect(result).toMatchObject({ deliverySucceeded: false });
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
    expectDiscordTransportCustody(findStoredSessionEntry(sessionKey));
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloads: [{ text }] }),
    );
  });

  it.each([
    ["empty payloads", "empty"],
    ["an intentional silent final", "silent"],
  ] as const)(
    "preserves compaction failure after %s without manufacturing delivery state",
    async (_label, sessionSuffix) => {
      const sessionId = `no-reply-compaction-failure-${sessionSuffix}`;
      const sessionKey = `agent:main:explicit:${sessionId}`;
      state.runAgentAttemptMock.mockResolvedValueOnce({
        payloads: [],
        meta: {
          durationMs: 1,
          stopReason: "end_turn",
          terminalReply: { disposition: sessionSuffix },
          executionTrace: {
            runner: "cli",
            fallbackUsed: false,
            winnerProvider: "openai",
            winnerModel: "gpt-5.5",
          },
          agentMeta: {
            sessionId,
            provider: "openai",
            model: "gpt-5.5",
          },
        },
      });
      state.runCliTurnCompactionLifecycleMock.mockRejectedValueOnce(new Error(COMPACTION_ERROR));

      const command = agentCommand({
        ...discordTurn(sessionId, sessionKey),
        message: "prompt with no assistant reply",
      });
      await expect(command).rejects.toThrow("Summarization failed: Connection error");

      expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
      expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
      const storedEntry = findStoredSessionEntry(sessionKey);
      expect(storedEntry?.pendingFinalDelivery).toBeUndefined();
      expect(readLifecyclePhases()).toContain("error");
    },
  );

  it("compacts after persisting transport ownership for finals that text cannot replay", async () => {
    const sessionId = "unrecoverable-media-before-compaction";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    const payloads = [{ mediaUrl: "/tmp/reply.ogg", audioAsVoice: true }];
    state.runAgentAttemptMock.mockResolvedValueOnce(makeResult({ sessionId, text: "", payloads }));

    await agentCommand(discordTurn(sessionId, sessionKey));

    expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloads }),
    );
  });

  it("skips post-turn compaction when a recoverable final cannot persist a pending marker", async () => {
    const { sessionId, text } = prepareReply("subagent-no-marker", "deliver before compaction");
    const sessionKey = `agent:main:subagent:${sessionId}`;

    const result = await agentCommand({
      ...discordTurn(sessionId, sessionKey),
      message: "subagent room message",
    });

    expect(state.runCliTurnCompactionLifecycleMock).not.toHaveBeenCalled();
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
    expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloads: [{ text }] }),
    );
    expect(result).toMatchObject({ deliverySucceeded: true });
    const storedEntry = findStoredSessionEntry(sessionKey);
    expect(storedEntry?.pendingFinalDelivery).toBeUndefined();
  });

  it("keeps the CLI backend as compaction owner after a failed turn clears its winner", async () => {
    const sessionId = "cli-cleared-winner";
    const failed = makeResult({ sessionId, text: "reply delivered before the empty retry" });
    // Shape of a claude-cli turn settled as incomplete; the failed terminal clears its winner.
    failed.meta.stopReason = "error";
    failed.meta.error = {
      kind: "incomplete_turn",
      message: "CLI backend returned an empty response.",
      fallbackSafe: false,
    };
    failed.meta.executionTrace = {
      runner: "cli",
      cliBackendId: "claude-cli",
      winnerProvider: "claude-cli",
      winnerModel: "claude-opus-5-5",
      attempts: [{ provider: "claude-cli", model: "claude-opus-5-5", result: "surface_error" }],
      fallbackUsed: false,
    };
    state.runAgentAttemptMock.mockResolvedValueOnce(failed);

    await agentCommand({
      message: "wake",
      sessionId,
      sessionKey: `agent:main:explicit:${sessionId}`,
    });

    expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
    expect(state.runCliTurnCompactionLifecycleMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      cliBackendId: "claude-cli",
    });
  });

  it("resumes the next turn from the rotated successor", async () => {
    const storePath = requireStorePath();
    const sessionKey = "agent:main:explicit:old-session";
    await replaceSessionEntry(
      { sessionKey, storePath },
      {
        sessionId: "rotated-session",
        updatedAt: Date.now(),
        usageFamilyKey: sessionKey,
        usageFamilySessionIds: ["old-session", "rotated-session"],
        compactionCount: 1,
      },
    );
    state.runAgentAttemptMock.mockResolvedValueOnce(
      makeResult({
        sessionId: "rotated-session",
        text: "second answer",
      }),
    );

    await agentCommand({
      message: "second prompt",
      sessionId: "rotated-session",
      cwd: state.workspaceDir,
    });

    expect(state.runAgentAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "rotated-session",
      sessionKey,
      sessionTarget: { agentId: "main", sessionId: "rotated-session", sessionKey, storePath },
    });
    expect(state.deliveryFreshEntries.at(-1)).toMatchObject({
      sessionId: "rotated-session",
    });
    const persisted = Object.fromEntries(
      listSessionEntriesCore({ storePath }).map(({ entry, sessionKey: key }) => [key, entry]),
    );
    expect(persisted[sessionKey]).toMatchObject({
      sessionId: "rotated-session",
    });
  });
});
