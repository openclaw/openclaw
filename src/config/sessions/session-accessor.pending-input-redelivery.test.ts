import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { formatAudioTranscriptForDisplay } from "../../../packages/media-understanding-common/src/format.js";
import { withinTest } from "../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import { resolveMediaFactLocalRef } from "../../agents/embedded-agent-runner/run/images.media-refs.js";
import { executeAgentTurn } from "../../auto-reply/reply/agent-runner-execution.js";
import { createFollowupRunner } from "../../auto-reply/reply/followup-runner.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { createCollectUserTurnTranscriptRecorder } from "../../auto-reply/reply/queue/envelope.js";
import type { InternalFollowupRun } from "../../auto-reply/reply/queue/types.js";
import { buildChannelSourceTurnId } from "../../auto-reply/reply/source-turn-id.js";
import { stageSandboxMedia } from "../../auto-reply/reply/stage-sandbox-media.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { readChatPendingInputs } from "../../gateway/server-methods/chat-pending-inputs.js";
import { identifyInboundMedia } from "../../media/inbound-media-identity.js";
import { readPersistedMediaFacts, type MediaFact } from "../../media/media-facts.js";
import { resolveInboundMediaReference } from "../../media/media-reference.js";
import { getMediaDir } from "../../media/store-path.js";
import { saveMediaBuffer } from "../../media/store.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { formatAudioTranscriptForAgent } from "../../shared/audio-transcript.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { sourceTurnMediaRequestHash } from "./session-accessor.pending-input-request.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { parseSessionPendingInputMessage } from "./session-pending-input-value.js";
import { useTempSessionsFixture } from "./test-helpers.js";

// mock-isolation: Record the prompts handed to the model with real queue and input custody, without loading model execution.
vi.mock("../../auto-reply/reply/agent-runner-execution.js", () => ({ executeAgentTurn: vi.fn() }));

const transcriptFault = useSqliteWorkerFault([
  {
    name: "reject_transcript_append",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER reject_transcript_append BEFORE INSERT ON main.transcript_events
      BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: transcript_events.seq'); END`,
  },
]);
const fixture = useTempSessionsFixture("pending-input-redelivery-");
const sessionId = "redelivery-session";
let provider: string;
const scope = () => ({
  agentId: "main",
  sessionKey: `agent:main:${provider}:direct:111`,
  sessionId,
  storePath: fixture.storePath(),
});
const storedRow = () =>
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
    .db.prepare(
      "SELECT input_id, run_id, state, consumed_event_id, request_hash, message_json FROM session_pending_inputs",
    )
    .get();
const download = async (bytes = "jpeg", stage = true, workspaceOnly = false) => {
  const saved = await saveMediaBuffer(
    Buffer.from(bytes),
    "image/jpeg",
    "inbound",
    undefined,
    "holiday.jpg",
  );
  const fact = {
    path: saved.path,
    url: saved.path,
    contentType: "image/jpeg",
    fileName: "holiday.jpg",
    sizeBytes: 4,
  };
  const ctx: MsgContext = { Provider: provider, media: [fact] };
  if (stage) {
    await stageSandboxMedia({
      requireWorkspaceOnly: workspaceOnly,
      ctx,
      sessionCtx: ctx,
      cfg: {},
      agentId: "main",
      sessionKey: scope().sessionKey,
      workspaceDir: path.resolve(fixture.sessionsDir(), "../../../workspace"),
    });
    expect(ctx.media?.[0]?.path).not.toBe(saved.path);
  }
  return {
    fact: ctx.media![0]!,
    remove: async () => {
      await unlink(saved.path);
      if (stage) {
        await unlink(ctx.media![0]!.path!);
      }
    },
  };
};

beforeEach(async () => {
  provider = "telegram";
  const stateDir = path.resolve(fixture.sessionsDir(), "../../..");
  vi.stubEnv("OPENCLAW_HOME", stateDir);
  vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "config", "openclaw.json"));
  expect(getMediaDir()).toBe(path.join(stateDir, "config", "media"));
  setRuntimeConfigSnapshot({ session: { store: fixture.storePath() } });
  await upsertSessionEntryCore(scope(), { sessionId, updatedAt: 1 });
});
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

