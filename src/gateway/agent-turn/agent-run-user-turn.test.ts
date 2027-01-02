import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import * as execHandoff from "../../agents/bash-tools.exec-approval-followup-state.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../../agents/run-termination.js";
import { resolveSenderToolPolicy } from "../../agents/sender-tool-policy.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { stageSessionPendingInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import * as recoverySource from "../operator-run-recovery-source.js";
import {
  gatewayConnect,
  gatewayProfile,
  operatorRecoverySnapshotFixture,
} from "../server/client-fixtures.test-support.js";
import { withSessionSendDelivery } from "../session-send-delivery.js";
import { prepareAgentRunUserTurn } from "./agent-run-user-turn.js";
import type { AgentTurnContext } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  resolveSessionTranscriptRuntimeTarget: vi.fn(),
  stageSessionPendingInput: vi.fn(),
  persistInboundImagesForTranscript: vi.fn(),
  deleteMediaBuffer: vi.fn(),
  persistedMessages: [] as unknown[],
  beforeTranscriptCommit: undefined as (() => void) | undefined,
}));

vi.mock(import("../chat-attachments.js"), async (original) => ({
  ...(await original()),
  persistInboundImagesForTranscript: mocks.persistInboundImagesForTranscript,
}));
vi.mock(import("../../media/store.js"), async (original) => ({
  ...(await original()),
  deleteMediaBuffer: mocks.deleteMediaBuffer,
}));

// mock-isolation: User-turn orchestration receives fixture session rows without starting a read worker.
vi.mock("../session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: mocks.loadSessionEntry,
}));

vi.mock(import("../../config/sessions/session-accessor.pending-inputs.js"), async (original) => ({
  ...(await original()),
  stageSessionPendingInput: mocks.stageSessionPendingInput,
}));
vi.mock(
  import("../../config/sessions/session-accessor.transcript-target.js"),
  async (original) => ({
    ...(await original()),
    resolveSessionTranscriptRuntimeTarget: mocks.resolveSessionTranscriptRuntimeTarget,
  }),
);

type TurnParams = Parameters<typeof prepareAgentRunUserTurn>[0];
const sessionEntry: SessionEntry = { sessionId: "admitted-session", updatedAt: 1 };
function prepareTurn(entry: SessionEntry, overrides: Partial<TurnParams>) {
  const message = "user input";
  const runId = `${entry.sessionId}-run`;
  return prepareAgentRunUserTurn({
    sessionEntry: entry,
    message,
    effectiveTranscriptInputText: message,
    runId,
    request: { message, idempotencyKey: runId },
    admittedSessionId: entry.sessionId,
    resolvedSessionKey: "agent:main:worker-child",
    activeSessionAgentId: "main",
    cfg: {},
    client: null,
    senderIsOwner: false,
    images: [],
    offloadedRefs: [],
    suppressVisibleSessionEffects: false,
    requestedPromptPersistenceSuppression: false,
    canUseInternalRuntimeHandoff: false,
    onUserTurnMediaPersisted: vi.fn(),
    assertCurrent: () => {},
    context: { logGateway: { warn: vi.fn() } } as unknown as AgentTurnContext,
    ...overrides,
  });
}

function loadEntry(entry: SessionEntry | undefined, includeInStore = true) {
  mocks.loadSessionEntry.mockResolvedValue({
    storePath: "/tmp/sessions.json",
    entry,
    store: includeInStore && entry ? { "agent:main:worker-child": entry } : {},
  });
}

beforeEach(() => {
  mocks.loadSessionEntry.mockReset();
  mocks.resolveSessionTranscriptRuntimeTarget.mockReset().mockResolvedValue({});
  mocks.persistInboundImagesForTranscript.mockReset().mockResolvedValue({ entries: [] });
  mocks.deleteMediaBuffer.mockReset().mockResolvedValue(undefined);
  mocks.persistedMessages.length = 0;
  mocks.beforeTranscriptCommit = undefined;
  mocks.stageSessionPendingInput.mockReset().mockImplementation(async (_scope, options) => {
    options.assertCurrent();
    const message = options.prepareMessageAfterIdempotencyCheck
      ? options.prepareMessageAfterIdempotencyCheck(options.message)
      : options.message;
    if (!message) {
      return undefined;
    }
    mocks.beforeTranscriptCommit?.();
    options.assertCurrent();
    mocks.persistedMessages.push(message);
    return {
      inputId: "pending-user-turn",
      message,
      run: <T>(operation: () => T) => operation(),
      finish: vi.fn(),
    };
  });
  loadEntry(sessionEntry);
});

