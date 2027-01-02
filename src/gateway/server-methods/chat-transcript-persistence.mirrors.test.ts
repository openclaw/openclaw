import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  readSessionTranscriptWatermark,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { SessionLifecycleRevisionExpectation } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import { historyLane } from "../../config/sessions/session-transcript-worker-resources.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "../chat-display-projection.js";
import { createGatewayMetadataCloseFixture } from "../server-close.metadata.test-support.js";
import { buildAssistantReplyContent } from "./chat-assistant-content.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import {
  buildAssistantDisplayRewrite,
  enrichAssistantTranscriptMediaForRun,
  rewriteAssistantTranscriptMessageByIdempotencyKey as rewriteByKey,
  rewriteAssistantTranscriptMessageByTurnIndexAndMedia as rewriteByTurn,
  rewriteSourceReplyTranscriptMirrors as rewriteMirrors,
} from "./chat-transcript-persistence.js";

const mediaUrl = "https://example.com/mirror.png";
const correctedText = "Corrected delivery.";
const content = [{ type: "text", text: correctedText }];
const mirror = {
  idempotencyKey: "delivery-key",
  metadata: { sessionKey: "agent:main:mirrors", text: "Original delivery." },
};
const request = {
  ...mirror,
  state: {
    broadcastContent: content,
    persistedContent: content,
    hasManagedOutgoingContent: false,
    backedManagedOutgoingContent: false,
  },
};

function withFixture<T>(
  run: (fixture: Awaited<ReturnType<typeof seed>>, value: T) => Promise<void>,
) {
  return (value: T) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
      setRuntimeConfigSnapshot({});
      await run(await seed(env), value);
    });
}

async function seed(env: NodeJS.ProcessEnv) {
  const identity = {
    agentId: "main",
    sessionId: "mirror-session",
    sessionKey: "agent:main:mirrors",
    env,
  };
  await replaceSessionEntry(identity, { sessionId: identity.sessionId, updatedAt: 1 });
  const scope = { ...identity, storePath: openOpenClawAgentDatabase(identity).path };
  const append = (eventId: string, message: Record<string, unknown>) =>
    expect(appendTranscriptMessageSync(scope, { eventId, message })).toMatchObject({ ok: true });
  for (const eventId of ["earlier", "selected"]) {
    append(eventId, {
      role: "assistant",
      provider: "openclaw",
      model: "delivery-mirror",
      idempotencyKey: eventId === "selected" ? mirror.idempotencyKey : "other-delivery-key",
      content: [{ type: "text", text: `Original delivery.\nMEDIA:${mediaUrl}` }],
    });
  }
  const snapshot = () => loadTranscriptEventsSync(scope);
  const initialGeneration = readSessionTranscriptWatermark(scope).generation;
  const keyed = (replacement = content) =>
    rewriteByKey({ scope, content: replacement, idempotencyKey: " delivery-key " });
  const source = () => rewriteMirrors({ scope, candidates: [mirror], requests: [request] });
  const indexed = (overrides: Partial<Parameters<typeof rewriteByTurn>[0]> = {}) =>
    rewriteByTurn({
      scope,
      content,
      afterSeq: 0,
      assistantMessageIndex: 2,
      expectedGeneration: initialGeneration,
      mediaUrls: [mediaUrl],
      rejectedMediaCount: 0,
      ...overrides,
    });
  return { scope, append, snapshot, keyed, source, indexed };
}

type Events = ReturnType<typeof loadTranscriptEventsSync>;
const unselected = (events: Events) =>
  events.filter((event) => !isRecord(event) || event.id !== "selected");
const selected = (events: Events) =>
  events.find((event) => isRecord(event) && event.id === "selected");
const authoritativeMessage = {
  role: "assistant",
  content: [{ type: "text", text: "New authoritative delivery." }],
};
const correctedMessage = {
  idempotencyKey: "delivery-key",
  openclawDisplayContent: expect.arrayContaining(content),
};
const replaceSelected = (events: Events) =>
  events.map((event) =>
    isRecord(event) && event.id === "selected"
      ? { ...event, message: authoritativeMessage }
      : event,
  );

function contentOnRead(text: string, action: () => void) {
  let prepared = false;
  return {
    content: [
      {
        type: "text",
        get text() {
          if (!prepared) {
            prepared = true;
            action();
          }
          return text;
        },
      },
    ],
  };
}

const text = (value: string, textSignature?: string) => ({
  type: "text",
  text: value,
  ...(textSignature ? { textSignature } : {}),
});

describe("durable transcript mirror corrections", () => {
  const written = text("Written answer.");
  const literal = text("Use the `MEDIA:` marker on a separate line.");
  const commentary = text(
    "An interim update.",
    JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
  );
  const finalSignature = JSON.stringify({ v: 1, id: "answer", phase: "final_answer" });
  const finalDisplay = (value: string) =>
    text(value, JSON.stringify({ v: 1, phase: "final_answer" }));
  const caption = text("Edited display caption.");
  const workspaceFile = "file:///workspace/hello.html";
  const workspaceLink = text("[Page](" + workspaceFile + ")");
  const phasedCaption = text(workspaceLink.text, finalSignature);
  const speechOnlyDisplay = text(
    "[[tts:text]]Different spoken words.[[/tts:text]]",
    finalSignature,
  );
  const emptyFinalBoundary = text("", finalSignature);
  const image = { type: "image", url: "/api/chat/media/outgoing/example/image/full" };
  const audio = { type: "audio", url: "/api/chat/media/outgoing/example/audio/full" };
  const fallback = text("Audio reply");
  const unsupported = { type: "attachment_error", attachment: { code: "unsupported-format" } };
  const linkProjection = readAssistantDisplayContent(
    buildAssistantDisplayRewrite({
      message: {
        role: "assistant",
        content: [commentary, phasedCaption],
        openclawDisplayContent: [commentary, image, phasedCaption],
      },
      displayContent: [unsupported],
      mediaBySource: new Map([
        [normalizeMediaReferenceForComparison(workspaceFile), [unsupported]],
      ]),
    }),
  );
  const progressDirective = text(
    commentary.text + "\nMEDIA:/fixture/private/progress.png",
    commentary.textSignature,
  );
  const firstProgressPart = text(
    commentary.text + "[[tts:text]]Different",
    commentary.textSignature,
  );
  const secondProgressPart = text(" spoken words.[[/tts:text]]", commentary.textSignature);
  const speech = (answer: string, signature?: string) => [
    text(answer + "[[tts:text]]Different", signature),
    text(" spoken words.[[/tts:text]]", signature),
  ];

  it.each<{
    kind: string;
    canonical: Record<string, unknown>[];
    priorDisplay?: Record<string, unknown>[];
    expected: Record<string, unknown>[];
    historyAnswer?: { type: string; text: string };
    progressImage?: true;
    historyBoundary?: true;
    withoutProgress?: true;
  }>([
    {
      kind: "projected plain caption",
      canonical: speech(written.text),
      priorDisplay: [
        {
          type: "input_text",
          text: caption.text + "[[tts:text]]Different spoken words.[[/tts:text]]",
        },
        image,
      ],
      expected: [caption, image],
    },
    {
      kind: "projected workspace link caption and commentary",
      canonical: [commentary, phasedCaption],
      priorDisplay: linkProjection,
      expected: [commentary, image, finalDisplay(workspaceLink.text)],
      historyAnswer: workspaceLink,
    },
    {
      kind: "projected display-only caption and commentary",
      canonical: [commentary, ...speech("", finalSignature)],
      priorDisplay: [
        commentary,
        image,
        text(
          caption.text +
            "\n[[tts:text]]Different spoken words.[[/tts:text]]\nMEDIA:/fixture/private/rendered.wav",
        ),
      ],
      expected: [commentary, image, finalDisplay(caption.text)],
      historyAnswer: caption,
    },
    { kind: "unphased answer", canonical: speech(written.text), expected: [written] },
    {
      kind: "literal media marker",
      canonical: [
        ...speech(literal.text),
        workspaceLink,
        text("MEDIA:/fixture/private/rendered.wav"),
      ],
      expected: [literal],
    },
    { kind: "audio-only", canonical: [], expected: [fallback] },
    {
      kind: "phased native output_text answer",
      canonical: [
        commentary,
        ...speech(written.text, finalSignature).map((block) =>
          Object.assign(block, { type: "output_text" }),
        ),
      ],
      expected: [commentary, finalDisplay(written.text)],
      historyAnswer: written,
    },
    {
      kind: "canonical progress image with a written final",
      canonical: [progressDirective, image, ...speech(written.text, finalSignature)],
      expected: [commentary, image, finalDisplay(written.text)],
      historyAnswer: written,
      progressImage: true,
    },
    {
      kind: "speech-only final",
      canonical: [commentary, ...speech("", finalSignature)],
      expected: [commentary, finalDisplay(fallback.text)],
      historyAnswer: fallback,
    },
    {
      kind: "projected commentary with a written final",
      canonical: [commentary, ...speech(written.text, finalSignature)],
      priorDisplay: [firstProgressPart, image, secondProgressPart],
      expected: [commentary, image, text("", commentary.textSignature), finalDisplay(written.text)],
      historyAnswer: written,
    },
    {
      kind: "projected commentary with a speech-only final",
      canonical: [commentary, ...speech("", finalSignature)],
      priorDisplay: [commentary, image, speechOnlyDisplay],
      expected: [commentary, image, emptyFinalBoundary, finalDisplay(fallback.text)],
      historyAnswer: fallback,
      historyBoundary: true,
    },
    {
      kind: "projected signed speech-only reply without progress",
      canonical: speech("", finalSignature),
      priorDisplay: [speechOnlyDisplay],
      expected: [emptyFinalBoundary, finalDisplay(fallback.text)],
      historyAnswer: fallback,
      historyBoundary: true,
      withoutProgress: true,
    },
    {
      kind: "projected display-only caption beside signed speech without progress",
      canonical: speech("", finalSignature),
      priorDisplay: [speechOnlyDisplay, caption],
      expected: [emptyFinalBoundary, finalDisplay(caption.text)],
      historyAnswer: caption,
      historyBoundary: true,
      withoutProgress: true,
    },
  ])(
    "adds owned speech to $kind without replaying attachments",
    withFixture(
      async (
        fixture,
        {
          canonical,
          priorDisplay,
          expected,
          historyAnswer,
          progressImage,
          historyBoundary,
          withoutProgress,
        },
      ) => {
        const idempotencyKey = "cli-assistant:synthetic-tts-turn";
        fixture.append("tts-owner", {
          role: "assistant",
          idempotencyKey,
          content: canonical,
          ...(priorDisplay ? { openclawDisplayContent: priorDisplay } : {}),
          openclawDelivery: { tts: { tagged: true, text: "Different spoken words." } },
        });
        const before = fixture.snapshot();
        const rewrite = () =>
          rewriteByKey({
            scope: fixture.scope,
            idempotencyKey,
            content: [fallback, audio],
            managedMediaUrls: ["voice.wav"],
            ttsSupplement: true,
          });
        expect(await rewrite()).toEqual({ messageId: "tts-owner" });
        const rewritten = fixture.snapshot();
        expect(await rewrite()).toEqual({ messageId: "tts-owner" });
        expect(fixture.snapshot()).toEqual(rewritten);
        if (historyAnswer) {
          const rpc = historyRpc(await createHistoryReadContext(), fixture.scope.sessionKey);
          const { messages } = historyPayload(await rpc("chat.history"));
          assert.ok(Array.isArray(messages));
          const reply = messages.filter(
            (message) =>
              isRecord(message) &&
              isRecord(message["__openclaw"]) &&
              message["__openclaw"].id === "tts-owner",
          );
          expect(reply).toMatchObject([
            ...(withoutProgress
              ? []
              : [
                  {
                    openclawStreamFallback: {
                      source: "segment",
                      itemId: "progress",
                      replacementText: commentary.text,
                    },
                    content: [
                      text(commentary.text),
                      ...(progressImage || priorDisplay?.includes(image) ? [image] : []),
                    ],
                  },
                ]),
            { content: [...(historyBoundary ? [emptyFinalBoundary] : []), historyAnswer, audio] },
          ]);
        }
        expect(rewritten).toEqual(
          before.map((event) =>
            isRecord(event) && event.id === "tts-owner"
              ? Object.assign({}, event, {
                  message: expect.objectContaining({
                    idempotencyKey,
                    content: canonical,
                    openclawDisplayContent: [...expected, audio],
                    openclawDelivery: {
                      tts: { tagged: true, text: "Different spoken words." },
                      mediaUrls: ["voice.wav"],
                    },
                  }),
                })
              : event,
          ),
        );
      },
    ),
  );

  it.each(["keyed", "source", "indexed"] as const)(
    "corrects the selected %s reply without caller-thread SQL",
    withFixture(async (fixture, kind: "keyed" | "source" | "indexed") => {
      const { agentId, env, storePath: path } = fixture.scope;
      const before = fixture.snapshot();
      const hostSql = observeHostDataSql();
      const retirementEntered = createDeferred();
      const releaseRetirement = createDeferred();
      let following: Promise<void> | undefined;
      const waitForWriter = () => {
        following ??= runOpenClawAgentWriteAdmission({ agentId, env, path }, () => {});
        retirementEntered.resolve();
        return Promise.race([following, releaseRetirement.promise]);
      };
      const close = vi.spyOn(historyLane.pool, "closeResources").mockImplementation(waitForWriter);
      const rotate = vi.spyOn(historyLane.pool, "rotate").mockImplementation(waitForWriter);
      const correcting = fixture[kind]();
      try {
        const result = await Promise.race([
          correcting,
          retirementEntered.promise.then(() => {
            throw new Error("Correction reader cleanup waits on its own queued writer");
          }),
        ]);
        expect(kind === "source" ? result : [result]).toMatchObject([{ messageId: "selected" }]);
        expect(hostSql.queries, `MAIN ${kind} SQL`).toEqual([]);
      } finally {
        releaseRetirement.resolve();
        await Promise.allSettled([correcting, following]);
        close.mockRestore();
        rotate.mockRestore();
        hostSql.restore();
      }
      const after = fixture.snapshot();
      expect(unselected(after)).toEqual(unselected(before));
      expect(after).toHaveLength(before.length);
      expect(selected(after)).toMatchObject({ message: correctedMessage });
      if (kind === "keyed") {
        await expect(fixture.keyed()).resolves.toEqual({ messageId: "selected" });
        expect(fixture.snapshot()).toEqual(after);
      }
    }),
  );

  it(
    "refuses a source mirror behind an unrelated active-tail message",
    withFixture(async ({ append, snapshot, source }) => {
      append("next-request", { role: "user", content: "A later turn." });
      const before = snapshot();
      await expect(source()).resolves.toEqual([]);
      expect(snapshot()).toEqual(before);
    }),
  );

  it(
    "requires the exact turn media, rejected count, and captured generation",
    withFixture(async ({ snapshot, indexed }) => {
      const before = snapshot();
      for (const overrides of [
        { mediaUrls: ["https://example.com/another.png"] },
        { rejectedMediaCount: 1 },
        { assistantMessageIndex: 3 },
        { expectedGeneration: "stale-generation" },
      ]) {
        await expect(indexed(overrides)).resolves.toBeNull();
      }
      expect(snapshot()).toEqual(before);
    }),
  );

  it(
    "reports refusal when indexed correction loses its source generation",
    withFixture(async ({ scope, snapshot, indexed }) => {
      const retained = replaceSelected(snapshot());
      const replacement = contentOnRead("Stale correction.", () => {
        expect(replaceTranscriptEventsSync(scope, retained)).toBe(true);
      });
      const result = await indexed({ content: replacement.content });
      expect(result).toBeNull();
      expect(snapshot()).toEqual(retained);
    }),
  );

  it(
    "retains an unrelated append during indexed correction",
    withFixture(async ({ append, snapshot, indexed }) => {
      let retained = snapshot();
      const replacement = contentOnRead(correctedText, () => {
        append("later", { role: "user", content: "Following turn." });
        retained = snapshot();
      });
      const result = await indexed({ content: replacement.content });
      expect(result).toMatchObject({ messageId: "selected", generation: expect.any(String) });
      const after = snapshot();
      expect(unselected(after)).toEqual(unselected(retained));
      expect(after).toHaveLength(retained.length);
      expect(after.find((event) => isRecord(event) && event.id === "later")).toMatchObject({
        message: { role: "user", content: "Following turn." },
      });
      expect(selected(after)).toMatchObject({ message: correctedMessage });
    }),
  );

  it.each(["rewrite", "revocation"] as const)(
    "rejects intervening %s during display preparation",
    withFixture(async ({ scope, snapshot, keyed }, change: "rewrite" | "revocation") => {
      let current = true;
      let retained = snapshot();
      const replacement = contentOnRead("Stale correction.", () => {
        if (change === "rewrite") {
          retained = replaceSelected(retained);
          expect(replaceTranscriptEventsSync(scope, retained)).toBe(true);
        } else {
          current = false;
        }
      });
      await expect(
        withSessionTranscriptWriteAssertion(
          scope,
          () => assert(current, "Delivery authority revoked"),
          () => keyed(replacement.content),
        ),
      ).rejects.toThrow(
        change === "rewrite"
          ? "Transcript changed while preparing rewrite"
          : "Delivery authority revoked",
      );
      expect(snapshot()).toEqual(retained);
    }),
  );
});

