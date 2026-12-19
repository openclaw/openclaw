import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import type {
  SessionActorAppend,
  SessionActorOutcome,
  SessionActorReceipt,
} from "./session-actor-contract.js";
import { authority, memoryOwnerFixture } from "./session-actor-memory-family.test-support.js";
import { commitMemory, readMemory } from "./session-actor-memory-publication.test-support.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type { SessionPendingInputWorkerFacts } from "./session-pending-input.types.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";
import type { SessionTurnPlan } from "./session-turn.types.js";
import type { InternalSessionEntry } from "./types.js";

const sessionKey = "agent:main:dashboard:incognito-transcript-test";
const sessionId = "session-1";
const path = ":memory:transcript-test";
const scope = { agentId: "main", storePath: path, sessionKey, sessionId };
const openFixture = memoryOwnerFixture({ agentId: "main", path });

function committed<Value>(outcome: SessionActorOutcome<Value>) {
  assert(outcome.kind === "committed", "Expected a committed command");
  return outcome;
}

type MetadataInput = Extract<SessionActorAppend, { kind: "metadata" }>["input"];
type TurnMessages = SessionTurnPlan["options"]["messages"];
function messageInput(
  id: string,
  parentId: string,
  messageJson: string,
  validateTurn = false,
  time = 2,
) {
  return {
    event: { type: "message" as const, id, parentId, timestamp: new Date(time).toISOString() },
    message: { messageJson, cwd: "/synthetic", validateTurn },
  };
}

function metadataResult(outcome: SessionActorOutcome<unknown>) {
  const result = committed(outcome).receipt.transcript.append;
  assert(result?.kind === "metadata");
  return result.value;
}

function expectMessage(
  receipt: SessionActorReceipt,
  appended: boolean,
  messageId: string,
  message: unknown,
) {
  expect(receipt.transcript.appendedMessages).toMatchObject([{ appended, messageId, message }]);
}

function expectPending(
  receipt: SessionActorReceipt,
  transcriptInputId: string,
  consumedInputIds: string[],
) {
  expect(receipt.pendingInputReceipt).toEqual({ transcriptInputId, consumedInputIds });
}

function pendingFacts(
  message: { idempotencyKey: string },
  inputId: string,
  transcriptInputId = inputId,
): SessionPendingInputWorkerFacts {
  return {
    agentId: "main",
    databaseAgentId: "main",
    databasePath: path,
    sessionKey,
    sessionId,
    inputId,
    transcriptInputId,
    idempotencyKey: message.idempotencyKey,
    lifecycleGeneration: "life-1",
    messageJson: JSON.stringify(message),
  };
}

function turn(
  messages: TurnMessages[number][] | TurnMessages[number],
  options: Partial<SessionTurnPlan["options"]> = {},
): SessionTurnPlan {
  return {
    agentId: "main",
    sessionKey,
    options: {
      expectedSessionId: sessionId,
      sessionFile: "/synthetic/transcript",
      messages: Array.isArray(messages) ? messages : [messages],
      ...options,
    },
  };
}

async function fixture(initialEntry: Partial<InternalSessionEntry> = {}) {
  const { actor, store } = await openFixture(sessionKey);
  committed(
    await actor.acceptInput(
      {
        commandId: "initialize",
        phaseId: "turn",
        expectedState: buildSessionTranscriptTurnExpectedState({
          sessionId: "session-1",
          updatedAt: 1,
        }),
        lifecycle: {},
        turn: {
          ...turn(
            {
              message: { role: "user", content: "Hello", timestamp: 1 },
              eventId: "user-1",
              now: 1,
            },
            {
              initialSessionEntry: { sessionId, incognito: true, updatedAt: 1, ...initialEntry },
            },
          ),
        },
      },
      authority,
    ),
  );
  let command = 0;
  const append = (plan: SessionTurnPlan) =>
    actor.appendToolResult(
      { commandId: `append-${++command}`, phaseId: "turn", turn: plan },
      authority,
    );
  return {
    actor,
    store,
    append,
    write: async (...args: Parameters<typeof turn>) => committed(await append(turn(...args))),
    metadata: (
      commandId: string,
      input: Omit<MetadataInput, "scope" | "options"> &
        Partial<Pick<MetadataInput, "scope" | "options">>,
    ) =>
      actor.appendTranscriptEvent(
        {
          commandId,
          phaseId: "turn",
          append: { kind: "metadata", input: { scope, options: {}, ...input } },
        },
        authority,
      ),
    stage: (commandId: string, source: SessionPendingInputWorkerFacts) =>
      actor.acceptInput(
        {
          commandId,
          phaseId: "turn",
          expectedState: buildSessionTranscriptTurnExpectedState({ sessionId, updatedAt: 1 }),
          lifecycle: {},
          pending: {
            kind: "stage",
            sessionKey,
            sessionId,
            idempotencyKey: source.idempotencyKey,
            inputId: source.inputId,
            runId: "run-1",
            requestHash: "request-1",
            lifecycleGeneration: source.lifecycleGeneration,
            messageJson: source.messageJson,
            trackCompletion: true,
            expected: {
              kind: "stage",
              current: true,
              existing: undefined,
              previous: undefined,
              committed: undefined,
            },
          },
        },
        authority,
      ),
  };
}