it.each([
  "own",
  "synthetic",
  "sessions_send",
  "subagent",
  "internal",
  "attachments",
  "cwd",
  "extraSystemPrompt",
  "deliver",
  "replyChannel",
  "reset follow-up",
])("only saves an ordinary sender's recoverable agent request: %s", async (kind) => {
  const profileId = "cli-sender";
  const scopes = ["operator.write"];
  const authority = createTestOperatorAuthority({
    profileId,
    scopes,
    recoverySnapshot: operatorRecoverySnapshotFixture(profileId, "grant", {
      scopes: ["operator.admin"],
    }),
  });
  await prepareTurn(sessionEntry, {
    client: {
      authenticatedUserProfile: gatewayProfile(profileId),
      connect: gatewayConnect(scopes, { id: "cli", mode: "cli" }),
      internal:
        kind === "synthetic"
          ? { syntheticClient: true }
          : {
              authenticatedOperator: true,
              ...(kind === "own" ? { pluginSubagentToolsAllow: [] } : {}),
            },
    },
    admittedOperatorAuthority: authority,
    inputProvenance:
      kind === "sessions_send" || kind === "subagent"
        ? { kind: "inter_session", sourceTool: kind === "subagent" ? "subagent_announce" : kind }
        : undefined,
    ...(kind === "reset follow-up" ? { effectiveTranscriptInputText: "/reset the counter" } : {}),
    request: {
      message: kind === "reset follow-up" ? "/new /reset the counter" : "user input",
      idempotencyKey: "admitted-session-run",
      deliver: kind === "deliver",
      ...(kind === "replyChannel" ? { replyChannel: "telegram" } : {}),
      ...(kind === "internal" ? { internalEvents: [] } : {}),
      ...(kind === "own" ? { lane: "custom", model: "test-override" } : {}),
      ...(kind === "attachments" ? { attachments: [] } : {}),
      ...(kind === "cwd" ? { cwd: "/workspace/project" } : {}),
      ...(kind === "extraSystemPrompt" ? { extraSystemPrompt: "Use short replies." } : {}),
    },
  });
  const options = mocks.stageSessionPendingInput.mock.calls[0]![1];
  if (kind === "own") {
    expect(options.recoverySource).toMatchObject({
      kind: "gateway",
      snapshot: { profileId, scopes },
    });
    expect(options.recoverySource.agentRequest).toEqual({
      idempotencyKey: "admitted-session-run",
      deliver: false,
      lane: "custom",
      model: "test-override",
      toolsAllow: [],
    });
  } else if (kind === "reset follow-up") {
    expect(options.recoverySource).toHaveProperty(
      "agentRequest.idempotencyKey",
      "admitted-session-run",
    );
  } else if (kind === "sessions_send") {
    expect(options.recoverySource).toMatchObject({ kind: "gateway" });
    expect(options.recoverySource).not.toHaveProperty("agentRequest");
  } else {
    expect(options.recoverySource).toBeUndefined();
  }
});

it.each([undefined, "replacement-session"])(
  "fails closed when the admitted session entry changed to %s before transcript persistence",
  async (currentSessionId) => {
    const sessionKey = "agent:main:main";
    loadEntry(
      currentSessionId ? { ...sessionEntry, sessionId: currentSessionId } : undefined,
      false,
    );

    await expect(prepareTurn(sessionEntry, { resolvedSessionKey: sessionKey })).rejects.toThrow(
      "agent turn was not durably admitted",
    );
    expect(mocks.stageSessionPendingInput).not.toHaveBeenCalled();
  },
);