it("settles an accepted correction across the Gateway close prelude before closing its database", async ({
  signal,
}) => {
  const fixture = await createGatewayMetadataCloseFixture("gateway-mirror-correction-close");
  const entered = createTestCheckpoint();
  const release = createDeferred();
  const accepted = createDeferred();
  const prelude = createTestCheckpoint();
  let held: ReturnType<typeof patchSessionEntryCore> | undefined;
  let correcting: ReturnType<typeof rewriteByKey> | undefined;
  let closing: Promise<void> | undefined;
  try {
    const { server, kernel } = await fixture.startServer();
    const { scope, keyed } = await seed(fixture.state.env);
    const database = openOpenClawAgentDatabase(scope);
    held = patchSessionEntryCore(
      scope,
      async () => {
        entered.resolve();
        await release.promise;
        return { label: "writer settled before correction" };
      },
      { skipMaintenance: true, workerGuard: {} },
    );
    await entered.waitBefore(held, "Writer was not held", signal);
    let corrected = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    kernel.scheduler.schedule({
      id: "accepted-mirror-correction",
      delayMs: 0,
      async run() {
        correcting = keyed();
        accepted.resolve();
        await correcting;
        expect(database.db.isOpen).toBe(true);
        corrected = true;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await withinTest(accepted.promise, signal);
    kernel.scheduler.signal.addEventListener("abort", () => prelude.resolve(), { once: true });
    closing = server.close({ reason: "accepted mirror correction close proof" });
    await prelude.waitBefore(closing, "Gateway skipped close prelude", signal);
    expect(kernel.scheduler.signal.aborted).toBe(true);
    expect(corrected).toBe(false);
    expect(database.db.isOpen).toBe(true);
    release.resolve();
    const [, result] = await withinTest(Promise.all([held, correcting, closing]), signal);
    expect(result).toEqual({ messageId: "selected" });
    expect(corrected).toBe(true);
    expect(database.db.isOpen).toBe(false);
    const reopened = new DatabaseSync(database.path, { readOnly: true });
    try {
      const row = reopened
        .prepare(
          "SELECT event_json FROM transcript_events WHERE session_id = ? AND json_extract(event_json, '$.id') = ?",
        )
        .get(scope.sessionId, "selected");
      assert(typeof row?.event_json === "string");
      expect(JSON.parse(row.event_json)).toMatchObject({ message: correctedMessage });
    } finally {
      reopened.close();
    }
  } finally {
    vi.useRealTimers();
    release.resolve();
    await Promise.allSettled([held, correcting, closing]);
    await fixture.cleanup();
  }
});

const RUN_ID = "generated-media-completion";
const MESSAGE_ID = "completion-answer";
const caption = "Here are four options.";
const choice = "Pick 1, 2, 3, or 4.";
const warningText = "Synthetic attachment warning.";
type Content = Record<string, unknown>[];
const transcriptEvent = (eventId: string, role: string, blocks: Content, extra = {}) => ({
  eventId,
  message: { role, content: blocks, ...extra },
});
const assistant = (eventId: string, blocks: Content, runId = RUN_ID, extra = {}) =>
  transcriptEvent(eventId, "assistant", blocks, {
    stopReason: "stop",
    __openclaw: { runId, externalId: eventId },
    ...extra,
  });
function displayOrder(display: unknown[]) {
  return display.map((block) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string"
      ? block.text.trim()
      : isRecord(block)
        ? block.type
        : undefined,
  );
}

async function withTranscriptFixture(
  lifecycleRevision: SessionLifecycleRevisionExpectation,
  run: (fixture: Awaited<ReturnType<typeof seedTranscript>>) => Promise<void>,
  singleText = false,
): Promise<void> {
  await withOpenClawTestState({ label: "generated-media-transcript" }, async (state) => {
    await run(await seedTranscript(state, lifecycleRevision, singleText));
  });
}

async function seedTranscript(
  state: OpenClawTestState,
  lifecycleRevision: SessionLifecycleRevisionExpectation,
  singleText: boolean,
) {
  setRuntimeConfigSnapshot({});
  const scope = {
    agentId: "main",
    sessionId: "media-session",
    sessionKey: "agent:main:generated-media",
    env: state.env,
  };
  await replaceSessionEntry(scope, {
    sessionId: scope.sessionId,
    updatedAt: 1,
    ...(lifecycleRevision === null ? {} : { lifecycleRevision }),
  });
  const generatedMediaUrl = state.statePath("media", "generated-sheet.png");
  const mediaBlock = {
    type: "image",
    artifactId: "artifact_managed_image_generated-sheet",
    url: "/api/chat/media/outgoing/agent%3Amain%3Agenerated-media/generated-sheet/full",
    alt: "generated-sheet.png",
    mimeType: "image/png",
  };
  const warning = text(warningText);
  const mediaGroup = singleText ? [mediaBlock, warning] : [mediaBlock];
  const separator = singleText ? "\n" : "\n\n\n";
  const messages = [
    assistant("older-answer", [text("An earlier answer.")], "older-run"),
    transcriptEvent("request", "user", [text("Make an avatar sheet.")]),
    assistant(
      "generation-tool-call",
      [{ type: "toolCall", id: "generate-call", name: "image_generate", arguments: {} }],
      RUN_ID,
      { stopReason: "toolUse" },
    ),
    transcriptEvent("generation-tool-result", "toolResult", [text("Generated one image.")], {
      __openclaw: { runId: RUN_ID },
    }),
    assistant(
      MESSAGE_ID,
      singleText
        ? [
            text(
              `[[reply_to_current]]\n${caption}\nMEDIA:${generatedMediaUrl}\nMEDIA:${generatedMediaUrl}\n${choice}`,
              JSON.stringify({ v: 1, id: "answer", phase: "final_answer" }),
            ),
          ]
        : [
            { type: "thinking", thinking: "Synthetic reasoning.", thinkingSignature: "opaque" },
            text(`${caption}\n`, "signed-caption"),
            text(`MEDIA:${generatedMediaUrl}`, "signed-media"),
            text(`\n${choice}`, "signed-choice"),
          ],
      RUN_ID,
      { openclawDelivery: { replyToCurrent: true } },
    ),
    transcriptEvent("later-request", "user", [text("Show that sheet again.")]),
    assistant(
      "later-answer",
      [text(`The same sheet, in a later turn.\nMEDIA:${generatedMediaUrl}`)],
      "later-run",
    ),
  ];
  for (const [index, { eventId, message }] of messages.entries()) {
    const result = appendTranscriptMessageSync(scope, { eventId, message, now: 1_000 + index });
    expect(result).toMatchObject({ ok: true, value: { appended: true, messageId: eventId } });
  }
  const snapshot = () => {
    const database = openOpenClawAgentDatabase(scope);
    const rows = database.db
      .prepare("SELECT seq, event_json FROM transcript_events WHERE session_id = ? ORDER BY seq")
      .all(scope.sessionId)
      .map((row) => {
        assert(typeof row.seq === "number" && typeof row.event_json === "string");
        const event: unknown = JSON.parse(row.event_json);
        assert(isRecord(event));
        return { seq: row.seq, eventJson: row.event_json, event };
      });
    return { rows, watermark: readSessionTranscriptWatermark(scope) };
  };
  return {
    scope,
    snapshot,
    mediaBlock,
    enrich: (runId = RUN_ID, usage?: string) =>
      enrichAssistantTranscriptMediaForRun({
        scope,
        runId,
        expectedLifecycleRevision: lifecycleRevision,
        content: [
          text(["Earlier narration.", caption, choice, ...(usage ? [usage] : [])].join(separator)),
          ...mediaGroup,
        ],
        mediaBySource: new Map([[generatedMediaUrl, mediaGroup]]),
        responseUsageLine: usage,
        mediaUrls: [generatedMediaUrl],
      }),
  };
}
describe("generated-media transcript enrichment", () => {
  it.each([
    [null, false],
    ["initial-revision", false],
    ["initial-revision", true],
    ["initial-revision", true, "Usage: 12 in / 3 out"],
  ] as const)(
    "preserves signed captions, media order, warnings, and replay (revision=%s, singleText=%s, usage=%s)",
    async (revision, singleText, usage?: string) => {
      await withTranscriptFixture(
        revision,
        async ({ enrich, snapshot, mediaBlock }) => {
          const before = snapshot();
          await expect(enrich(RUN_ID, usage)).resolves.toEqual({ messageId: MESSAGE_ID });
          const after = snapshot();
          expect(after.rows).toHaveLength(before.rows.length);
          expect(after.watermark.maxSeq).toBe(before.watermark.maxSeq);
          expect(after.watermark.generation).not.toBe(before.watermark.generation);
          for (const [index, row] of before.rows.entries()) {
            const rewritten = after.rows[index];
            if (row.event.id !== MESSAGE_ID) {
              expect(rewritten).toEqual(row);
              continue;
            }
            assert(rewritten && isRecord(row.event.message) && isRecord(rewritten.event.message));
            const { message: _originalMessage, ...originalEnvelope } = row.event;
            const { message: _rewrittenMessage, ...rewrittenEnvelope } = rewritten.event;
            expect(rewritten.seq).toBe(row.seq);
            expect(rewrittenEnvelope).toEqual(originalEnvelope);
            expect(rewritten.event.message.content).toEqual(row.event.message.content);
            expect(rewritten.event.message.openclawDelivery).toMatchObject({
              replyToCurrent: true,
            });
            const display = rewritten.event.message.openclawDisplayContent;
            assert(Array.isArray(display));
            expect(display.filter((block) => isRecord(block) && block.type === "image")).toEqual([
              mediaBlock,
            ]);
            expect(
              displayOrder(display.filter((block) => isRecord(block) && block.type !== "thinking")),
            ).toEqual([
              caption,
              "image",
              ...(singleText ? [warningText] : []),
              choice + (usage ? `\n${usage}` : ""),
            ]);
          }

          await expect(enrich(RUN_ID, usage)).resolves.toEqual({ messageId: MESSAGE_ID });
          expect(snapshot()).toEqual(after);
        },
        singleText,
      );
    },
  );

  it("leaves the transcript unchanged when the requested run has no assistant reply", async () => {
    await withTranscriptFixture("initial-revision", async ({ enrich, snapshot }) => {
      const before = snapshot();
      await expect(enrich("missing-run")).resolves.toBeNull();
      expect(snapshot()).toEqual(before);
    });
  });

  it.each([
    ["session replacement", "initial-revision", "replacement-session", "initial-revision"],
    ["same-session revision change", "initial-revision", "media-session", "replacement-revision"],
    ["previously absent revision", null, "media-session", "replacement-revision"],
  ] as const)(
    "rejects stale media after %s",
    async (_label, captured, sessionId, lifecycleRevision) => {
      await withTranscriptFixture(captured, async ({ scope, enrich, snapshot }) => {
        await replaceSessionEntry(scope, { sessionId, lifecycleRevision, updatedAt: 2 });
        const before = snapshot();
        await expect(enrich()).rejects.toBeInstanceOf(SessionTranscriptWriterClaimReboundError);
        expect(snapshot()).toEqual(before);
      });
    },
  );
});

describe("assistant display rewrite with hook-edited captions", () => {
  const localMediaPath = "/tmp/a.png";
  const normalizedLocalMedia = normalizeMediaReferenceForComparison(localMediaPath);
  const toolMediaPath = "/tmp/tool.png";
  const normalizedToolMedia = normalizeMediaReferenceForComparison(toolMediaPath);
  const managedImage = {
    type: "image",
    artifactId: "artifact_managed_image_hook",
    url: "/api/chat/media/outgoing/agent%3Amain/hook/full",
    alt: "a.png",
    mimeType: "image/png",
  };
  const attachmentError = {
    type: "attachment_error",
    attachment: { code: "file-not-found", kind: "image", label: "missing.png" },
  };
  const statusNotice = {
    type: "text",
    text: "Model Fallback: backup",
    openclawStatusNotice: true,
  };
  const resizeWarning = {
    type: "text",
    text: "Synthetic warning.",
  };
  const cliAssistant = (
    persistedContent: unknown,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    role: "assistant",
    api: "cli",
    provider: "claude-cli",
    stopReason: "stop",
    idempotencyKey: "cli-assistant:run-hook",
    content: persistedContent,
    ...extra,
  });

  type MatrixCase = {
    name: string;
    message: Record<string, unknown>;
    displayContent: Content;
    mediaBySource?: ReadonlyMap<string, readonly Record<string, unknown>[]>;
    managedMediaUrls?: readonly string[];
    responsePrefix?: string;
    responseUsageLine?: string;
    retainOriginalText?: true;
    preservedDeliveryCaptions?: ReadonlySet<Record<string, unknown>>;
    expectedDisplay: Content;
    checkReplay?: boolean;
  };

  const singleMediaMap = new Map([[normalizedLocalMedia, [managedImage]]]);
  const toolMediaMap = new Map([[normalizedToolMedia, [managedImage]]]);
  const warningMediaMap = new Map([[normalizedLocalMedia, [managedImage, resizeWarning]]]);

  const cases: MatrixCase[] = [
    {
      name: "M1: footer appended on keyed path (retainOriginalText undefined)",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("Caption.\n"), managedImage, text("FOOTER LINE")],
      checkReplay: true,
    },
    {
      name: "M2: footer appended on retain-text path (retainOriginalText true)",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
      expectedDisplay: [text("Caption.\n"), managedImage, text("FOOTER LINE")],
      checkReplay: true,
    },
    {
      name: "M3a: full caption redaction on keyed path drops pre-hook text",
      message: cliAssistant([text(`[Redacted]\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Sensitive original."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("[Redacted]\n"), managedImage],
    },
    {
      name: "M3b: full caption redaction on retain-text path drops pre-hook text",
      message: cliAssistant([text(`[Redacted]\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Sensitive original."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
      expectedDisplay: [text("[Redacted]\n"), managedImage],
    },
    {
      name: "M4a: hook removes caption on keyed path without resurrecting pre-hook caption",
      message: cliAssistant([text(`MEDIA:${localMediaPath}`)]),
      displayContent: [text("Removed pre-hook caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M4b: hook removes caption on retain-text path without resurrecting pre-hook caption",
      message: cliAssistant([text(`MEDIA:${localMediaPath}`)]),
      displayContent: [text("Removed pre-hook caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M5a: multi-block signed text + thinking + trailing hook block on keyed path",
      message: cliAssistant([
        { type: "thinking", thinking: "plan" },
        text("Caption.", "s1"),
        text(`MEDIA:${localMediaPath}`, "s2"),
        text("\nAfter.", "s3"),
        text("FOOTER LINE"),
      ]),
      displayContent: [text("Caption.\n\nAfter."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [
        { type: "thinking", thinking: "plan" },
        text("Caption.", "s1"),
        managedImage,
        text("\nAfter.", "s3"),
        text("FOOTER LINE"),
      ],
    },
    {
      name: "M5b: multi-block signed text + thinking + trailing hook block on retain-text path",
      message: cliAssistant([
        { type: "thinking", thinking: "plan" },
        text("Caption.", "s1"),
        text(`MEDIA:${localMediaPath}`, "s2"),
        text("\nAfter.", "s3"),
        text("FOOTER LINE"),
      ]),
      displayContent: [text("Caption.\n\nAfter."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
      expectedDisplay: [
        { type: "thinking", thinking: "plan" },
        text("Caption.", "s1"),
        managedImage,
        text("\nAfter.", "s3"),
        text("FOOTER LINE"),
      ],
    },
    {
      name: "M6a: responseUsageLine preserved once with hook footer on keyed path",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        text("Caption.\n"),
        managedImage,
        text("FOOTER LINE\nUsage: 12 in / 3 out"),
      ],
      checkReplay: true,
    },
    {
      name: "M6b: responseUsageLine preserved once with hook footer on retain-text path",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out",
      retainOriginalText: true,
      expectedDisplay: [
        text("Caption.\n"),
        managedImage,
        text("FOOTER LINE\nUsage: 12 in / 3 out"),
      ],
      checkReplay: true,
    },
    {
      name: "M7a: tool-produced media without MEDIA token keeps hook footer on keyed path",
      message: cliAssistant([text("Done.\n\nFOOTER LINE")]),
      displayContent: [text("Done."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      expectedDisplay: [text("Done.\n\nFOOTER LINE"), managedImage],
      checkReplay: true,
    },
    {
      name: "M7b: tool-produced media without MEDIA token avoids duplicate caption on retain-text path",
      message: cliAssistant([text("Done.\n\nFOOTER LINE")]),
      displayContent: [text("Done."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      retainOriginalText: true,
      expectedDisplay: [text("Done.\n\nFOOTER LINE"), managedImage],
      checkReplay: true,
    },
    {
      name: "M8a: native mirror untouched narration control",
      message: cliAssistant([text(`Caption.\nMEDIA:${localMediaPath}`)], {
        __openclaw: { externalId: "ext-1" },
      }),
      displayContent: [text("Earlier narration.\nCaption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("Caption."), managedImage],
    },
    {
      name: "M8b: native mirror with hook footer drops narration and keeps footer once",
      message: cliAssistant([text(`Caption.\nMEDIA:${localMediaPath}\nFOOTER LINE`)], {
        __openclaw: { externalId: "ext-1" },
      }),
      displayContent: [text("Earlier narration.\nCaption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("Caption."), managedImage, text("FOOTER LINE")],
    },
    {
      name: "M9: non-hook untouched caption control",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("Caption.\n"), managedImage],
    },
    {
      name: "M10a: media-only reply without caption",
      message: cliAssistant([text(`MEDIA:${localMediaPath}`)]),
      displayContent: [managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [managedImage],
    },
    {
      name: "M10b: media-only delivery with hook-appended footer keeps footer on keyed path",
      message: cliAssistant([text(`MEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [managedImage, text("FOOTER LINE")],
      checkReplay: true,
    },
    {
      name: "M11: intentional delivery-mirror replacement negative control",
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "delivery-mirror",
        content: [text(`Original delivery.\nMEDIA:${mediaUrl}`)],
      },
      displayContent: [text("Corrected delivery.")],
      expectedDisplay: [text("Corrected delivery.")],
    },
    {
      name: "M12: status notice and media warning preserved beside hook footer and usage line",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [
        statusNotice,
        text("Caption.\nUsage: 12 in / 3 out"),
        managedImage,
        resizeWarning,
      ],
      mediaBySource: warningMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        text("Caption.\n"),
        managedImage,
        resizeWarning,
        text("FOOTER LINE\nUsage: 12 in / 3 out"),
        statusNotice,
      ],
      checkReplay: true,
    },
    {
      name: "M13a: commentary + thinking + toolCall + usage line idempotent on replay without mutating commentary",
      message: cliAssistant([
        { type: "thinking", thinking: "plan" },
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        { type: "toolCall", id: "call-1", name: "render", arguments: {} },
        text(
          `Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
      ]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        { type: "thinking", thinking: "plan" },
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        { type: "toolCall", id: "call-1", name: "render", arguments: {} },
        text("Caption.\n", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
        text("FOOTER LINE\nUsage: 12 in / 3 out", JSON.stringify({ v: 1, phase: "final_answer" })),
      ],
      checkReplay: true,
    },
    {
      name: "M13b: plain-string message.content preserves hook footer and replays idempotently",
      message: cliAssistant(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [text("Caption.\n"), managedImage, text("FOOTER LINE")],
      checkReplay: true,
    },
    {
      name: "M13c: malformed non-text content entries do not throw and retain media without disclosing pre-hook caption",
      message: cliAssistant([
        null,
        42,
        { type: "text", text: 123 },
        { type: "text" },
        { type: "unknown" },
      ]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [managedImage],
    },
    {
      name: "M14a: rejected media attachment_error keeps hook footer on keyed path",
      message: cliAssistant([text("Caption.\nMEDIA:/tmp/missing.png\nFOOTER LINE")]),
      displayContent: [text("Caption."), attachmentError],
      expectedDisplay: [text("Caption.\nFOOTER LINE"), attachmentError],
      checkReplay: true,
    },
    {
      name: "M14b: rejected media attachment_error avoids duplicate caption on retain-text path",
      message: cliAssistant([text("Caption.\nMEDIA:/tmp/missing.png\nFOOTER LINE")]),
      displayContent: [text("Caption."), attachmentError],
      retainOriginalText: true,
      expectedDisplay: [text("Caption.\nFOOTER LINE"), attachmentError],
      checkReplay: true,
    },
    (() => {
      const deliveryCaption = text("File ready");
      return {
        name: "M15: empty assistant turn enriched by message-tool source media keeps delivery text",
        message: cliAssistant([text("")]),
        displayContent: [deliveryCaption, managedImage],
        mediaBySource: toolMediaMap,
        preservedDeliveryCaptions: new Set([deliveryCaption]),
        managedMediaUrls: [toolMediaPath],
        retainOriginalText: true,
        expectedDisplay: [deliveryCaption, managedImage],
        checkReplay: true,
      };
    })(),
    (() => {
      const pdfCaption = text("Order SO1 created.");
      const pdfAttachment = {
        type: "attachment",
        attachment: {
          artifactId: "artifact_pdf_1",
          url: "/api/chat/media/outgoing/s1/artifact_pdf_1/full",
          openUrl: "/api/chat/media/outgoing/s1/artifact_pdf_1/full",
          filename: "albaran.pdf",
          mimeType: "application/pdf",
          sizeBytes: 32,
        },
      };
      return {
        name: "M15b: mixed uncommitted tool-authored PDF caption survives alongside hook-edited assistant answer",
        message: cliAssistant([text("Later answer.\n\nFOOTER LINE")]),
        displayContent: [pdfCaption, pdfAttachment, text("Later answer.")],
        mediaBySource: new Map([["/tmp/albaran.pdf", [pdfAttachment]]]),
        preservedDeliveryCaptions: new Set([pdfCaption]),
        managedMediaUrls: ["/tmp/albaran.pdf"],
        retainOriginalText: true,
        expectedDisplay: [text("Later answer.\n\nFOOTER LINE"), pdfCaption, pdfAttachment],
        checkReplay: true,
      };
    })(),
    (() => {
      const pdfCaption = text("Order confirmed.");
      const pdfAttachment = {
        type: "attachment",
        attachment: {
          artifactId: "artifact_pdf_2",
          url: "/api/chat/media/outgoing/s1/artifact_pdf_2/full",
          openUrl: "/api/chat/media/outgoing/s1/artifact_pdf_2/full",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          sizeBytes: 32,
        },
      };
      return {
        name: "M15c: tool-authored PDF caption stays distinct even when assistant repeats identical text",
        message: cliAssistant([text("Order confirmed.")]),
        displayContent: [pdfCaption, pdfAttachment, text("Order confirmed.")],
        mediaBySource: new Map([["/tmp/receipt.pdf", [pdfAttachment]]]),
        preservedDeliveryCaptions: new Set([pdfCaption]),
        managedMediaUrls: ["/tmp/receipt.pdf"],
        retainOriginalText: true,
        expectedDisplay: [text("Order confirmed."), pdfCaption, pdfAttachment],
        checkReplay: true,
      };
    })(),
    (() => {
      const pdfCaption = text("Order confirmed.");
      const pdfAttachment = {
        type: "attachment",
        attachment: {
          artifactId: "artifact_pdf_3",
          url: "/api/chat/media/outgoing/s1/artifact_pdf_3/full",
          openUrl: "/api/chat/media/outgoing/s1/artifact_pdf_3/full",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          sizeBytes: 32,
        },
      };
      return {
        name: "M15d: tool-authored PDF caption survives inline-media matching when assistant repeats identical text above its own image",
        message: cliAssistant([text(`Order confirmed.\n\nMEDIA:${localMediaPath}`)]),
        displayContent: [pdfCaption, pdfAttachment, text("Order confirmed."), managedImage],
        mediaBySource: new Map([
          ["/tmp/receipt.pdf", [pdfAttachment]],
          [normalizedLocalMedia, [managedImage]],
        ]),
        preservedDeliveryCaptions: new Set([pdfCaption]),
        managedMediaUrls: ["/tmp/receipt.pdf", localMediaPath],
        retainOriginalText: true,
        expectedDisplay: [text("Order confirmed.\n"), managedImage, pdfCaption, pdfAttachment],
        checkReplay: true,
      };
    })(),
    (() => {
      const pdfCaption = text("Order confirmed.");
      const pdfAttachment = {
        type: "attachment",
        attachment: {
          artifactId: "artifact_pdf_4",
          url: "/api/chat/media/outgoing/s1/artifact_pdf_4/full",
          openUrl: "/api/chat/media/outgoing/s1/artifact_pdf_4/full",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          sizeBytes: 32,
        },
      };
      return {
        name: "M15e: tool-authored PDF caption survives inline-media matching when hook edits repeated assistant text above its own image",
        message: cliAssistant([text(`Order confirmed.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
        displayContent: [pdfCaption, pdfAttachment, text("Order confirmed."), managedImage],
        mediaBySource: new Map([
          ["/tmp/receipt.pdf", [pdfAttachment]],
          [normalizedLocalMedia, [managedImage]],
        ]),
        preservedDeliveryCaptions: new Set([pdfCaption]),
        managedMediaUrls: ["/tmp/receipt.pdf", localMediaPath],
        retainOriginalText: true,
        expectedDisplay: [
          text("Order confirmed.\n"),
          managedImage,
          text("FOOTER LINE"),
          pdfCaption,
          pdfAttachment,
        ],
        checkReplay: true,
      };
    })(),
    {
      name: "M16j: indented custom usage footer preserved verbatim on unedited media reply",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Caption.\n  Usage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "  Usage: 12 in / 3 out",
      expectedDisplay: [text("Caption.\n  Usage: 12 in / 3 out"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16k: indented custom usage footer preserved verbatim on hook-edited media reply",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption.\n  Usage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "  Usage: 12 in / 3 out",
      expectedDisplay: [
        text("Caption.\n"),
        managedImage,
        text("FOOTER LINE\n  Usage: 12 in / 3 out"),
      ],
      checkReplay: true,
    },
    {
      name: "M16l: trailing-space usage footer restored once after media-prep trim on unedited PDF reply",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out ",
      expectedDisplay: [text("Caption.\nUsage: 12 in / 3 out "), managedImage],
      checkReplay: true,
    },
    {
      name: "M16m: trailing-space usage footer restored once after media-prep trim on hook-edited PDF reply",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out ",
      expectedDisplay: [
        text("Caption.\n"),
        managedImage,
        text("FOOTER LINE\nUsage: 12 in / 3 out "),
      ],
      checkReplay: true,
    },
    {
      name: "M16n: standalone indented trailing-space usage footer restored once after media-prep trim",
      message: cliAssistant([text(`MEDIA:${localMediaPath}`)]),
      displayContent: [text("Usage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "  Usage: 12 in / 3 out ",
      expectedDisplay: [managedImage, text("  Usage: 12 in / 3 out ")],
      checkReplay: true,
    },
    {
      name: "M16a: responsePrefix preserved without hook edit on keyed path",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [text("[Agent] Caption.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16b: responsePrefix preserved without hook edit on retain-text path",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      retainOriginalText: true,
      expectedDisplay: [text("[Agent] Caption.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16c: responsePrefix preserved with hook footer and responseUsageLine",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]),
      displayContent: [text("[Agent] Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        text("[Agent] Caption.\n"),
        managedImage,
        text("FOOTER LINE\nUsage: 12 in / 3 out"),
      ],
      checkReplay: true,
    },
    {
      name: "M16d: responsePrefix preserved with hook redaction",
      message: cliAssistant([text(`[Redacted]\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("[Agent] Sensitive original."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [text("[Agent] [Redacted]\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16e: responsePrefix not emitted when hook clears caption",
      message: cliAssistant([text(`MEDIA:${localMediaPath}`)]),
      displayContent: [text("[Agent] Removed pre-hook caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M16f: responsePrefix placed on caption when media precedes caption",
      message: cliAssistant([text(`MEDIA:${localMediaPath}\nCaption.`)]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [managedImage, text("[Agent] Caption.")],
      checkReplay: true,
    },
    {
      name: "M16g: responsePrefix skips thinking, commentary, status notice, and warning blocks while keeping final phase",
      message: cliAssistant([
        { type: "thinking", thinking: "plan" },
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(
          `Caption.\n\nMEDIA:${localMediaPath}`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
      ]),
      displayContent: [statusNotice, text("[Agent] Caption."), managedImage, resizeWarning],
      mediaBySource: warningMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [
        { type: "thinking", thinking: "plan" },
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("[Agent] Caption.\n", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
        { ...resizeWarning, textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
        { ...statusNotice, textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
      ],
      checkReplay: true,
    },
    {
      name: "M16h: responsePrefix is not doubled when canonical text already starts with it",
      message: cliAssistant([text(`[Agent] Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [text("[Agent] Caption.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16i: responsePrefix is not fabricated when delivered content lacks prefix",
      message: cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [text("Caption.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16o: responsePrefix is restored when hook-edited caption only shares a word prefix without separator",
      message: cliAssistant([text(`Notebook ready.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Note Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "Note ",
      expectedDisplay: [text("Note Notebook ready.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16p: responsePrefix is not doubled when hook-edited caption already starts with complete prefix and separator",
      message: cliAssistant([text(`Note Ready.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Note Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "Note ",
      expectedDisplay: [text("Note Ready.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16q: unspaced responsePrefix requires separator before skipping restoration",
      message: cliAssistant([text(`Notebook ready.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Note Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "Note",
      expectedDisplay: [text("Note Notebook ready.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16r: multiline responsePrefix restores prefix on word-prefix collision without doubling exact prefix",
      message: cliAssistant([text(`Notebook ready.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Note\n Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "Note\n ",
      expectedDisplay: [text("Note\n Notebook ready.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M16s: multiline responsePrefix is not doubled when caption already carries the complete multiline prefix",
      message: cliAssistant([text(`Note\n Ready.\n\nMEDIA:${localMediaPath}`)]),
      displayContent: [text("Note\n Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "Note\n ",
      expectedDisplay: [text("Note\n Ready.\n"), managedImage],
      checkReplay: true,
    },
    {
      name: "M17a: literal fenced MEDIA example with separate tool attachment and hook footer survives on keyed path",
      message: cliAssistant([
        text("Attach files with:\n```md\nMEDIA:./example.png\n```\n\nFOOTER LINE"),
      ]),
      displayContent: [text("Attach files with:\n```md\nMEDIA:./example.png\n```"), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      expectedDisplay: [
        text("Attach files with:\n```md\nMEDIA:./example.png\n```\n\nFOOTER LINE"),
        managedImage,
      ],
      checkReplay: true,
    },
    {
      name: "M17b: literal fenced MEDIA example with separate tool attachment, hook footer, and responsePrefix survives on retain-text path",
      message: cliAssistant([
        text("Attach files with:\n```md\nMEDIA:./example.png\n```\n\nFOOTER LINE"),
      ]),
      displayContent: [
        text("[Agent] Attach files with:\n```md\nMEDIA:./example.png\n```"),
        managedImage,
      ],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      responsePrefix: "[Agent] ",
      retainOriginalText: true,
      expectedDisplay: [
        text("[Agent] Attach files with:\n```md\nMEDIA:./example.png\n```\n\nFOOTER LINE"),
        managedImage,
      ],
      checkReplay: true,
    },
    {
      name: "M18a: hook clearing all text blocks to [] with independent attachment does not disclose pre-hook caption",
      message: cliAssistant([]),
      displayContent: [text("Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M18b: hook clearing caption to empty text block with independent attachment drops pre-hook caption and prefix",
      message: cliAssistant([text("")]),
      displayContent: [text("[Agent] Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      responsePrefix: "[Agent] ",
      retainOriginalText: true,
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M18c: hook clearing plain-string content to empty string with independent attachment drops pre-hook caption",
      message: cliAssistant(""),
      displayContent: [text("Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      retainOriginalText: true,
      expectedDisplay: [managedImage],
      checkReplay: true,
    },
    {
      name: "M18d: intact signed final caption with separate attachment preserves final_answer phase under prefix and usage decoration",
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("Caption.\n\nFOOTER LINE", JSON.stringify({ v: 1, id: "f1", phase: "final_answer" })),
      ]),
      displayContent: [text("[Agent] Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      responsePrefix: "[Agent] ",
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(
          "[Agent] Caption.\n\nFOOTER LINE\nUsage: 12 in / 3 out",
          JSON.stringify({ v: 1, phase: "final_answer" }),
        ),
        managedImage,
      ],
      checkReplay: true,
    },
    {
      name: "M19a: separately appended unphased hook footer block after signed final media block gets final_answer phase",
      message: cliAssistant([
        text(
          `Caption.\nMEDIA:${localMediaPath}`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
        text("FOOTER LINE"),
      ]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [
        text("Caption.", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
        text("FOOTER LINE", JSON.stringify({ v: 1, phase: "final_answer" })),
      ],
      checkReplay: true,
    },
    {
      name: "M19b: separately appended unphased hook footer block after signed commentary and final media block survives replay",
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(
          `Caption.\nMEDIA:${localMediaPath}`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
        text("FOOTER LINE"),
      ]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("[Agent] Caption.", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
        text("FOOTER LINE", JSON.stringify({ v: 1, phase: "final_answer" })),
      ],
      checkReplay: true,
    },
    {
      name: "M19c: cleared final caption beside retained signed commentary inserts final_answer boundary before final image",
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
      ]),
      displayContent: [text("Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      expectedDisplay: [
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
      ],
      checkReplay: true,
    },
    {
      name: "M20a: saved output_text caption survives canonical rewrite and restores responsePrefix",
      message: cliAssistant([{ type: "output_text", text: "Caption." }]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [{ type: "output_text", text: "[Agent] Caption." }, managedImage],
      checkReplay: true,
    },
    {
      name: "M20b: saved output_text caption survives canonical rewrite when responsePrefix is omitted",
      message: cliAssistant([{ type: "output_text", text: "Caption." }]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      expectedDisplay: [{ type: "output_text", text: "Caption." }, managedImage],
      checkReplay: true,
    },
    {
      name: "M20c: saved output_text inline MEDIA block splits media and preserves hook footer, prefix, and usage line",
      message: cliAssistant([
        { type: "output_text", text: `Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE` },
      ]),
      displayContent: [text("[Agent] Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      responseUsageLine: "Usage: 12 in / 3 out",
      expectedDisplay: [
        { type: "output_text", text: "[Agent] Caption.\n" },
        managedImage,
        { type: "output_text", text: "FOOTER LINE\nUsage: 12 in / 3 out" },
      ],
      checkReplay: true,
    },
    {
      name: "M20d: saved phased output_text commentary and final caption survive rewrite and replay",
      message: cliAssistant([
        {
          type: "output_text",
          text: "Checking files...",
          textSignature: JSON.stringify({ v: 1, id: "c1", phase: "commentary" }),
        },
        {
          type: "output_text",
          text: `Caption.\n\nMEDIA:${localMediaPath}`,
          textSignature: JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        },
      ]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      expectedDisplay: [
        {
          type: "output_text",
          text: "Checking files...",
          textSignature: JSON.stringify({ v: 1, id: "c1", phase: "commentary" }),
        },
        {
          type: "output_text",
          text: "[Agent] Caption.\n",
          textSignature: JSON.stringify({ v: 1, phase: "final_answer" }),
        },
        managedImage,
      ],
      checkReplay: true,
    },
  ];

  it.each(cases)("$name", (testCase) => {
    const rewritten = buildAssistantDisplayRewrite({
      message: testCase.message,
      displayContent: testCase.displayContent,
      mediaBySource: testCase.mediaBySource,
      preservedDeliveryCaptions: testCase.preservedDeliveryCaptions,
      managedMediaUrls: testCase.managedMediaUrls,
      responsePrefix: testCase.responsePrefix,
      responseUsageLine: testCase.responseUsageLine,
      retainOriginalText: testCase.retainOriginalText,
    });
    expect(rewritten.content).toEqual(testCase.message.content);
    const display = readAssistantDisplayContent(rewritten);
    expect(display).toEqual(testCase.expectedDisplay);
    if (testCase.checkReplay) {
      const replayed = buildAssistantDisplayRewrite({
        message: rewritten,
        displayContent: testCase.displayContent,
        mediaBySource: testCase.mediaBySource,
        preservedDeliveryCaptions: testCase.preservedDeliveryCaptions,
        managedMediaUrls: testCase.managedMediaUrls,
        responsePrefix: testCase.responsePrefix,
        responseUsageLine: testCase.responseUsageLine,
        retainOriginalText: testCase.retainOriginalText,
      });
      expect(readAssistantDisplayContent(replayed)).toEqual(testCase.expectedDisplay);
    }
  });

  it("keeps signed final media captions visible through chat history projection beside commentary", () => {
    const inlineMediaRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([
        { type: "thinking", thinking: "plan" },
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(
          `Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
      ]),
      displayContent: [text("[Agent] Caption.\nUsage: 12 in / 3 out"), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
      responsePrefix: "[Agent] ",
      responseUsageLine: "Usage: 12 in / 3 out",
    });

    const defaultHistory = projectChatDisplayMessages([inlineMediaRewritten]);
    expect(defaultHistory).toHaveLength(1);
    expect(defaultHistory[0]?.content).toEqual([
      { type: "thinking", thinking: "plan" },
      text("[Agent] Caption.\n", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
      text("FOOTER LINE\nUsage: 12 in / 3 out", JSON.stringify({ v: 1, phase: "final_answer" })),
    ]);

    const withFallbacks = projectChatDisplayMessages([inlineMediaRewritten], {
      includeCommentaryFallbacks: true,
    });
    expect(withFallbacks).toHaveLength(2);
    expect(withFallbacks[0]).toMatchObject({
      content: [text("Checking files...")],
      openclawStreamFallback: { itemId: "c1" },
    });
    expect(withFallbacks[1]?.content).toEqual(defaultHistory[0]?.content);

    const intactFinalRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("Caption.\n\nFOOTER LINE", JSON.stringify({ v: 1, id: "f1", phase: "final_answer" })),
      ]),
      displayContent: [text("[Agent] Caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      responsePrefix: "[Agent] ",
    });

    const intactHistory = projectChatDisplayMessages([intactFinalRewritten]);
    expect(intactHistory).toHaveLength(1);
    expect(intactHistory[0]?.content).toEqual([
      text("[Agent] Caption.\n\nFOOTER LINE", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
    ]);
  });

  it("preserves literal fenced MEDIA examples and suppresses fully cleared captions in chat history projection", () => {
    const literalExample = "Attach files with:\n```md\nMEDIA:./example.png\n```\n\nFOOTER LINE";
    const literalRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([text(literalExample)]),
      displayContent: [text("Attach files with:\n```md\nMEDIA:./example.png\n```"), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
    });
    const literalHistory = projectChatDisplayMessages([literalRewritten]);
    expect(literalHistory).toHaveLength(1);
    expect(literalHistory[0]?.content).toEqual([text(literalExample), managedImage]);

    const clearedRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([]),
      displayContent: [text("[Agent] Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
      responsePrefix: "[Agent] ",
    });
    const clearedHistory = projectChatDisplayMessages([clearedRewritten]);
    expect(clearedHistory).toHaveLength(1);
    expect(clearedHistory[0]?.content).toEqual([managedImage]);
    expect(JSON.stringify(clearedHistory)).not.toContain("Sensitive pre-hook caption");
    expect(JSON.stringify(clearedHistory)).not.toContain("[Agent]");

    const messageToolCaption = text("File ready");
    const messageToolRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([text("")]),
      displayContent: [messageToolCaption, managedImage],
      mediaBySource: toolMediaMap,
      preservedDeliveryCaptions: new Set([messageToolCaption]),
      managedMediaUrls: [toolMediaPath],
      retainOriginalText: true,
    });
    const messageToolHistory = projectChatDisplayMessages([messageToolRewritten]);
    expect(messageToolHistory).toHaveLength(1);
    expect(messageToolHistory[0]?.content).toEqual([text("File ready"), managedImage]);
  });

  it("keeps separately appended hook footers and cleared-caption final attachments visible in chat history projection", () => {
    const separateFooterRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([
        text(
          `Caption.\nMEDIA:${localMediaPath}`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
        text("FOOTER LINE"),
      ]),
      displayContent: [text("Caption."), managedImage],
      mediaBySource: singleMediaMap,
      managedMediaUrls: [localMediaPath],
    });
    const separateFooterHistory = projectChatDisplayMessages([separateFooterRewritten]);
    expect(separateFooterHistory).toHaveLength(1);
    expect(separateFooterHistory[0]?.content).toEqual([
      text("Caption.", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
      text("FOOTER LINE", JSON.stringify({ v: 1, phase: "final_answer" })),
    ]);

    const clearedWithCommentaryRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
      ]),
      displayContent: [text("Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
    });
    const clearedDefaultHistory = projectChatDisplayMessages([clearedWithCommentaryRewritten]);
    expect(clearedDefaultHistory).toHaveLength(1);
    expect(clearedDefaultHistory[0]?.content).toEqual([
      text("", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
    ]);
    expect(JSON.stringify(clearedDefaultHistory)).not.toContain("Sensitive pre-hook caption");
    expect(JSON.stringify(clearedDefaultHistory)).not.toContain("Checking files...");

    const clearedWithFallbacks = projectChatDisplayMessages([clearedWithCommentaryRewritten], {
      includeCommentaryFallbacks: true,
    });
    expect(clearedWithFallbacks).toHaveLength(2);
    expect(clearedWithFallbacks[0]).toMatchObject({
      content: [text("Checking files...")],
      openclawStreamFallback: { itemId: "c1" },
    });
    expect(clearedWithFallbacks[1]?.content).toEqual([
      text("", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
    ]);

    const commentaryImage = {
      ...managedImage,
      artifactId: "artifact_managed_image_commentary",
      url: "/api/chat/media/outgoing/agent%3Amain/commentary/full",
    };
    const separatedMediaRewritten = buildAssistantDisplayRewrite({
      message: cliAssistant(
        [text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" }))],
        {
          openclawDisplayContent: [
            text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
            commentaryImage,
          ],
        },
      ),
      displayContent: [text("Sensitive pre-hook caption."), managedImage],
      mediaBySource: toolMediaMap,
      managedMediaUrls: [toolMediaPath],
    });
    const separatedWithFallbacks = projectChatDisplayMessages([separatedMediaRewritten], {
      includeCommentaryFallbacks: true,
    });
    expect(separatedWithFallbacks).toHaveLength(2);
    expect(separatedWithFallbacks[0]).toMatchObject({
      content: [text("Checking files..."), commentaryImage],
      openclawStreamFallback: { itemId: "c1" },
    });
    expect(separatedWithFallbacks[1]?.content).toEqual([
      text("", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
    ]);
  });

  it("does not append responseUsageLine to commentary or synthetic media warning blocks", () => {
    const rewritten = buildAssistantDisplayRewrite({
      message: cliAssistant([
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(`MEDIA:${localMediaPath}`, JSON.stringify({ v: 1, id: "f1", phase: "final_answer" })),
      ]),
      displayContent: [text("Caption.\nUsage: 12 in / 3 out"), managedImage, resizeWarning],
      mediaBySource: warningMediaMap,
      managedMediaUrls: [localMediaPath],
      responseUsageLine: "Usage: 12 in / 3 out",
    });
    expect(readAssistantDisplayContent(rewritten)).toEqual([
      text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
      text("", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
      { ...resizeWarning, textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
      text("Usage: 12 in / 3 out", JSON.stringify({ v: 1, phase: "final_answer" })),
    ]);
    const history = projectChatDisplayMessages([rewritten]);
    expect(history).toHaveLength(1);
    expect(history[0]?.content).toEqual([
      text("", JSON.stringify({ v: 1, phase: "final_answer" })),
      managedImage,
      { ...resizeWarning, textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
      text("Usage: 12 in / 3 out", JSON.stringify({ v: 1, phase: "final_answer" })),
    ]);
  });

  it.each(["keyed", "indexed", "enrich"] as const)(
    "preserves hook-appended footer once in SQLite across %s rewrite and replay",
    async (mode) => {
      await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
        setRuntimeConfigSnapshot({});
        const identity = {
          agentId: "main",
          sessionId: `hook-footer-${mode}`,
          sessionKey: `agent:main:hook-footer-${mode}`,
          env,
        };
        await replaceSessionEntry(identity, {
          sessionId: identity.sessionId,
          updatedAt: 1,
          lifecycleRevision: "rev-1",
        });
        const scope = { ...identity, storePath: openOpenClawAgentDatabase(identity).path };
        const persistedContent = [text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)];
        expect(
          appendTranscriptMessageSync(scope, {
            eventId: "hook-msg",
            message: cliAssistant(persistedContent, {
              idempotencyKey: "cli-assistant:hook-run",
              __openclaw: { runId: "hook-run" },
            }),
          }),
        ).toMatchObject({ ok: true });
        const displayPayload = [text("Caption."), managedImage];
        const mediaBySource = new Map([[normalizedLocalMedia, [managedImage]]]);
        const runRewrite = async () => {
          if (mode === "keyed") {
            return await rewriteByKey({
              scope,
              content: displayPayload,
              mediaBySource,
              managedMediaUrls: [localMediaPath],
              idempotencyKey: "cli-assistant:hook-run",
            });
          }
          if (mode === "indexed") {
            const generation = readSessionTranscriptWatermark(scope).generation;
            return await rewriteByTurn({
              scope,
              content: displayPayload,
              mediaBySource,
              afterSeq: 0,
              assistantMessageIndex: 1,
              expectedGeneration: generation,
              mediaUrls: [localMediaPath],
              rejectedMediaCount: 0,
            });
          }
          return await enrichAssistantTranscriptMediaForRun({
            scope,
            content: displayPayload,
            mediaBySource,
            mediaUrls: [localMediaPath],
            runId: "hook-run",
            expectedLifecycleRevision: "rev-1",
          });
        };

        await expect(runRewrite()).resolves.toMatchObject({ messageId: "hook-msg" });
        const afterFirst = loadTranscriptEventsSync(scope);
        const firstEvent = afterFirst.find((event) => isRecord(event) && event.id === "hook-msg");
        assert(isRecord(firstEvent) && isRecord(firstEvent.message));
        expect(firstEvent.message.content).toEqual(persistedContent);
        expect(firstEvent.message.openclawDisplayContent).toEqual([
          text("Caption.\n"),
          managedImage,
          text("FOOTER LINE"),
        ]);

        await expect(runRewrite()).resolves.toMatchObject({ messageId: "hook-msg" });
        expect(loadTranscriptEventsSync(scope)).toEqual(afterFirst);
      });
    },
  );

  it("preserves steered precedingInputAnswer and earlier assistantMessageIndex captions across rewrite and replay", async () => {
    await withOpenClawTestState({ label: "steered-occurrence-captions" }, async (state) => {
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        "base64",
      );
      const { mkdir, writeFile } = await import("node:fs/promises");
      const path = await import("node:path");
      await mkdir(state.workspaceDir, { recursive: true });
      const floorUrl = path.join(state.workspaceDir, "floor-plan.png");
      const exitUrl = path.join(state.workspaceDir, "exit-arrow.png");
      await writeFile(floorUrl, pngBytes);
      await writeFile(exitUrl, pngBytes);

      const steeredPrepared = await buildAssistantReplyContent({
        sessionKey: "agent:main:steered-occurrence",
        managedMediaLocalRoots: [state.workspaceDir],
        payloads: [
          setReplyPayloadMetadata(
            { text: "Floor plan.", mediaUrls: [floorUrl], trustedLocalMedia: true },
            { precedingInputAnswer: true, assistantMessageIndex: 1 },
          ),
          setReplyPayloadMetadata(
            { text: "The exit is on the left." },
            { assistantMessageIndex: 2 },
          ),
        ],
        targetAssistantMessageIndex: 2,
        preservePrecedingInputAnswers: true,
      });
      assert(steeredPrepared.persistedAssistantContent);
      const steeredFloorImage = steeredPrepared.persistedAssistantContent.find(
        (block) => block.type === "image",
      );
      assert(steeredFloorImage);
      const steeredMessage = cliAssistant([text("The exit is on the left.\n\nFOOTER LINE")]);
      const steeredRewritten = buildAssistantDisplayRewrite({
        message: steeredMessage,
        displayContent: steeredPrepared.persistedAssistantContent,
        mediaBySource: steeredPrepared.mediaBySource,
        preservedDeliveryCaptions: steeredPrepared.preservedDeliveryCaptions,
        managedMediaUrls: [floorUrl],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(steeredRewritten)).toEqual([
        text("The exit is on the left.\n\nFOOTER LINE"),
        text("Floor plan."),
        steeredFloorImage,
      ]);
      const steeredReplayed = buildAssistantDisplayRewrite({
        message: steeredRewritten,
        displayContent: steeredPrepared.persistedAssistantContent,
        mediaBySource: steeredPrepared.mediaBySource,
        preservedDeliveryCaptions: steeredPrepared.preservedDeliveryCaptions,
        managedMediaUrls: [floorUrl],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(steeredReplayed)).toEqual(
        readAssistantDisplayContent(steeredRewritten),
      );

      const collisionPrepared = await buildAssistantReplyContent({
        sessionKey: "agent:main:multi-occurrence-collision",
        managedMediaLocalRoots: [state.workspaceDir],
        payloads: [
          setReplyPayloadMetadata(
            { text: "Floor plan.", mediaUrls: [floorUrl], trustedLocalMedia: true },
            { assistantMessageIndex: 1 },
          ),
          setReplyPayloadMetadata(
            { text: "Floor plan.", mediaUrls: [exitUrl], trustedLocalMedia: true },
            { assistantMessageIndex: 2 },
          ),
        ],
        targetAssistantMessageIndex: 2,
      });
      assert(collisionPrepared.persistedAssistantContent);
      const collisionImages = collisionPrepared.persistedAssistantContent.filter(
        (block) => block.type === "image",
      );
      expect(collisionImages).toHaveLength(2);
      const collisionMessage = cliAssistant([
        text(`Floor plan.\n\nMEDIA:${exitUrl}\n\nFOOTER LINE`),
      ]);
      const collisionRewritten = buildAssistantDisplayRewrite({
        message: collisionMessage,
        displayContent: collisionPrepared.persistedAssistantContent,
        mediaBySource: collisionPrepared.mediaBySource,
        preservedDeliveryCaptions: collisionPrepared.preservedDeliveryCaptions,
        managedMediaUrls: [floorUrl, exitUrl],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(collisionRewritten)).toEqual([
        text("Floor plan.\n"),
        collisionImages[1],
        text("FOOTER LINE"),
        text("Floor plan."),
        collisionImages[0],
      ]);
      const collisionReplayed = buildAssistantDisplayRewrite({
        message: collisionRewritten,
        displayContent: collisionPrepared.persistedAssistantContent,
        mediaBySource: collisionPrepared.mediaBySource,
        preservedDeliveryCaptions: collisionPrepared.preservedDeliveryCaptions,
        managedMediaUrls: [floorUrl, exitUrl],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(collisionReplayed)).toEqual(
        readAssistantDisplayContent(collisionRewritten),
      );
    });
  });

  it("replaces a precedingInputAnswer caption cleanly when rewriting its own occurrence", async () => {
    await withOpenClawTestState({ label: "same-occurrence-caption" }, async (state) => {
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        "base64",
      );
      const { mkdir, writeFile } = await import("node:fs/promises");
      const path = await import("node:path");
      await mkdir(state.workspaceDir, { recursive: true });
      const floorUrl = path.join(state.workspaceDir, "floor-plan.png");
      await writeFile(floorUrl, pngBytes);

      const ownOccurrencePrepared = await buildAssistantReplyContent({
        sessionKey: "agent:main:own-occurrence",
        managedMediaLocalRoots: [state.workspaceDir],
        payloads: [
          setReplyPayloadMetadata(
            { text: "Floor plan.", mediaUrls: [floorUrl], trustedLocalMedia: true },
            { precedingInputAnswer: true, assistantMessageIndex: 1 },
          ),
        ],
        targetAssistantMessageIndex: 1,
      });
      assert(ownOccurrencePrepared.persistedAssistantContent);
      const ownImage = ownOccurrencePrepared.persistedAssistantContent.find(
        (block) => block.type === "image",
      );
      assert(ownImage);
      const ownRewritten = buildAssistantDisplayRewrite({
        message: cliAssistant([text(`Floor plan.\n\nMEDIA:${floorUrl}\n\nFOOTER LINE`)]),
        displayContent: ownOccurrencePrepared.persistedAssistantContent,
        mediaBySource: ownOccurrencePrepared.mediaBySource,
        preservedDeliveryCaptions: ownOccurrencePrepared.preservedDeliveryCaptions,
        managedMediaUrls: [floorUrl],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(ownRewritten)).toEqual([
        text("Floor plan.\n"),
        ownImage,
        text("FOOTER LINE"),
      ]);
    });
  });

  it.each([
    { label: "replacement", nextText: "Published caption" },
    { label: "redaction to empty", nextText: "" },
  ])(
    "honors reply_payload_sending caption $label without disclosing the saved draft caption across replay",
    async ({ nextText }) => {
      await withOpenClawTestState({ label: "reply-payload-sending-edit" }, async (state) => {
        const pngBytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        );
        const { mkdir, writeFile } = await import("node:fs/promises");
        const path = await import("node:path");
        const { runReplyPayloadSendingHook } =
          await import("../../auto-reply/reply/reply-payload-sending-hook.js");
        const { createHookRunnerWithRegistry } =
          await import("../../plugins/hooks.test-fixtures.js");
        await mkdir(state.workspaceDir, { recursive: true });
        const proofUrl = path.join(state.workspaceDir, "proof.png");
        await writeFile(proofUrl, pngBytes);

        const { runner } = createHookRunnerWithRegistry([
          {
            hookName: "reply_payload_sending",
            handler: (event: unknown) => {
              const payload =
                isRecord(event) && isRecord(event.payload) ? event.payload : undefined;
              return payload ? { payload: { ...payload, text: nextText } } : undefined;
            },
          },
        ]);
        const hookedPayload = await runReplyPayloadSendingHook(
          {
            payload: setReplyPayloadMetadata(
              {
                text: "Draft caption",
                mediaUrls: [proofUrl],
                trustedLocalMedia: true,
              },
              {
                assistantTranscriptOwned: true,
                assistantTranscriptIdempotencyKey: "cli:reply-hook",
              },
            ),
            kind: "final",
            channel: "webchat",
            sessionKey: "agent:main:reply-hook",
            context: { channelId: "webchat", sessionKey: "agent:main:reply-hook" },
          },
          runner,
        );
        assert(hookedPayload);
        const prepared = await buildAssistantReplyContent({
          sessionKey: "agent:main:reply-hook",
          managedMediaLocalRoots: [state.workspaceDir],
          payloads: [hookedPayload],
        });
        expect(prepared.deliveryCaptionEdited).toBe(true);
        assert(prepared.persistedAssistantContent);
        const image = prepared.persistedAssistantContent.find((block) => block.type === "image");
        assert(image);

        const savedDraft = cliAssistant([text(`Draft caption\n\nMEDIA:${proofUrl}`)]);
        const rewritten = buildAssistantDisplayRewrite({
          message: savedDraft,
          displayContent: prepared.persistedAssistantContent,
          mediaBySource: prepared.mediaBySource,
          preservedDeliveryCaptions: prepared.preservedDeliveryCaptions,
          deliveryCaptionEdited: prepared.deliveryCaptionEdited,
          managedMediaUrls: [proofUrl],
        });
        const expected = nextText ? [text(nextText), image] : [image];
        expect(readAssistantDisplayContent(rewritten)).toEqual(expected);
        expect(JSON.stringify(readAssistantDisplayContent(rewritten))).not.toContain(
          "Draft caption",
        );

        const replayed = buildAssistantDisplayRewrite({
          message: rewritten,
          displayContent: prepared.persistedAssistantContent,
          mediaBySource: prepared.mediaBySource,
          preservedDeliveryCaptions: prepared.preservedDeliveryCaptions,
          deliveryCaptionEdited: prepared.deliveryCaptionEdited,
          managedMediaUrls: [proofUrl],
        });
        expect(readAssistantDisplayContent(replayed)).toEqual(expected);
      });
    },
  );

  it.each([
    {
      label: "footer append",
      editedText: "Blue image card\n\nOrange image card\n\nHOOK FOOTER",
      expected: [
        text("Blue image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Orange image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
        text("HOOK FOOTER"),
      ],
    },
    {
      label: "prefix and footer wrap",
      editedText: "[Notice] Blue image card\n\nOrange image card\n\nHOOK FOOTER",
      expected: [
        text("[Notice] Blue image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Orange image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
        text("HOOK FOOTER"),
      ],
    },
    {
      label: "in-place edit of first heading plus footer",
      editedText: "Cyan image card\n\nOrange image card\n\nHOOK FOOTER",
      expected: [
        text("Cyan image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Orange image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
        text("HOOK FOOTER"),
      ],
      forbidden: "Blue image card",
    },
    {
      label: "in-place edit of second heading",
      editedText: "Blue image card\n\nAmber image card",
      expected: [
        text("Blue image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Amber image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
      ],
      forbidden: "Orange image card",
    },
    {
      label: "in-place edit of second heading plus blank-line footer",
      editedText: "Blue image card\n\nAmber image card\n\nHOOK FOOTER",
      expected: [
        text("Blue image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Amber image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
        text("HOOK FOOTER"),
      ],
      forbidden: "Orange image card",
    },
    {
      label: "in-place edit of second heading plus newline footer",
      editedText: "Blue image card\n\nAmber image card\nHOOK FOOTER",
      expected: [
        text("Blue image card"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        text("Amber image card"),
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
        text("HOOK FOOTER"),
      ],
      forbidden: "Orange image card",
    },
    {
      label: "complete replacement without disclosing replaced headings",
      editedText: "Published summary",
      expected: [
        text("Published summary"),
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
      ],
      forbidden: "Blue image card",
    },
    {
      label: "empty redaction",
      editedText: "",
      expected: [
        {
          type: "image",
          artifactId: "artifact_blue",
          url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
          alt: "blue.png",
          mimeType: "image/png",
        },
        {
          type: "image",
          artifactId: "artifact_orange",
          url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
          alt: "orange.png",
          mimeType: "image/png",
        },
      ],
      forbidden: "Blue image card",
    },
  ])(
    "preserves inline image heading placement after outbound caption edit ($label) across replay",
    ({ editedText, expected, forbidden }) => {
      const bluePath = "/tmp/blue.png";
      const orangePath = "/tmp/orange.png";
      const blueImage = {
        type: "image",
        artifactId: "artifact_blue",
        url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
        alt: "blue.png",
        mimeType: "image/png",
      };
      const orangeImage = {
        type: "image",
        artifactId: "artifact_orange",
        url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
        alt: "orange.png",
        mimeType: "image/png",
      };
      const mediaBySource = new Map([
        [bluePath, [blueImage]],
        [orangePath, [orangeImage]],
      ]);
      const message = cliAssistant([
        text(`Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\n\nMEDIA:${orangePath}`),
      ]);
      const displayContent = editedText
        ? [text(editedText), blueImage, orangeImage]
        : [blueImage, orangeImage];
      const rewritten = buildAssistantDisplayRewrite({
        message,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        managedMediaUrls: [bluePath, orangePath],
        retainOriginalText: true,
      });
      const display = readAssistantDisplayContent(rewritten);
      expect(display).toEqual(expected);
      if (forbidden) {
        expect(JSON.stringify(display)).not.toContain(forbidden);
      }
      const replayed = buildAssistantDisplayRewrite({
        message: rewritten,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        managedMediaUrls: [bluePath, orangePath],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(replayed)).toEqual(expected);
    },
  );

  it("places a duplicate inline PNG only once during edited slot reconstruction across replay", () => {
    const message = cliAssistant([
      text(`First view\n\nMEDIA:${localMediaPath}\n\nSecond view\n\nMEDIA:${localMediaPath}`),
    ]);
    const displayContent = [text("First view\n\nSecond view\n\nHOOK FOOTER"), managedImage];
    const expected = [text("First view"), managedImage, text("Second view"), text("HOOK FOOTER")];
    const rewritten = buildAssistantDisplayRewrite({
      message,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(rewritten)).toEqual(expected);
    const replayed = buildAssistantDisplayRewrite({
      message: rewritten,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(replayed)).toEqual(expected);
  });

  it.each([
    {
      label: "inline media block with separate saved footer block and outbound suffix",
      messageBlocks: [text(`Caption.\n\nMEDIA:${localMediaPath}`), text("FOOTER LINE")],
      editedText: "Caption.\n\nOUTBOUND NOTE",
      mediaBySource: singleMediaMap,
      expected: [text("Caption."), managedImage, text("OUTBOUND NOTE"), text("FOOTER LINE")],
    },
    {
      label: "separate attachment with separate saved footer block and outbound suffix",
      messageBlocks: [text("Caption."), text("FOOTER LINE")],
      editedText: "Caption.\n\nOUTBOUND NOTE",
      mediaBySource: toolMediaMap,
      expected: [text("Caption.\n\nOUTBOUND NOTE"), managedImage, text("FOOTER LINE")],
    },
    {
      label:
        "phased commentary and signed final with separate saved footer block and outbound suffix",
      messageBlocks: [
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text(
          `Caption.\n\nMEDIA:${localMediaPath}`,
          JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
        ),
        text("FOOTER LINE"),
      ],
      editedText: "Caption.\n\nOUTBOUND NOTE",
      mediaBySource: singleMediaMap,
      expected: [
        text("Checking files...", JSON.stringify({ v: 1, id: "c1", phase: "commentary" })),
        text("Caption.", JSON.stringify({ v: 1, phase: "final_answer" })),
        managedImage,
        text("OUTBOUND NOTE", JSON.stringify({ v: 1, phase: "final_answer" })),
        text("FOOTER LINE", JSON.stringify({ v: 1, phase: "final_answer" })),
      ],
    },
    {
      label:
        "replacement caption still hides replaced draft and does not leak separate saved block",
      messageBlocks: [text(`Draft caption\n\nMEDIA:${localMediaPath}`), text("FOOTER LINE")],
      editedText: "Published caption",
      mediaBySource: singleMediaMap,
      expected: [text("Published caption"), managedImage],
      forbidden: "Draft caption",
    },
  ])(
    "preserves separate saved hook text on additive outbound edits ($label) across replay",
    ({ messageBlocks, editedText, mediaBySource, expected, forbidden }) => {
      const message = cliAssistant(messageBlocks);
      const displayContent = [text(editedText), managedImage];
      const rewritten = buildAssistantDisplayRewrite({
        message,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      const display = readAssistantDisplayContent(rewritten);
      expect(display).toEqual(expected);
      if (forbidden) {
        expect(JSON.stringify(display)).not.toContain(forbidden);
      }
      const replayed = buildAssistantDisplayRewrite({
        message: rewritten,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(replayed)).toEqual(expected);
    },
  );

  it.each([
    {
      label: "write-hook footer inside saved MEDIA block plus outbound note",
      messageBlocks: [text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)],
      editedText: "Caption.\n\nOUTBOUND NOTE",
      deliveryCaptionEdit: {
        originalText: "Caption.",
        appendedSuffix: "\n\nOUTBOUND NOTE",
      },
      mediaBySource: singleMediaMap,
      expected: [text("Caption.\n"), managedImage, text("FOOTER LINE"), text("OUTBOUND NOTE")],
    },
    {
      label:
        "separate write-hook OK block preserved when outbound note is BOOK READY (inline media)",
      messageBlocks: [text(`Caption.\n\nMEDIA:${localMediaPath}`), text("OK")],
      editedText: "Caption.\n\nBOOK READY",
      deliveryCaptionEdit: {
        originalText: "Caption.",
        appendedSuffix: "\n\nBOOK READY",
      },
      mediaBySource: singleMediaMap,
      expected: [text("Caption.\n"), managedImage, text("OK"), text("BOOK READY")],
    },
    {
      label:
        "separate write-hook OK block preserved when outbound note is BOOK READY (separate attachment)",
      messageBlocks: [text("Caption."), text("OK")],
      editedText: "Caption.\n\nBOOK READY",
      deliveryCaptionEdit: {
        originalText: "Caption.",
        appendedSuffix: "\n\nBOOK READY",
      },
      mediaBySource: toolMediaMap,
      expected: [text("Caption."), managedImage, text("OK"), text("BOOK READY")],
    },
    {
      label: "duplicate inline PNG placed once under additive outbound footer",
      messageBlocks: [
        text(`First view\n\nMEDIA:${localMediaPath}\n\nSecond view\n\nMEDIA:${localMediaPath}`),
      ],
      editedText: "First view\n\nSecond view\n\nHOOK FOOTER",
      deliveryCaptionEdit: {
        originalText: "First view\n\nSecond view",
        appendedSuffix: "\n\nHOOK FOOTER",
      },
      mediaBySource: singleMediaMap,
      expected: [text("First view\n"), managedImage, text("Second view\n"), text("HOOK FOOTER")],
    },
    {
      label: "replacement caption still suppresses write-hook footer inside saved block",
      messageBlocks: [text(`Draft caption\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)],
      editedText: "Published caption",
      deliveryCaptionEdit: {
        originalText: "Draft caption",
      },
      mediaBySource: singleMediaMap,
      expected: [text("Published caption"), managedImage],
      forbidden: "FOOTER LINE",
    },
  ])(
    "preserves saved write-hook edits on additive outbound edits with deliveryCaptionEdit ($label) across replay",
    ({ messageBlocks, editedText, deliveryCaptionEdit, mediaBySource, expected, forbidden }) => {
      const message = cliAssistant(messageBlocks);
      const displayContent = [text(editedText), managedImage];
      const rewritten = buildAssistantDisplayRewrite({
        message,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        deliveryCaptionEdit,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      const display = readAssistantDisplayContent(rewritten);
      expect(display).toEqual(expected);
      if (forbidden) {
        expect(JSON.stringify(display)).not.toContain(forbidden);
      }
      const replayed = buildAssistantDisplayRewrite({
        message: rewritten,
        displayContent,
        mediaBySource,
        deliveryCaptionEdited: true,
        deliveryCaptionEdit,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(replayed)).toEqual(expected);
    },
  );

  it("keeps single-newline outbound footer after the second image when its two-line heading shrinks to one line across replay", () => {
    const bluePath = "/tmp/blue.png";
    const orangePath = "/tmp/orange.png";
    const blueImage = {
      type: "image",
      artifactId: "artifact_blue",
      url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
      alt: "blue.png",
      mimeType: "image/png",
    };
    const orangeImage = {
      type: "image",
      artifactId: "artifact_orange",
      url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
      alt: "orange.png",
      mimeType: "image/png",
    };
    const mediaBySource = new Map([
      [bluePath, [blueImage]],
      [orangePath, [orangeImage]],
    ]);
    const message = cliAssistant([
      text(
        `Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\nRoute map\n\nMEDIA:${orangePath}`,
      ),
    ]);
    const displayContent = [
      text("Blue image card\n\nAmber image card\nHOOK FOOTER"),
      blueImage,
      orangeImage,
    ];
    const deliveryCaptionEdit = {
      originalText: "Blue image card\n\nOrange image card\nRoute map",
      appendedSuffix: "\nHOOK FOOTER",
    };
    const expected = [
      text("Blue image card"),
      blueImage,
      text("Amber image card"),
      orangeImage,
      text("HOOK FOOTER"),
    ];
    const rewritten = buildAssistantDisplayRewrite({
      message,
      displayContent,
      mediaBySource,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      managedMediaUrls: [bluePath, orangePath],
      retainOriginalText: true,
    });
    const display = readAssistantDisplayContent(rewritten);
    expect(display).toEqual(expected);
    expect(JSON.stringify(display)).not.toContain("Orange image card");
    expect(JSON.stringify(display)).not.toContain("Route map");
    const replayed = buildAssistantDisplayRewrite({
      message: rewritten,
      displayContent,
      mediaBySource,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      managedMediaUrls: [bluePath, orangePath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(replayed)).toEqual(expected);
  });

  it("restores normalized responsePrefix space and newline-separated responseUsageLine on additive outbound edits across replay", () => {
    const message = cliAssistant([text(`Caption.\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]);
    const usageLine = "Usage: 12 in / 3 out";
    const originalText = `Note Caption.\n${usageLine}`;
    const displayContent = [text(`${originalText}\n\nOUTBOUND NOTE`), managedImage];
    const deliveryCaptionEdit = {
      originalText,
      appendedSuffix: "\n\nOUTBOUND NOTE",
    };
    const expected = [
      text("Note Caption.\n"),
      managedImage,
      text(`FOOTER LINE\n${usageLine}`),
      text("OUTBOUND NOTE"),
    ];
    const rewritten = buildAssistantDisplayRewrite({
      message,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      responsePrefix: "Note",
      responseUsageLine: usageLine,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(rewritten)).toEqual(expected);
    const replayed = buildAssistantDisplayRewrite({
      message: rewritten,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      responsePrefix: "Note",
      responseUsageLine: usageLine,
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(replayed)).toEqual(expected);
  });

  it("does not falsely prepend unspaced responsePrefix when original caption starts with a longer word on additive outbound edits", () => {
    const message = cliAssistant([text(`Notebook ready.\n\nMEDIA:${localMediaPath}`)]);
    const displayContent = [text("Notebook ready.\n\nOUTBOUND NOTE"), managedImage];
    const deliveryCaptionEdit = {
      originalText: "Notebook ready.",
      appendedSuffix: "\n\nOUTBOUND NOTE",
    };
    const expected = [text("Notebook ready.\n"), managedImage, text("OUTBOUND NOTE")];
    const rewritten = buildAssistantDisplayRewrite({
      message,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      responsePrefix: "Note",
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(rewritten)).toEqual(expected);
    const replayed = buildAssistantDisplayRewrite({
      message: rewritten,
      displayContent,
      mediaBySource: singleMediaMap,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      responsePrefix: "Note",
      managedMediaUrls: [localMediaPath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(replayed)).toEqual(expected);
  });

  it.each([
    {
      label: "punctuation suffix appended to Draft keeps saved FOOTER LINE",
      editedText: "Draft!",
      deliveryCaptionEdit: {
        originalText: "Draft",
        appendedSuffix: "!",
      },
      expected: [text("Draft!\n"), managedImage, text("FOOTER LINE")],
    },
    {
      label: "punctuation bracket wrap around Draft keeps saved FOOTER LINE",
      editedText: "[Draft]",
      deliveryCaptionEdit: {
        originalText: "Draft",
        prependedPrefix: "[",
        appendedSuffix: "]",
      },
      expected: [text("[Draft]\n"), managedImage, text("FOOTER LINE")],
    },
  ])(
    "preserves saved write-hook footer when outbound hook appends inline punctuation ($label) across replay",
    ({ editedText, deliveryCaptionEdit, expected }) => {
      const message = cliAssistant([text(`Draft\n\nMEDIA:${localMediaPath}\n\nFOOTER LINE`)]);
      const displayContent = [text(editedText), managedImage];
      const rewritten = buildAssistantDisplayRewrite({
        message,
        displayContent,
        mediaBySource: singleMediaMap,
        deliveryCaptionEdited: true,
        deliveryCaptionEdit,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(rewritten)).toEqual(expected);
      const replayed = buildAssistantDisplayRewrite({
        message: rewritten,
        displayContent,
        mediaBySource: singleMediaMap,
        deliveryCaptionEdited: true,
        deliveryCaptionEdit,
        managedMediaUrls: [localMediaPath],
        retainOriginalText: true,
      });
      expect(readAssistantDisplayContent(replayed)).toEqual(expected);
    },
  );

  it("keeps an edited post-image paragraph below the second image when a later hook appends a footer across replay", () => {
    const bluePath = "/tmp/blue.png";
    const orangePath = "/tmp/orange.png";
    const blueImage = {
      type: "image",
      artifactId: "artifact_blue",
      url: "/api/chat/media/outgoing/agent%3Amain/blue/full",
      alt: "blue.png",
      mimeType: "image/png",
    };
    const orangeImage = {
      type: "image",
      artifactId: "artifact_orange",
      url: "/api/chat/media/outgoing/agent%3Amain/orange/full",
      alt: "orange.png",
      mimeType: "image/png",
    };
    const mediaBySource = new Map([
      [bluePath, [blueImage]],
      [orangePath, [orangeImage]],
    ]);
    const message = cliAssistant([
      text(
        `Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\n\nMEDIA:${orangePath}\n\nOriginal closing paragraph.`,
      ),
    ]);
    const displayContent = [
      text("Blue image card\n\nAmber image card\n\nUpdated closing paragraph.\n\nHOOK FOOTER"),
      blueImage,
      orangeImage,
    ];
    const deliveryCaptionEdit = {
      originalText: "Blue image card\n\nOrange image card\n\nOriginal closing paragraph.",
      appendedSuffix: "\n\nHOOK FOOTER",
    };
    const expected = [
      text("Blue image card"),
      blueImage,
      text("Amber image card"),
      orangeImage,
      text("Updated closing paragraph.\n\nHOOK FOOTER"),
    ];
    const rewritten = buildAssistantDisplayRewrite({
      message,
      displayContent,
      mediaBySource,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      managedMediaUrls: [bluePath, orangePath],
      retainOriginalText: true,
    });
    const display = readAssistantDisplayContent(rewritten);
    expect(display).toEqual(expected);
    expect(JSON.stringify(display)).not.toContain("Orange image card");
    expect(JSON.stringify(display)).not.toContain("Original closing paragraph.");
    const replayed = buildAssistantDisplayRewrite({
      message: rewritten,
      displayContent,
      mediaBySource,
      deliveryCaptionEdited: true,
      deliveryCaptionEdit,
      managedMediaUrls: [bluePath, orangePath],
      retainOriginalText: true,
    });
    expect(readAssistantDisplayContent(replayed)).toEqual(expected);
  });
});
