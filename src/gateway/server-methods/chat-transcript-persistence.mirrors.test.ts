import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessageSync,
  loadSessionEntry,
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
import { createGatewayMetadataCloseFixture } from "../server-close.metadata.test-support.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import {
  buildAssistantDisplayRewrite,
  publishAssistantTranscriptRewrite,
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

it.each([
  "current",
  "revoked",
  "unguarded",
  "empty",
  "storePath",
  "sessionKey",
  "sessionId",
] as const)(
  "guards direct transcript activity writes (%s)",
  withFixture(async ({ scope }, kind: string) => {
    const before = loadSessionEntry(scope)?.updatedAt;
    assert(before !== undefined);
    let current = true;
    const write = publishAssistantTranscriptRewrite({
      scope: ["storePath", "sessionKey", "sessionId"].includes(kind)
        ? { ...scope, [kind]: "" }
        : scope,
      rewritten: kind === "empty" ? [] : [{ messageId: "selected" }],
      assertCurrent:
        kind === "unguarded"
          ? undefined
          : () => {
              if (!current) {
                throw new Error("access withdrawn");
              }
            },
    });
    if (kind === "revoked") {
      current = false;
      await expect(write).rejects.toThrow("access withdrawn");
    } else if (kind === "sessionKey" || kind === "sessionId") {
      await expect(write).rejects.toThrow(/without a session/u);
    } else {
      await write;
    }
    const after = loadSessionEntry(scope)?.updatedAt;
    if (kind === "current" || kind === "unguarded") {
      expect(after).toBeGreaterThan(before);
    } else {
      expect(after).toBe(before);
    }
  }),
);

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