describe("memory actor transcript", () => {
  it("preserves prepared storage bytes and returns canonical identity on metadata replay", async () => {
    const { metadata } = await fixture();
    const messageJson =
      '{ "role": "assistant", "content": "Exact bytes", "timestamp": 2, "idempotencyKey": "answer" }';
    const input = {
      ...messageInput("assistant-1", "user-1", messageJson),
      view: { loadedVersion: { generation: null, rawSeq: null, updatedAt: null } },
    };
    using parse = vi.spyOn(JSON, "parse");
    const first = committed(await metadata("metadata", input));
    expect(parse.mock.calls.filter(([json]) => json === messageJson).length).toBeLessThanOrEqual(2);
    const result = metadataResult(first);
    assert(result.reload?.ok && result.reload.value.kind === "full");
    expect(result.reload.value.snapshot.eventJson?.at(-1)).toContain(`"message":${messageJson}}`);
    const replay = committed(
      await metadata("replay", { ...input, event: { ...input.event, id: "retry-id" } }),
    );
    expectMessage(replay.receipt, false, "assistant-1", { content: "Exact bytes" });
    expect(replay.receipt.transcript.after).toEqual(first.receipt.transcript.after);
  });

  it("commits initial metadata after a sibling write and rolls back an incomplete pair", async () => {
    const { actor, metadata, write } = await fixture();
    const beforeSibling = actor.snapshot(authority)!.transcript.version;
    await write({ message: { role: "assistant", content: "Sibling" }, eventId: "sibling" });
    const beforePair = actor.snapshot(authority)!.transcript.version;
    const initialModel = {
      type: "model_change" as const,
      id: "model",
      parentId: "user-1",
      timestamp: "1970-01-01T00:00:00.003Z",
      provider: "synthetic",
      modelId: "synthetic-model",
    };
    const thinking = {
      type: "thinking_level_change" as const,
      id: "thinking",
      parentId: initialModel.id,
      timestamp: initialModel.timestamp,
      thinkingLevel: "high",
    };
    const outcome = committed(
      await metadata("initial-metadata", {
        initialModel,
        event: JSON.stringify(thinking),
        options: { appendIntent: "active-branch", expectedMutationAt: beforePair.updatedAt },
        view: { loadedVersion: beforeSibling },
      }),
    );
    const appended = metadataResult(outcome);
    assert(appended.reload?.ok && appended.reload.value.kind === "full");
    expect(appended.snapshot).toMatchObject({ ok: true, value: { before: beforePair } });
    expect(appended.initialModelParentId).toBe("sibling");
    expect(appended.reload.value.snapshot.events.slice(-3)).toMatchObject([
      { id: "sibling" },
      { id: "model", parentId: "sibling" },
      { id: "thinking", parentId: "model", thinkingLevel: "high" },
    ]);

    const beforeRefusal = actor.snapshot(authority);
    expect(
      await metadata("incomplete-pair", {
        initialModel: { ...initialModel, id: "rolled-back-model", parentId: "thinking" },
        event: JSON.stringify({ ...thinking, parentId: "rolled-back-model" }),
      }),
    ).toMatchObject({ kind: "rolled-back" });
    expect(actor.snapshot(authority)).toEqual(beforeRefusal);
  });

  it("resolves prepared retries before replacement and skips a fresh suppressed message", async () => {
    const { actor, write } = await fixture();
    const original = { role: "assistant", content: "Original", idempotencyKey: "prepared" };
    const accepted = { ...original, content: "Prepared" };
    const before = actor.snapshot(authority)!.transcript.version;
    await write({
      message: original,
      eventId: "prepared-1",
      preparationVersion: before,
      preparedMessage: { prepared: true, message: accepted },
    });
    const replay = await write({
      message: original,
      preparationVersion: before,
      preparedMessage: {
        prepared: true,
        message: { ...original, content: "Must not replace the accepted message" },
      },
    });
    expectMessage(replay.receipt, false, "prepared-1", accepted);
    const skipped = await write({
      message: { ...original, idempotencyKey: "suppressed" },
      preparationVersion: before,
      preparedMessage: { prepared: true, message: undefined },
      expectedTranscript: before,
    });
    expect(skipped.receipt.transcript.appendedMessages).toEqual([]);
    expect(skipped.receipt.transcript.after).toEqual(replay.receipt.transcript.after);
  });

  it("promotes accepted pending bytes, consumes custody once, and rejects a mismatched owner", async () => {
    const { actor, append, stage, metadata } = await fixture();
    const message = {
      role: "user",
      content: "Accepted input",
      timestamp: 2,
      idempotencyKey: "pending",
    };
    const displayOnly = { ...message, excludeFromContext: true };
    const custody = pendingFacts(message, "input-2");
    committed(await stage("stage", custody));
    const plan = {
      ...turn({
        message: { ...message, content: "New host candidate" },
        preparedMessage: {
          prepared: false,
          message: { ...message, content: "New prepared candidate" },
        },
      }),
      custody,
    };
    const snapshot = actor.snapshot(authority);
    expect(
      await append({ ...plan, custody: { ...custody, lifecycleGeneration: "wrong" } }),
    ).toMatchObject({ kind: "rolled-back" });
    expect(actor.snapshot(authority)).toEqual(snapshot);
    const promoted = committed(
      await metadata("promote", {
        ...messageInput("host-candidate", "user-1", custody.messageJson),
        message: {
          messageJson: JSON.stringify({ ...displayOnly, content: "New host candidate" }),
          cwd: "/synthetic",
          validateTurn: false,
          pendingInput: { facts: custody },
        },
      }),
    );
    expectMessage(promoted.receipt, true, "input-2", displayOnly);
    expectPending(promoted.receipt, "input-2", ["input-2"]);
    expect(actor.snapshot(authority)?.pendingInputs).toEqual([]);
    const replay = committed(await append(plan));
    expectMessage(replay.receipt, false, "input-2", displayOnly);
    expectPending(replay.receipt, "input-2", []);
    const relocation = {
      ...turn({ message: displayOnly, eventId: "relocated", idempotencyLookup: "caller-checked" }),
      custody,
      relocation: "input-2",
    };
    const relocated = committed(await append(relocation));
    expectMessage(relocated.receipt, true, "relocated", displayOnly);
    expectPending(relocated.receipt, "relocated", []);
    expect(actor.snapshot(authority)?.transcript.idempotency).toContainEqual(
      expect.objectContaining({ key: "pending", eventId: "relocated" }),
    );
    const retried = committed(await append(relocation));
    expectMessage(retried.receipt, false, "relocated", displayOnly);
    expectPending(retried.receipt, "relocated", []);
  });

  it("replays collected promotion when its transcript identity differs from source input identity", async () => {
    const { append, stage, store } = await fixture();
    const message = {
      role: "user",
      content: "Collected input",
      timestamp: 2,
      idempotencyKey: "collected",
    };
    const sources = ["a", "b"].map((id) =>
      pendingFacts({ ...message, idempotencyKey: id }, "source-" + id),
    );
    for (const source of sources) {
      committed(await stage("stage-" + source.inputId, source));
    }
    const plan = {
      ...turn({ message }),
      custody: { ...pendingFacts(message, "aggregate-input", "collected-transcript"), sources },
    };
    const expectSourcePositions = async (entryId: string) => {
      for (const source of sources) {
        const snapshot = await readMemory(store, "session.pendingInput.read", {
          kind: "source",
          sessionKey,
          sessionId,
          idempotencyKey: source.idempotencyKey,
          pendingOnly: false,
        });
        expect(snapshot).toMatchObject({
          committedMessageSeq: 2,
          pending: { consumed_event_id: entryId },
        });
      }
    };
    const first = committed(await append(plan));
    expectPending(first.receipt, "collected-transcript", ["source-a", "source-b"]);
    await expectSourcePositions("collected-transcript");
    const replay = committed(await append(plan));
    expectMessage(replay.receipt, false, "collected-transcript", message);
    expectPending(replay.receipt, "collected-transcript", []);
    expect(replay.receipt.transcript.after).toEqual(first.receipt.transcript.after);
    const moved = committed(
      await append({
        ...turn({
          message,
          eventId: "copy",
          parentId: "user-1",
          idempotencyLookup: "caller-checked",
        }),
        custody: plan.custody,
        relocation: "collected-transcript",
      }),
    );
    expectPending(moved.receipt, "copy", []);
    await expectSourcePositions("copy");
    const afterMove = committed(
      await append({ ...plan, custody: { ...plan.custody, transcriptInputId: "copy" } }),
    );
    expectMessage(afterMove.receipt, false, "copy", message);

    const history = await readMemory(store, "session.history.hydrate", { sessionId });
    assert(history.kind === "full");
    const source = history.snapshot.events.find(
      (event) => isIndexedSessionEntry(event) && event.id === "copy",
    );
    assert(isIndexedSessionEntry(source) && source.type === "message");
    const copy = { ...source, id: "historical-copy", parentId: "user-1" };
    await commitMemory(store, "session.transcript.rewrite", {
      scope,
      version: history.snapshot.version,
      appendParentId: "copy",
      entries: [copy],
      sources: [[copy.id, source]],
    });
    await expectSourcePositions(copy.id);
  });

  it("rebases active appends, preserves explicit branches, and rolls back a mixed atomic batch", async () => {
    const { actor, append, write } = await fixture();
    const firstMessage = { role: "assistant", content: "First", idempotencyKey: "first" };
    await write({ message: firstMessage, eventId: "first", parentId: "user-1" });
    const rebased = await write({
      message: { role: "assistant", content: "Rebased" },
      eventId: "rebased",
      parentId: "user-1",
      appendIntent: "active-branch",
    });
    expect(rebased.receipt.transcript.appendedMessages[0]?.effectiveParentId).toBe("first");
    expect(rebased.value).toMatchObject({ sequences: [3] });
    const branched = await write({
      message: { role: "assistant", content: "Branch", idempotencyKey: "branch" },
      eventId: "branch",
      parentId: "user-1",
    });
    expect(branched.value).toMatchObject({ sequences: [2] });
    expect(actor.snapshot(authority)?.transcript.anchors.map((entry) => entry.entryId)).toEqual([
      "user-1",
      "branch",
    ]);
    const facts = await actor.storage!.read(
      {
        type: "session.transcript.messageFacts",
        input: {
          scope: { agentId: "main", storePath: path, sessionKey, sessionId },
          idempotencyKeys: ["first", "branch"],
          activeBranchOnly: true,
        },
      },
      authority,
    );
    expect([...facts.facts.existingIdempotencyKeys]).toEqual(["branch"]);
    const before = actor.snapshot(authority);
    expect(
      await append(
        turn(
          [
            { message: firstMessage },
            { message: { role: "assistant", content: "Must roll back" }, eventId: "rollback" },
          ],
          { atomicGroup: true },
        ),
      ),
    ).toMatchObject({ kind: "rolled-back" });
    expect(actor.snapshot(authority)).toEqual(before);
  });

  it("reloads a bounded admitted view with hidden ancestry and the retained reset boundary", async () => {
    const { actor, metadata, write } = await fixture();
    committed(
      await actor.appendTranscriptEvent(
        {
          commandId: "reset",
          phaseId: "turn",
          sessionId,
          lifecycleRevision: null,
          eventJson: JSON.stringify({
            type: "reset",
            id: "reset",
            parentId: "user-1",
            timestamp: "1970-01-01T00:00:00.002Z",
            reason: "new",
            firstKeptEntryId: "user-1",
          }),
        },
        authority,
      ),
    );
    const latest = await write([
      { message: { role: "user", content: "Second user", timestamp: 3 }, eventId: "user-2" },
      {
        message: {
          role: "custom",
          customType: "display",
          content: "x".repeat(20_000),
          display: true,
          excludeFromContext: true,
        },
        eventId: "display",
      },
    ]);
    const user = latest.receipt.transcript.appendedMessages[0]?.anchor;
    assert(user, "Expected admitted user anchor");
    const result = committed(
      await metadata("bounded", {
        ...messageInput(
          "final",
          "display",
          JSON.stringify({ role: "assistant", content: "Answer" }),
          true,
          4,
        ),
        view: {
          loadedVersion: { generation: null, rawSeq: null, updatedAt: null },
          limits: { maxBytes: 4096, maxEvents: 2 },
          admission: { ...user, role: "user", logicalTurnId: "turn-2" },
        },
      }),
    );
    const appended = metadataResult(result);
    assert(appended.reload?.ok && appended.reload.value.kind === "bounded");
    const context = appended.reload.value.snapshot;
    expect(context.events).toMatchObject([
      { type: "session" },
      { id: "reset" },
      { id: "user-2" },
      { id: "final" },
    ]);
    expect(context.serializedBytes).toBeLessThan(4096);
    expect(context.parents.get("final")).toBe("display");
    expect(context.opaqueParents.get("display")).toBe("user-2");
    expect(context.firstKeptRanges.get("reset")).toEqual({ startIndex: 1, endIndex: 1 });
    expect(context).toMatchObject({
      boundaryCount: 1,
      activeLeafEntryId: "final",
      truncated: true,
    });
  });
  it.each([
    {
      label:
        "keeps a duplicate ACP repost after a timestamped silence marker out of incognito activity",
      boundary: "silence",
      duplicate: true,
      advances: false,
    },
    {
      label: "keeps a duplicate out of activity after a non-display transcript event",
      boundary: "bookkeeping",
      duplicate: true,
      advances: false,
    },
    {
      label: "counts a distinct repost after a non-display transcript event as activity",
      boundary: "bookkeeping",
      duplicate: false,
      advances: true,
    },
    {
      label: "keeps a duplicate ACP repost out of activity after a saved message-tool mirror",
      boundary: "mirror",
      duplicate: true,
      advances: false,
    },
    {
      label: "counts a distinct ACP repost after a private assistant row as activity",
      boundary: "private-assistant",
      duplicate: false,
      advances: true,
    },
    {
      label: "counts a duplicate ACP repost after a displayed compaction as activity",
      boundary: "compaction",
      duplicate: true,
      advances: true,
    },
    {
      label: "counts a distinct ACP repost after a displayed compaction as activity",
      boundary: "compaction",
      duplicate: false,
      advances: true,
    },
  ] as const)("$label", async ({ boundary, duplicate, advances }) => {
    const { metadata, write } = await fixture();
    const reply = "Report received";
    const post = async (text: string, eventId: string, now: number) => {
      const accepted = await write(
        {
          message: {
            role: "assistant",
            provider: "openclaw",
            model: "gateway-injected",
            content: [{ type: "text", text }],
            timestamp: now,
          },
          eventId,
          now,
        },
        { touchSessionEntry: true },
      );
      return accepted.receipt.postimage.entry;
    };
    await write({
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "acp-runtime",
        content: [{ type: "text", text: reply }],
        timestamp: 2,
      },
      eventId: "acp-reply",
      now: 2,
    });
    if (boundary === "private-assistant" || boundary === "mirror") {
      await write({
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Previous assistant row" }],
          stopReason: "stop",
          ...(boundary === "mirror"
            ? { openclawMessageToolMirror: { toolName: "message", toolCallId: "saved-call" } }
            : { display: false }),
        },
        eventId: "acp-hidden-assistant",
        now: 3,
      });
    }
    if (boundary === "bookkeeping") {
      committed(
        await metadata("bookkeeping", {
          event: JSON.stringify({
            type: "model_change",
            id: "acp-bookkeeping",
            parentId: "acp-reply",
            timestamp: new Date(3).toISOString(),
            provider: "synthetic",
            modelId: "synthetic-model",
          }),
        }),
      );
    }
    if (boundary === "compaction") {
      committed(
        await metadata("compaction", {
          event: JSON.stringify({
            type: "compaction",
            id: "acp-compaction",
            parentId: "acp-reply",
            timestamp: new Date(3).toISOString(),
            summary: "Compacted earlier turns.",
            firstKeptEntryId: "acp-reply",
            tokensBefore: 1200,
          }),
        }),
      );
    }
    if (boundary === "silence") {
      await post("[Tue 2026-12-15 10:00 UTC] NO_REPLY", "acp-silence", 3);
    }
    const entry = await post(duplicate ? reply : "Report received again", "acp-repost", 4);
    if (advances) {
      expect(entry.lastActivityAt).toBeGreaterThan(0);
    } else {
      expect(entry.lastActivityAt).toBeUndefined();
    }
  });
});