// Mirrors get-reply-run-execute for a durable channel turn; each delivery mints a run.
const attempt = (
  runId: string,
  media?: MediaFact[],
  text = "what is in this photo?",
  reclaimCancelledSourceTurn = true,
  messageId = "42",
  senderId?: string,
) => {
  const recorder = createUserTurnTranscriptRecorder({
    reclaimCancelledSourceTurn,
    target: () => ({
      ...scope(),
      cwd: path.resolve(fixture.sessionsDir(), "../../../workspace"),
      sessionEntry: { sessionId, updatedAt: 1 },
    }),
    input: {
      text,
      ...(senderId ? { sender: { id: senderId } } : {}),
      idempotencyKey: buildChannelSourceTurnId({
        provider,
        conversationId: "111",
        messageId,
      }),
      media,
    },
  });
  return { recorder, stage: () => recorder.stageApproved!({ runId, assertCurrent: () => {} }) };
};
const failFirstAppend = async (
  media?: MediaFact[],
  endCause?: "user-stop",
  reclaim = true,
  text?: string,
) => {
  const original = attempt("ingress-attempt-1", media, text, reclaim);
  expect(await original.stage()).toBe(true);
  transcriptFault.enable();
  const failure = await original.recorder.persistApproved().catch((error: unknown) => error);
  transcriptFault.disable();
  expect(String(failure)).toContain("UNIQUE constraint failed");
  if (endCause) {
    original.recorder.finishPendingInput!("cancelled", endCause);
    await original.recorder.waitForPendingInputSettlement?.();
  } else {
    await settleUserTurnPendingInput(original.recorder, undefined, failure);
  }
  return storedRow();
};
async function failBeforeSourceTracking(facts: MediaFact[], mixed = false) {
  const receipt = await failFirstAppend(facts);
  const message = parseSessionPendingInputMessage(String(receipt?.message_json));
  const meta = message["__openclaw"];
  assert(meta && Array.isArray(meta.media));
  Reflect.deleteProperty(meta, "mediaSourceRecorded");
  const verified = await identifyInboundMedia(
    mixed ? [meta.media[0]] : meta.media,
    path.resolve(fixture.sessionsDir(), "../../../workspace"),
  );
  assert(verified);
  const identities = mixed
    ? [verified.identities[0], { exact: meta.media[1] }]
    : verified.identities;
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
    .db.prepare(
      "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
    )
    .run(
      sourceTurnMediaRequestHash(message, identities),
      JSON.stringify(message),
      String(receipt?.input_id),
    );
}

const answer = async (media?: MediaFact[]) => {
  const redelivery = attempt("ingress-attempt-2", media);
  expect(await redelivery.stage()).toBe(true);
  return redelivery;
};