it.each([
  ["input", false],
  ["input", true],
  ["media", false],
] as const)(
  "does not stage input after authority closes during %s (fresh child=%s)",
  async (phase, freshChild) => {
    const authority = new AbortController();
    const revoke = () =>
      authority.abort(new TypeError("agent runtime authority is no longer active"));
    if (phase === "input") {
      mocks.beforeTranscriptCommit = revoke;
    } else {
      mocks.persistInboundImagesForTranscript.mockImplementationOnce(async () => {
        revoke();
        return { entries: [{ id: "revoked-media", imageKind: "inline", fact: {} }] };
      });
    }

    await expect(
      prepareTurn(sessionEntry, {
        freshChildStorePath: freshChild ? "/tmp/sessions.json" : undefined,
        assertCurrent: () => authority.signal.throwIfAborted(),
      }),
    ).rejects.toThrow("agent runtime authority is no longer active");
    expect(mocks.persistedMessages).toEqual([]);
    if (phase === "media") {
      expect(mocks.deleteMediaBuffer).toHaveBeenCalledWith("revoked-media", "inbound");
      expect([
        mocks.loadSessionEntry.mock.calls,
        mocks.resolveSessionTranscriptRuntimeTarget.mock.calls,
        mocks.stageSessionPendingInput.mock.calls,
      ]).toEqual([[], [], []]);
    }
  },
);

it.each([
  ["committed", undefined, "failed"],
  ["unknown", undefined, "failed"],
  ["unretained", undefined, "failed"],
  ["settlement-failed", undefined, "failed"],
  ["committed", "restart", "failed"],
  ["committed", "rpc", "failed"],
  ["committed", "timeout", "failed"],
  ["committed", undefined, "restart-unrecoverable"],
  ["committed", "user-stop", "user-stop"],
] as const)(
  "transfers failed preparation cleanup exactly once for %s input custody (stop=%s, cause=%s)",
  async (custody, stopReason, endCause) => {
    mocks.persistInboundImagesForTranscript.mockResolvedValue({
      entries: [{ id: "retained-media", imageKind: "inline", fact: {} }],
    });
    const failure =
      custody === "unknown"
        ? new SqliteWorkerError("input settlement unavailable", "outcome-unknown")
        : endCause === "restart-unrecoverable"
          ? createAgentRunRestartAbortError()
          : new Error("input preparation failed");
    const settlementFailure = new Error("input settlement failed");
    const finish = vi.fn();
    const abort = new AbortController();
    mocks.stageSessionPendingInput.mockImplementationOnce(
      async (
        _scope: Parameters<typeof stageSessionPendingInput>[0],
        options: Parameters<typeof stageSessionPendingInput>[1],
      ) => {
        if (custody === "committed" || custody === "settlement-failed") {
          options.onCommitted?.({
            state: "queued",
            inputId: "committed-media-input",
            message: options.message,
            run: (operation) => operation(),
            finish,
            release: vi.fn(),
            relinquish: vi.fn(),
            settled: async () => {
              if (custody === "settlement-failed") {
                throw settlementFailure;
              }
            },
          });
        }
        if (stopReason) {
          abort.abort(
            stopReason === "user-stop" ? createAgentRunDirectAbortError("user-stop") : undefined,
          );
        }
        throw failure;
      },
    );
    const onUserTurnMediaPersisted = vi.fn();
    const release = execHandoff.releaseExecApprovalFollowupRuntimeHandoff;
    const cleanup = vi
      .spyOn(execHandoff, "releaseExecApprovalFollowupRuntimeHandoff")
      .mockImplementation((params) => {
        expect(onUserTurnMediaPersisted).toHaveBeenCalledTimes(custody === "unretained" ? 0 : 1);
        return release(params);
      });
    try {
      const preparation = prepareTurn(sessionEntry, {
        onUserTurnMediaPersisted,
        abortSignal: abort.signal,
        getAbortStopReason: () => stopReason ?? "rpc",
      });
      if (custody === "settlement-failed") {
        await expect(preparation).rejects.toMatchObject({ errors: [failure, settlementFailure] });
      } else {
        await expect(preparation).rejects.toBe(failure);
      }
      if (custody === "committed" || custody === "settlement-failed") {
        expect(finish).toHaveBeenCalledExactlyOnceWith("cancelled", endCause);
      }
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(onUserTurnMediaPersisted).toHaveBeenCalledTimes(custody === "unretained" ? 0 : 1);
      expect(mocks.deleteMediaBuffer).toHaveBeenCalledTimes(custody === "unretained" ? 1 : 0);
      if (custody === "unretained") {
        expect(mocks.deleteMediaBuffer).toHaveBeenCalledWith("retained-media", "inbound");
      }
    } finally {
      cleanup.mockRestore();
    }
  },
);