it.each([
  ["telegram", true],
  ["discord", true],
  ["discord", false],
] as const)(
  "reclaims %s after a SQLite restart with accessible media (staged: %s)",
  async (channel, stage) => {
    provider = channel;
    await upsertSessionEntryCore(scope(), { sessionId, updatedAt: 1 });
    const original = await download("jpeg", stage);
    const quote = { kind: "image" } as const;
    const receipt = await failFirstAppend([original.fact, quote]);
    expect(receipt).toMatchObject({
      state: "cancelled",
      request_hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await original.remove();
    expect(storedRow()).toEqual(receipt);
    const retry = await download("jpeg", stage);
    const media = [retry.fact, quote];
    const redelivery = await answer(media);
    expect(storedRow()).toEqual({ ...receipt, run_id: "ingress-attempt-2", state: "queued" });
    await redelivery.recorder.persistApproved();
    await settleUserTurnPendingInput(redelivery.recorder);
    expect((await listSessionPendingInputs(scope())).items).toEqual([]);
    const duplicate = attempt("ingress-attempt-3", media);
    await duplicate.stage();
    await duplicate.recorder.persistApproved();
    await settleUserTurnPendingInput(duplicate.recorder);
    const events = (await loadTranscriptEvents(scope())).filter(
      (event) => isRecord(event) && event.type === "message",
    );
    expect(events).toMatchObject([
      {
        message: {
          content: "what is in this photo?",
          __openclaw: {
            media: [
              {
                path: retry.fact.path,
                url: retry.fact.url,
                ...(retry.fact.workspaceDir ? { workspaceDir: retry.fact.workspaceDir } : {}),
              },
              quote,
            ],
          },
        },
      },
    ]);
    expect(await readFile(retry.fact.path!, "utf8")).toBe("jpeg");
  },
);

it("rejects changed bytes, order, metadata, quote or caption without modifying the receipt", async () => {
  const quote = { kind: "image" } as const;
  const receipt = await failFirstAppend([
    (await download()).fact,
    (await download("abcd")).fact,
    quote,
  ]);
  const a = (await download()).fact;
  const b = (await download("abcd")).fact;
  for (const [media, text] of [
    [[b, b, quote]],
    [[b, a, quote]],
    [[a, b, quote], "changed"],
    [[a, b]],
    [[a, b, { kind: "video" }]],
    [[{ ...a, fileName: "other.jpg" }, b, quote]],
    [[{ ...a, contentType: "image/png" }, b, quote]],
    [[{ ...a, url: b.url }, b, quote]],
    [[{ ...a, path: b.path }, b, quote]],
  ] as const) {
    await expect(attempt("ingress-attempt-2", [...media], text).stage()).rejects.toThrow(
      "idempotency key conflicts",
    );
    expect(storedRow()).toEqual(receipt);
  }
  const retry = await answer([a, b, quote]);
  await retry.recorder.persistApproved();
  await settleUserTurnPendingInput(retry.recorder);
});

const voice = async (bytes = "OggS") => {
  const saved = await saveMediaBuffer(Buffer.from(bytes), "audio/ogg", "inbound");
  return {
    path: saved.path,
    url: saved.path,
    kind: "audio",
    contentType: "audio/ogg",
    transcribed: true,
  } as const;
};

it("keeps the accepted voice transcript when redelivery transcribes the same audio differently", async () => {
  const original = await voice();
  const first = "Transcript:\nCheck the booking\nfor tomorrow";
  const changed = "Transcript:\nCheck the booking.";
  const receipt = await failFirstAppend([original], undefined, true, first);
  await unlink(original.path);
  const fresh = await voice();
  const restore = vi.fn();
  const voiceRedelivery = { transcript: "Check the booking.", restore };
  const stageVoice = (runId: string, media: MediaFact, text = changed, senderId?: string) => {
    const { recorder } = attempt(runId, [media], text, true, "42", senderId);
    return recorder.stageApproved!({ runId, assertCurrent: () => {}, voiceRedelivery });
  };
  await expect(stageVoice("other-audio", await voice("abcd"))).rejects.toThrow(
    "idempotency key conflicts",
  );
  await expect(stageVoice("caption", fresh, changed + "\n\nTyped caption")).rejects.toThrow(
    "idempotency key conflicts",
  );
  await expect(attempt("unmarked", [fresh], changed).stage()).rejects.toThrow(
    "idempotency key conflicts",
  );
  await expect(stageVoice("metadata", { ...fresh, fileName: "changed.ogg" })).rejects.toThrow(
    "idempotency key conflicts",
  );
  await expect(stageVoice("different-sender", fresh, changed, "another-sender")).rejects.toThrow(
    "idempotency key conflicts",
  );
  expect(restore).not.toHaveBeenCalled();
  expect(storedRow()).toEqual(receipt);
  const retry = attempt("retry", [fresh], changed);
  expect(
    await retry.recorder.stageApproved!({
      runId: "retry",
      assertCurrent: () => {},
      voiceRedelivery,
    }),
  ).toBe(true);
  expect(restore).toHaveBeenCalledExactlyOnceWith("Check the booking\nfor tomorrow");
  await retry.recorder.persistApproved();
  await settleUserTurnPendingInput(retry.recorder);
  const events = (await loadTranscriptEvents(scope())).filter(
    (event) => isRecord(event) && event.type === "message",
  );
  expect(events).toMatchObject([
    { message: { content: first, __openclaw: { media: [{ path: fresh.path }] } } },
  ]);
});

it.each([
  ["a typed caption", "Transcript:\nCheck it\n\nTyped caption", undefined],
  ["an explicit stop", "Transcript:\nCheck it", "user-stop"],
] as const)("does not restore a voice transcript after %s", async (_label, text, endCause) => {
  const media = [await voice()];
  const receipt = await failFirstAppend(media, endCause, true, text);
  const retry = attempt("retry", media, "Transcript:\nCheck it.");
  const restore = vi.fn();
  await expect(
    retry.recorder.stageApproved!({
      runId: "retry",
      assertCurrent: () => {},
      voiceRedelivery: { transcript: "Check it.", restore },
    }),
  ).rejects.toThrow("idempotency key conflicts");
  expect(restore).not.toHaveBeenCalled();
  expect(storedRow()).toEqual(receipt);
});

it("never reopens a stopped media source turn", async () => {
  const receipt = await failFirstAppend([(await download()).fact], "user-stop");
  await expect(attempt("ingress-attempt-2", [(await download()).fact]).stage()).rejects.toThrow(
    "idempotency key conflicts",
  );
  expect(storedRow()).toEqual(receipt);
});

it("keeps legacy path-hashed receipts exact-only", async () => {
  const original = await download();
  const receipt = await failFirstAppend([original.fact], undefined, false);
  await expect(attempt("new", [(await download()).fact]).stage()).rejects.toThrow(
    "idempotency key conflicts",
  );
  expect(storedRow()).toEqual(receipt);
  const replay = await answer([original.fact]);
  await replay.recorder.persistApproved();
  await settleUserTurnPendingInput(replay.recorder);
});

it("refuses replaced bytes even at the accepted path", async () => {
  const original = await download("jpeg", false);
  const receipt = await failFirstAppend([original.fact]);
  await writeFile(original.fact.path!, "abcd");
  await expect(attempt("new", [original.fact]).stage()).rejects.toThrow(
    "idempotency key conflicts",
  );
  expect(storedRow()).toEqual(receipt);
});

it("removes the old staging root when a verified retry uses the inbound file", async () => {
  await failFirstAppend([(await download()).fact]);
  const retry: MediaFact = { ...(await download("jpeg", false)).fact, kind: "image" };
  const redelivery = await answer([retry]);
  const result = await redelivery.recorder.persistApproved();
  expect(result).toMatchObject({ message: { __openclaw: { media: [retry] } } });
  expect(result?.message?.["__openclaw"]?.media).not.toHaveProperty("0.workspaceDir");
  await settleUserTurnPendingInput(redelivery.recorder);
});

it("keeps pre-upgrade workspace-staged receipt hashes valid", async () => {
  const original = await download("jpeg", true, true);
  const receipt = await failFirstAppend([original.fact]);
  const message = parseSessionPendingInputMessage(String(receipt?.message_json));
  const media = message["__openclaw"]?.media;
  assert(Array.isArray(media) && isRecord(media[0]));
  const { path: _path, url: _url, ...metadata } = media[0];
  expect(receipt?.request_hash).toBe(
    sourceTurnMediaRequestHash(message, [{ metadata, sha256: sha256Hex("jpeg") }]),
  );
  await original.remove();
  const retry = await answer([(await download("jpeg", true, true)).fact]);
  await retry.recorder.persistApproved();
  await settleUserTurnPendingInput(retry.recorder);
});

it.each(["none", "direct", "staged", "both"])(
  "keeps the pre-upgrade mixed digest and exact-media receipt valid (quote: %s)",
  async (quoted) => {
    const direct = await download("abcd", false);
    const staged = await download();
    await failBeforeSourceTracking([direct.fact, staged.fact], true);
    const legacyReceipt = storedRow();
    const retryFacts = (second: MediaFact) =>
      [direct.fact, second].map((fact, index) =>
        quoted === "both" || quoted === (index ? "staged" : "direct")
          ? Object.assign({}, fact, { source: "quote" as const })
          : fact,
      );
    await expect(
      attempt("replacement-path", retryFacts((await download()).fact)).stage(),
    ).rejects.toThrow("idempotency key conflicts");
    expect(storedRow()).toEqual(legacyReceipt);
    const facts = retryFacts(staged.fact);
    const retry = await answer(facts);
    const restored = (await retry.recorder.resolveMessage())?.["__openclaw"]?.media;
    assert(Array.isArray(restored));
    expect(restored.map((fact) => fact.source)).toEqual(facts.map((fact) => fact.source));
    expect(storedRow()).toEqual({ ...legacyReceipt, run_id: "ingress-attempt-2", state: "queued" });
    await retry.recorder.persistApproved();
    await settleUserTurnPendingInput(retry.recorder);
  },
);

it("does not reclaim media consumed by a collected turn", async () => {
  const original = await download();
  const first = attempt("source", [original.fact]);
  expect(await first.stage()).toBe(true);
  const aggregate = createUserTurnTranscriptRecorder({
    target: { ...scope(), sessionEntry: undefined },
    input: { text: "collected", idempotencyKey: "aggregate:user" },
    pendingInputSources: [first.recorder],
  });
  await aggregate.persistApproved();
  await settleUserTurnPendingInput(aggregate);
  const receipt = storedRow();
  expect(receipt).toMatchObject({ consumed_event_id: expect.any(String) });
  await expect(attempt("new", [(await download()).fact]).stage()).rejects.toThrow(
    "idempotency key conflicts",
  );
  expect(storedRow()).toEqual(receipt);
});

it("shows verified fresh locations while the retry is waiting in chat history", async () => {
  const original = await download();
  const receipt = await failFirstAppend([original.fact]);
  await original.remove();
  const retry = await download();
  const pending = await answer([retry.fact]);
  try {
    const page = await readChatPendingInputs(scope(), { limit: 10, maxChars: 10000 });
    expect(JSON.stringify(page.items)).not.toContain(retry.fact.path);
    expect(page.items).toMatchObject([
      {
        state: "queued",
        message: { __openclaw: { media: [{ url: retry.fact.url }] } },
      },
    ]);
    expect(storedRow()).toEqual({ ...receipt, run_id: "ingress-attempt-2", state: "queued" });
  } finally {
    await pending.recorder.persistApproved();
    await settleUserTurnPendingInput(pending.recorder);
  }
});

it("collects a reclaimed first photo and a second queued attachment in source order", async () => {
  const original = await download();
  await failFirstAppend([original.fact]);
  await original.remove();
  const first = await download();
  const second = await download("abcd");
  const a = await answer([first.fact]);
  const b = attempt("second", [second.fact], "next", true, "43");
  expect(await b.stage()).toBe(true);
  const aggregate = createCollectUserTurnTranscriptRecorder(
    [a, b].map(({ recorder }, index) =>
      createQueueTestRun(
        { prompt: "photo", messageId: String(42 + index), userTurnTranscriptRecorder: recorder },
        {
          agentId: "main",
          sessionId,
          sessionKey: scope().sessionKey,
          config: { session: { store: fixture.storePath() } },
        },
      ),
    ),
  )!;
  try {
    const result = await aggregate.persistApproved();
    assert(result);
    expect(result).toMatchObject({
      appended: true,
      message: {
        __openclaw: {
          media: [
            { path: first.fact.path, url: first.fact.url },
            { path: second.fact.path, url: second.fact.url },
          ],
        },
      },
    });
    expect((await listSessionPendingInputs(scope())).items).toEqual([]);
    await unlink(first.fact.path!);
    const fact = readPersistedMediaFacts(result.message)?.[0];
    assert(fact);
    const replay = resolveMediaFactLocalRef(fact);
    assert(
      replay?.type === "media-uri",
      "collected history must retain its managed media reference",
    );
    const source = await resolveInboundMediaReference(replay.resolved);
    assert(source);
    expect(await readFile(source.physicalPath, "utf8")).toBe("jpeg");
  } finally {
    await settleUserTurnPendingInput(aggregate);
  }
});

it("rejects changing a current direct image to a quote before receipt retirement", async () => {
  const original = await download();
  await failFirstAppend([original.fact]);
  const before = storedRow();
  await expect(
    attempt("changed-source", [{ ...original.fact, source: "quote" }]).stage(),
  ).rejects.toThrow("idempotency key conflicts");
  expect(storedRow()).toEqual(before);
});

it("reclaims a restaged attachment from before quote provenance and keeps it quoted", async () => {
  const original = await download();
  await failBeforeSourceTracking([original.fact]);
  await original.remove();
  const retry = await download();
  const redelivery = await answer([{ ...retry.fact, source: "quote" }]);
  expect((await redelivery.recorder.resolveMessage())?.["__openclaw"]?.media).toMatchObject([
    { source: "quote" },
  ]);
});
it("does not make an accepted quote direct on redelivery", async () => {
  const original = await download();
  await failFirstAppend([{ ...original.fact, source: "quote" }]);
  await original.remove();
  const retry = await download();
  await expect(attempt("ingress-attempt-2", [retry.fact]).stage()).rejects.toThrow(/conflict/);
});

it.each([false, true])(
  "reclaims a video receipt without mediaSourceRecorded (quoted: %s)",
  async (quoted) => {
    const file = await download("abcd", false);
    const video = {
      ...file.fact,
      contentType: "video/mp4",
      kind: "video" as const,
      fileName: "sample.mp4",
    };
    const receipt = await failFirstAppend([video]);
    const message = parseSessionPendingInputMessage(String(receipt?.message_json));
    const meta = message["__openclaw"];
    assert(meta && Array.isArray(meta.media));
    expect(Reflect.get(meta, "mediaSourceRecorded")).toBe(true);
    Reflect.deleteProperty(meta, "mediaSourceRecorded");
    const verified = await identifyInboundMedia(meta.media);
    assert(verified);
    const legacy = sourceTurnMediaRequestHash(message, verified.identities);
    openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
      .db.prepare(
        "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
      )
      .run(legacy, JSON.stringify(message), String(receipt?.input_id));
    const retry = await answer([quoted ? { ...video, source: "quote" } : video]);
    const restored = (await retry.recorder.resolveMessage())?.["__openclaw"];
    expect(restored?.mediaSourceRecorded).toBeUndefined();
    expect(restored?.media).toMatchObject([quoted ? { source: "quote" } : { kind: "video" }]);
    await retry.recorder.persistApproved();
    await settleUserTurnPendingInput(retry.recorder);
  },
);

it.each([false, true])(
  "preserves exact video URLs across legacy redelivery (mixed: %s)",
  async (mixed) => {
    const files = mixed ? [(await download("abcd", false)).fact] : [];
    const video = {
      url: "https://example.invalid/old.mp4",
      kind: "video" as const,
      contentType: "video/mp4",
    };
    const receipt = await failFirstAppend([...files, video]);
    const message = parseSessionPendingInputMessage(String(receipt?.message_json));
    const meta = message["__openclaw"];
    assert(meta && Array.isArray(meta.media));
    expect(meta.mediaSourceRecorded).toBe(true);
    delete meta.mediaSourceRecorded;
    const verified = await identifyInboundMedia(meta.media);
    expect(Boolean(verified)).toBe(mixed);
    const legacy = sourceTurnMediaRequestHash(message, verified?.identities ?? meta.media);
    openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
      .db.prepare(
        "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
      )
      .run(legacy, JSON.stringify(message), String(receipt?.input_id));
    const quoted = { ...video, source: "quote" as const };
    await expect(
      attempt("changed", [
        ...files,
        { ...quoted, url: "https://example.invalid/other.mp4" },
      ]).stage(),
    ).rejects.toThrow("idempotency key conflicts");
    const retry = await answer([...files, quoted]);
    const restored = (await retry.recorder.resolveMessage())?.["__openclaw"];
    expect(restored?.mediaSourceRecorded).toBeUndefined();
    expect(restored?.media).toContainEqual(expect.objectContaining(quoted));
    await retry.recorder.persistApproved();
    await settleUserTurnPendingInput(retry.recorder);
  },
);

const clip = async () => ({
  ...(await download("abcd", false)).fact,
  contentType: "video/mp4",
  kind: "video" as const,
  fileName: "sample.mp4",
});
const writeAsReleased = async (media: MediaFact[]) => {
  const row = storedRow();
  const message = parseSessionPendingInputMessage(String(row?.message_json));
  const meta = message["__openclaw"];
  assert(meta && Array.isArray(meta.media));
  Reflect.deleteProperty(meta, "mediaSourceRecorded");
  const verified = await identifyInboundMedia(meta.media);
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
    .db.prepare(
      "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
    )
    .run(
      sourceTurnMediaRequestHash(message, verified?.identities ?? media),
      JSON.stringify(message),
      String(row?.input_id),
    );
};

it("replays an unchanged video already consumed by a collected turn before upgrade", async () => {
  const video = await clip();
  const first = attempt("source", [video]);
  expect(await first.stage()).toBe(true);
  const aggregate = createUserTurnTranscriptRecorder({
    target: { ...scope(), sessionEntry: undefined },
    input: { text: "collected", idempotencyKey: "aggregate:user" },
    pendingInputSources: [first.recorder],
  });
  await aggregate.persistApproved();
  await settleUserTurnPendingInput(aggregate);
  await writeAsReleased([video]);
  const receipt = storedRow();
  await expect(attempt("source", [video]).stage()).resolves.toBeDefined();
  expect(storedRow()).toEqual(receipt);
});

it("replays a reclaimed pre-upgrade quoted video after its receipt is retired", async () => {
  const video = await clip();
  await failFirstAppend([video]);
  await writeAsReleased([video]);
  const quoted = { ...video, source: "quote" as const };
  const retry = await answer([quoted]);
  await retry.recorder.persistApproved();
  await settleUserTurnPendingInput(retry.recorder);
  expect((await listSessionPendingInputs(scope())).items).toEqual([]);
  const again = attempt("ingress-attempt-3", [quoted]);
  await again.stage();
  await again.recorder.persistApproved();
  await settleUserTurnPendingInput(again.recorder);
});

it("restores the original transcript from a released receipt without source metadata", async () => {
  const original = await voice();
  const first = "Transcript:\nCheck the booking";
  const row = await failFirstAppend([original], undefined, true, first);
  const old = parseSessionPendingInputMessage(String(row?.message_json));
  const meta = old["__openclaw"];
  assert(meta && Array.isArray(meta.media));
  Reflect.deleteProperty(meta, "mediaSourceRecorded");
  const verified = await identifyInboundMedia(meta.media);
  assert(verified);
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
    .db.prepare(
      "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
    )
    .run(
      sourceTurnMediaRequestHash(old, verified.identities),
      JSON.stringify(old),
      String(row?.input_id),
    );
  const before = storedRow();
  await unlink(original.path);
  const restore = vi.fn();
  const changed = "Check the booking.";
  const retry = (runId: string, fact: MediaFact) =>
    attempt(runId, [fact], `Transcript:\n${changed}`).recorder.stageApproved!({
      runId,
      assertCurrent() {},
      voiceRedelivery: { transcript: changed, restore },
    });
  await expect(retry("wrong", await voice("xxxx"))).rejects.toThrow("conflicts");
  expect(storedRow()).toEqual(before);
  expect(restore).not.toHaveBeenCalled();
  await expect(retry("retry", await voice())).resolves.toBe(true);
  expect(restore).toHaveBeenCalledExactlyOnceWith("Check the booking");
});
it("does not promote a legacy pending video on a direct upload retry", async () => {
  const file = await download("abcd", false);
  const video = {
    ...file.fact,
    kind: "video" as const,
    contentType: "video/mp4",
    fileName: "sample.mp4",
  };
  await failBeforeSourceTracking([video]);
  const retry = await answer([{ ...video, directUpload: true }]);
  const restored = (await retry.recorder.resolveMessage())?.["__openclaw"];
  expect(restored?.mediaSourceRecorded).toBeUndefined();
  expect(restored?.media).toMatchObject([{ kind: "video" }]);
  expect(JSON.stringify(restored)).not.toContain("directUpload");
  await retry.recorder.persistApproved();
  await settleUserTurnPendingInput(retry.recorder);
});

it.each(
  ["current", "legacy-image", "legacy-video"].flatMap((format) =>
    ["unchanged", "replaced bytes", "different path"].map((variant) => ({ format, variant })),
  ),
)(
  "rechecks a reclaimed attachment when queued work resumes: $format $variant",
  async ({ format, variant }) => {
    const original = await download();
    const wrap = (fact: MediaFact) =>
      format === "legacy-video"
        ? { ...fact, kind: "video" as const, contentType: "video/mp4", fileName: "sample.mp4" }
        : fact;
    if (format === "current") {
      await failFirstAppend([original.fact]);
    } else {
      await failBeforeSourceTracking([wrap(original.fact)]);
    }
    const accepted = storedRow();
    await original.remove();
    const retry = await download();
    const { recorder } = await answer([
      format === "legacy-video" ? { ...wrap(retry.fact), directUpload: true } : retry.fact,
    ]);
    const message = recorder.getPendingInputMessage!()!;
    expect(message["__openclaw"]?.media).toMatchObject([{ path: retry.fact.path }]);
    if (format !== "current") {
      expect(message["__openclaw"]?.mediaSourceRecorded).toBeUndefined();
      expect(JSON.stringify(message)).not.toContain("directUpload");
    }
    recorder.relinquishPendingInput!();
    await recorder.waitForPendingInputSettlement!();
    const queued = { ...accepted, run_id: "ingress-attempt-2", state: "queued" };
    expect(storedRow()).toEqual(queued);
    if (variant === "replaced bytes") {
      await writeFile(retry.fact.path!, "abcd");
    } else if (variant === "different path") {
      const media = message["__openclaw"]?.media;
      assert(Array.isArray(media) && isRecord(media[0]));
      const other = await download();
      Object.assign(media[0], {
        path: other.fact.path,
        url: other.fact.url,
        workspaceDir: other.fact.workspaceDir,
      });
    }
    const resume = recorder.stageApproved!({
      runId: "new-queue-operation",
      assertCurrent: () => {},
    });
    if (variant !== "unchanged") {
      await expect(resume).rejects.toThrow("idempotency key conflicts");
      expect(storedRow()).toEqual(queued);
      return;
    }
    expect(await resume).toBe(true);
    expect(storedRow()).toEqual(queued);
    try {
      const result = await recorder.persistApproved();
      expect(result).toMatchObject({
        appended: true,
        message: {
          __openclaw: {
            media: [
              { path: retry.fact.path, url: retry.fact.url, workspaceDir: retry.fact.workspaceDir },
            ],
          },
        },
      });
      expect(await readFile(retry.fact.path!, "utf8")).toBe("jpeg");
    } finally {
      await settleUserTurnPendingInput(recorder);
    }
  },
);

it("sends and saves the accepted voice wording when a restart interrupts its redelivery", async ({
  signal,
}) => {
  const accepted = "Check the booking";
  const redelivered = "Cancel the booking";
  const original = await voice();
  await failFirstAppend(
    [original],
    undefined,
    true,
    formatAudioTranscriptForDisplay({ transcript: accepted }),
  );
  await unlink(original.path);
  const fresh = await voice();
  const transcriptPrompt = formatAudioTranscriptForDisplay({ transcript: redelivered });
  const { recorder } = attempt("retry", [fresh], transcriptPrompt);
  const { sessionKey, storePath } = scope();
  const queued: InternalFollowupRun = createQueueTestRun(
    {
      prompt: formatAudioTranscriptForAgent(redelivered),
      transcriptPrompt,
      messageId: "42",
      userTurnTranscriptRecorder: recorder,
    },
    { agentId: "main", sessionKey, sessionId, config: { session: { store: storePath } } },
  );
  queued.voiceTranscript = redelivered;
  const stage = recorder.stageApproved!;
  const stageApproved = vi.spyOn(recorder, "stageApproved").mockImplementationOnce(async (opts) => {
    const staged = await stage(opts);
    getSessionControllerOperation(sessionKey)!.abortForRestart();
    return staged;
  });
  vi.mocked(executeAgentTurn).mockImplementationOnce(async ({ followupRun }) => {
    await followupRun.userTurnTranscriptRecorder!.persistApproved();
    return { runId: "resumed", outcome: { kind: "rejected", payload: { text: "done" } } };
  });
  enqueueFollowupRun(
    sessionKey,
    queued,
    { mode: "followup", debounceMs: 0 },
    "none",
    createFollowupRunner({ storePath, sessionKey, typingMode: "never", defaultModel: "gpt-test" }),
  );
  await withinTest(queued.controllerInput!.settlement.promise, signal);
  expect(stageApproved).toHaveBeenCalledTimes(2);
  expect(executeAgentTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      commandBody: formatAudioTranscriptForAgent(accepted),
      transcriptCommandBody: formatAudioTranscriptForDisplay({ transcript: accepted }),
    }),
  );
  const events = (await loadTranscriptEvents(scope())).filter(
    (event) => isRecord(event) && event.type === "message",
  );
  expect(events).toMatchObject([
    {
      message: {
        content: formatAudioTranscriptForDisplay({ transcript: accepted }),
        __openclaw: { media: [{ path: fresh.path }] },
      },
    },
  ]);
});
it.each(["direct", "quote", "video"])(
  "keeps pre-upgrade exact paths binding on verified retry: %s",
  async (kind) => {
    const original = await download();
    const media = (fact: MediaFact) =>
      kind === "video"
        ? { ...fact, kind: "video" as const, contentType: "video/mp4", fileName: "clip.mp4" }
        : fact;
    const receipt = await failFirstAppend([media(original.fact)], undefined, false);
    const message = parseSessionPendingInputMessage(String(receipt?.message_json));
    const meta = message["__openclaw"];
    assert(meta && Array.isArray(meta.media));
    Reflect.deleteProperty(meta, "mediaSourceRecorded");
    openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
      .db.prepare(
        "UPDATE session_pending_inputs SET request_hash = ?, message_json = ? WHERE input_id = ?",
      )
      .run(
        sourceTurnMediaRequestHash(message, meta.media),
        JSON.stringify(message),
        String(receipt?.input_id),
      );
    const before = storedRow();
    const retry = (fact: MediaFact) => ({
      ...media(fact),
      ...(kind === "quote"
        ? { source: "quote" as const }
        : kind === "video"
          ? { directUpload: true as const }
          : {}),
    });
    await expect(
      attempt("different-path", [retry((await download()).fact)]).stage(),
    ).rejects.toThrow("idempotency key conflicts");
    expect(storedRow()).toEqual(before);
    const delivered = await answer([retry(original.fact)]);
    const restored = (await delivered.recorder.resolveMessage())?.["__openclaw"];
    expect(restored?.mediaSourceRecorded).toBeUndefined();
    expect(JSON.stringify(restored)).not.toContain("directUpload");
    if (kind === "quote") {
      expect(restored?.media).toMatchObject([{ source: "quote" }]);
    }
    await delivered.recorder.persistApproved();
    await settleUserTurnPendingInput(delivered.recorder);
  },
);

it.each(["digest", "exact"] as const)(
  "resumes a reclaimed legacy quote without granting access: %s",
  async (format) => {
    const original = await download();
    const wrap = (fact: MediaFact) => ({
      ...fact,
      kind: "video" as const,
      contentType: "video/mp4",
      fileName: "sample.mp4",
    });
    await failBeforeSourceTracking([wrap(original.fact)]);
    let fresh = original;
    if (format === "exact") {
      const row = storedRow();
      const message = parseSessionPendingInputMessage(String(row?.message_json));
      const media = message["__openclaw"]?.media;
      assert(Array.isArray(media));
      openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())))
        .db.prepare("UPDATE session_pending_inputs SET request_hash = ? WHERE input_id = ?")
        .run(sourceTurnMediaRequestHash(message, media), String(row?.input_id));
      await expect(
        attempt("other", [{ ...wrap((await download()).fact), source: "quote" }]).stage(),
      ).rejects.toThrow("idempotency key conflicts");
    } else {
      await original.remove();
      fresh = await download();
    }
    const { recorder } = await answer([{ ...wrap(fresh.fact), source: "quote" }]);
    const accepted = recorder.getPendingInputMessage!()!;
    expect(accepted["__openclaw"]?.media).toMatchObject([
      { path: fresh.fact.path, source: "quote" },
    ]);
    recorder.relinquishPendingInput!();
    await recorder.waitForPendingInputSettlement!();
    const queued = storedRow();
    expect(queued?.state).toBe("queued");
    expect(await recorder.stageApproved!({ runId: "resume", assertCurrent() {} })).toBe(true);
    expect(storedRow()).toEqual(queued);
    try {
      const result = await recorder.persistApproved();
      expect(result).toMatchObject({
        appended: true,
        message: { __openclaw: { media: [{ path: fresh.fact.path, source: "quote" }] } },
      });
      expect(JSON.stringify(result?.message)).not.toContain("directUpload");
    } finally {
      await settleUserTurnPendingInput(recorder);
    }
  },
);
it("keeps ordinary photo receipts readable after rollback", async () => {
  const original = await download("jpeg", true, true);
  const receipt = await failFirstAppend([original.fact]);
  const message = parseSessionPendingInputMessage(String(receipt?.message_json));
  const meta = message["__openclaw"];
  assert(meta && Array.isArray(meta.media) && isRecord(meta.media[0]));
  const { path: _path, url: _url, ...metadata } = meta.media[0];
  expect(Reflect.get(meta, "mediaSourceRecorded")).toBe(true);
  Reflect.deleteProperty(meta, "mediaSourceRecorded");
  expect(receipt?.request_hash).toBe(
    sourceTurnMediaRequestHash(message, [{ metadata, sha256: sha256Hex("jpeg") }]),
  );
});
it.each([true, false])(
  "keeps marked media readable after rollback (quoted: %s)",
  async (quoted) => {
    const file = await download("abcd", false);
    const fact = {
      ...file.fact,
      kind: "video" as const,
      contentType: "video/mp4",
      fileName: "sample.mp4",
    };
    const receipt = await failFirstAppend([
      quoted ? { ...fact, source: "quote" as const } : { ...fact, directUpload: true },
    ]);
    const message = parseSessionPendingInputMessage(String(receipt?.message_json));
    const meta = message["__openclaw"];
    assert(meta && Array.isArray(meta.media) && isRecord(meta.media[0]));
    const entry = meta.media[0];
    expect(quoted ? entry.source : entry.directUpload).toBe(quoted ? "quote" : true);
    Reflect.deleteProperty(meta, "mediaSourceRecorded");
    Reflect.deleteProperty(entry, "source");
    Reflect.deleteProperty(entry, "directUpload");
    const verified = await identifyInboundMedia(
      meta.media,
      path.resolve(fixture.sessionsDir(), "../../../workspace"),
    );
    assert(verified);
    expect(receipt?.request_hash).toBe(sourceTurnMediaRequestHash(message, verified.identities));
    await expect(
      attempt("changed-source", [
        quoted ? { ...fact, directUpload: true } : { ...fact, source: "quote" as const },
      ]).stage(),
    ).rejects.toThrow(/conflict/);
  },
);