it.each([
  ["a peer request", "agent:main:requester", true],
  ["a self-send", "agent:main:worker-child", false],
])("records whether %s returns its reply to the source session", async (_case, source, records) => {
  const recipient = { agentId: "main", sessionKey: source };
  await withSessionSendDelivery(
    {
      delivery: {
        version: 1,
        runId: "admitted-session-run",
        source: { ...recipient, sessionId: "source-session" },
        target: {
          agentId: "main",
          sessionKey: "agent:main:worker-child",
          sessionId: "admitted-session",
        },
        sandboxed: false,
        message: "Check the release notes draft.",
      },
    },
    () => prepareTurn(sessionEntry, {}),
  );
  expect(mocks.persistedMessages).toHaveLength(1);
  expect(mocks.persistedMessages[0]).toEqual(
    records
      ? expect.objectContaining({
          __openclaw: expect.objectContaining({ replyRecipient: recipient }),
        })
      : expect.not.objectContaining({
          __openclaw: expect.objectContaining({ replyRecipient: expect.anything() }),
        }),
  );
});

it.each([
  ["keeps", "sessions_send", false, "agent:main:person"],
  ["keeps", "sessions_send to an own child", false, "agent:main:subagent:child"],
  ["does not keep", "message with run: true", true, "agent:main:person"],
])("%s the sender's access with input from %s", async (_outcome, _tool, deliver, target) => {
  const source = {
    kind: "channel-owner",
    sender: { channelId: "telegram", accountId: "test", senderId: "1001" },
  } as const;
  using capture = vi
    .spyOn(recoverySource, "captureOrdinaryOperatorRecoverySource")
    .mockReturnValue(source);
  await prepareTurn(sessionEntry, {
    resolvedSessionKey: target,
    request: { message: "user input", idempotencyKey: "admitted-session-run", deliver },
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  });
  expect(capture).toHaveBeenCalledTimes(deliver ? 0 : 1);
  expect(mocks.stageSessionPendingInput.mock.calls[0]?.[1].recoverySource).toEqual(
    deliver ? undefined : source,
  );
});

it.each([
  ["id:bob-profile", ["exec"]],
  ["name:Bob", ["exec"]],
  ["name:Alice", undefined],
])("applies the %s tool rule to the signed-in sender", async (selector, denied) => {
  loadEntry(sessionEntry);
  const { requesterOrigin } = await prepareTurn(sessionEntry, {
    client: {
      connect: { client: { displayName: "Alice" } },
      authenticatedUserProfile: { profileId: "bob-profile", displayName: "Bob" },
    } as TurnParams["client"],
  });
  expect(
    resolveSenderToolPolicy({
      config: { tools: { toolsBySender: { [selector]: { deny: ["exec"] } } } },
      ...requesterOrigin,
    })?.deny,
  ).toEqual(denied);
});

it.each(["owner", "wrong profile", "no longer owner"])(
  "binds queued owner sends to the original authority: %s",
  async (kind) => {
    const profileId = "relay-user";
    const scopes = [kind === "no longer owner" ? "operator.write" : "operator.admin"];
    const authority = createTestOperatorAuthority({
      profileId,
      scopes,
      recoverySnapshot: operatorRecoverySnapshotFixture(profileId, "grant", { scopes }),
    });
    const route = {
      agentId: "helper",
      sessionKey: "agent:helper:main",
      runtimePolicySessionKey: "agent:helper:policy",
    };
    await prepareTurn(sessionEntry, {
      client: {
        authenticatedUserProfile: gatewayProfile(profileId),
        connect: gatewayConnect(scopes, { id: "cli", mode: "cli" }),
        internal: {
          syntheticClient: true,
          operatorRunAuthority: authority,
          pluginSubagentToolsAllow: ["read"],
          agentToolCaller: {
            ...route,
            workerMessageOwner: kind === "wrong profile" ? "other" : profileId,
            senderPermissionMode: "read-only",
          },
        },
      },
      admittedOperatorAuthority: authority,
      inputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
    });
    const source = mocks.stageSessionPendingInput.mock.calls[0]![1].recoverySource;
    expect(source).toMatchObject({
      kind: kind === "owner" ? "gateway" : "unavailable",
      ownerRelay: route,
      permissionCeiling: "read-only",
    });
    if (kind === "owner") {
      expect(source).toHaveProperty("agentRequest.idempotencyKey", "admitted-session-run");
      expect(source).toHaveProperty("agentRequest.toolsAllow", ["read"]);
    }
  },
);
