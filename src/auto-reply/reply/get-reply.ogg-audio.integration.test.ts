import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { attachRuntimePromptMediaFacts } from "../../media/media-facts.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { getReplyFromConfig } from "./get-reply.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
});

const page = Buffer.alloc(27);
page.write("OggS");
page[5] = 2;
page[26] = 1;
const voiceNote = Buffer.concat([
  page,
  Buffer.from([19]),
  Buffer.from("OpusHead"),
  Buffer.from([1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]),
  Buffer.from("synthetic note ".repeat(200)),
]);
const recording = `data:audio/ogg;base64,${voiceNote.toString("base64")}`;

type Options = {
  forwarded?: boolean;
  directUpload?: boolean;
  restoredMixed?: boolean;
  ogg?: boolean;
  /** The chat's default model; a different one is then chosen with /model. */
  start?: "other";
  turns?: string[];
  /** The first model rejects the request, so the turn falls back to this input. */
  fallbackInput?: ("text" | "audio")[];
  bytes?: Buffer;
  source?: "quote";
  quoteFirst?: boolean;
  audio?: {
    enabled?: boolean;
    scope?: {
      default?: "deny";
      rules?: Array<{ action: "deny"; match: { channel: string } }>;
    };
  };
  clip?: Buffer;
  clipFirst?: boolean;
};

async function requestsFor(options: Options): Promise<string[]> {
  return await withOpenClawTestState(
    {
      label: "ogg-audio",
      env: { OPENCLAW_ALLOW_SLOW_REPLY_TESTS: "1", OPENCLAW_TEST_FAST: undefined },
    },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      const requests: string[] = [];
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, reply) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              requests.push(`${request.url}\n${Buffer.concat(chunks).toString("utf8")}`);
              if (options.fallbackInput && request.url?.startsWith("/hears/")) {
                reply.writeHead(401, { "content-type": "application/json" });
                reply.end(JSON.stringify({ error: { message: "invalid api key" } }));
                return;
              }
              const { response } = providerResponse({
                api: "openai-responses",
                model: "voice",
                id: `resp_${requests.length}`,
                messageId: `msg_${requests.length}`,
                text: "ok",
                calls: [],
              });
              reply.writeHead(200, { "content-type": "text/event-stream" });
              void response.text().then((body) => reply.end(body));
            });
          }),
      });
      try {
        const address = server.listener.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        const provider = (id: string, input: ("text" | "audio")[], ogg?: boolean) => ({
          baseUrl: `http://${address.address}:${address.port}/${id}/v1`,
          apiKey: "synthetic-key",
          agentRuntime: { id: "openclaw" },
          api: "openai-responses" as const,
          models: [
            {
              id: "voice",
              name: id,
              api: "openai-responses" as const,
              reasoning: false,
              input,
              contextWindow: 128_000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              ...(ogg ? { mediaInput: { audio: { ogg } } } : {}),
            },
          ],
        });
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: {
                primary: `${options.start ?? "hears"}/voice`,
                ...(options.fallbackInput ? { fallbacks: ["other/voice"] } : {}),
              },
              models: { "hears/voice": {}, "other/voice": {} },
            },
          },
          models: {
            providers: {
              hears: provider("hears", ["text", "audio"], options.ogg),
              other: provider("other", options.fallbackInput ?? ["text", "audio"]),
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: {
            deny: ["*"],
            media: {
              ...(options.audio ? { audio: options.audio } : {}),
              models: [
                {
                  type: "cli",
                  command: "sh",
                  args: ["-c", 'printf "spoken words"'],
                  capabilities: ["audio"],
                },
              ],
            },
          },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const inbound = path.join(state.stateDir, "media", "inbound");
        await fs.mkdir(inbound, { recursive: true });
        const file = path.join(inbound, "note.ogg");
        await fs.writeFile(file, options.bytes ?? voiceNote);
        const send = async (text: string, id: string, media: object[] = []) =>
          await getReplyFromConfig(
            {
              Body: text,
              RawBody: text,
              CommandBody: text,
              From: "telegram:123",
              To: "telegram:123",
              ...(options.forwarded
                ? { ForwardedFrom: "Fixture sender", ForwardedFromId: "456" }
                : {}),
              Provider: "telegram",
              Surface: "telegram",
              OriginatingChannel: "telegram",
              OriginatingTo: "telegram:123",
              SenderId: "123",
              ChatType: "direct",
              CommandAuthorized: true,
              MessageSid: id,
              SessionKey: "agent:main:telegram:123",
              media,
            },
            {},
            cfg,
          );
        if (options.start) {
          await send("/model hears/voice", "model");
        }
        const note = {
          path: file,
          contentType: "audio/ogg",
          kind: "audio",
          source: options.source,
          ...(options.directUpload ? { directUpload: true } : {}),
          // The Gateway marks stored uploads like this for image handling.
          hydrationSuppressed: true,
        };
        const clips: object[] = [];
        if (options.clip) {
          const clip = path.join(inbound, "clip.wav");
          await fs.writeFile(clip, options.clip);
          clips.push({ path: clip, contentType: "audio/wav", kind: "audio", nativeAudio: true });
        }
        for (const [index, text] of (options.turns ?? ["listen to this"]).entries()) {
          const early = options.clipFirst ? [clips, [note]] : [[note, ...clips]];
          if (options.restoredMixed !== undefined) {
            const { buildPersistedUserTurnMessage } =
              await import("../../sessions/user-turn-transcript.js");
            const { buildPersistedUserTurnMediaInputsFromFields: restore } =
              await import("../../sessions/user-turn-transcript.message.js");
            const prior = buildPersistedUserTurnMessage({
              text: "old",
              media: [{ ...note, kind: "audio" as const }],
            });
            if (options.restoredMixed) {
              Reflect.deleteProperty(prior["__openclaw"]!, "mediaSourceRecorded");
            }
            const restored = restore(prior);
            expect(restored).toHaveLength(1);
            await send(text, String(index), [
              ...restored,
              { kind: "video", contentType: "video/mp4", url: "media://inbound/fresh.mp4" },
            ]);
          } else if (options.quoteFirst !== undefined) {
            const quotedPath = path.join(inbound, "quoted.ogg");
            await fs.writeFile(quotedPath, Buffer.concat([voiceNote, Buffer.from("quoted")]));
            const quoted = {
              ...note,
              directUpload: undefined,
              path: quotedPath,
              source: "quote",
              ...(options.forwarded ? { forwardedMedia: true } : {}),
            };
            await send(text, String(index), options.quoteFirst ? [quoted, note] : [note, quoted]);
          } else {
            await send(text, String(index), early[index] ?? []);
          }
          await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index), 30_000);
        }
        return requests;
      } finally {
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );
}

const heard = (request: string) => request.split(recording).length - 1;
const read = (request: string) => request.split("spoken words").length - 1;

it("sends a voice note as text until the model is allowed to hear it", async () => {
  const [request] = await requestsFor({});
  expect([heard(request!), read(request!)]).toEqual([0, 1]);
});

it("sends the recording and its words, then only the words", async () => {
  const requests = await requestsFor({ ogg: true, turns: ["listen to this", "thanks"] });
  expect(requests.map((request) => [heard(request), read(request)])).toEqual([
    [1, 1],
    [0, 1],
  ]);
});

it("sends only the recording when transcription is off", async () => {
  const [request] = await requestsFor({ ogg: true, audio: { enabled: false } });
  expect([heard(request!), read(request!)]).toEqual([1, 0]);
});

it("uses the model chosen for the chat", async () => {
  const requests = await requestsFor({ ogg: true, start: "other", turns: ["listen to this"] });
  expect(requests.at(-1)!.startsWith("/hears/")).toBe(true);
  expect(heard(requests.at(-1)!)).toBe(1);
});

it.each([["text"], ["text", "audio"]] as const)(
  "sends only the words when the turn falls back to a model without the setting (%s)",
  async (...input) => {
    const requests = await requestsFor({ ogg: true, fallbackInput: [...input] });
    const fallback = requests.findLast((request) => request.startsWith("/other/"))!;
    expect(fallback).not.toContain("audio/ogg;base64");
    expect(read(fallback)).toBe(1);
  },
);

it.each([
  { reason: "the file is not Ogg", bytes: Buffer.alloc(4096, 0x7f) },
  { reason: "the note was quoted", source: "quote" as const },
  { reason: "audio is denied for the chat", audio: { scope: { default: "deny" as const } } },
  {
    reason: "audio is denied for another channel",
    audio: { scope: { rules: [{ action: "deny" as const, match: { channel: "webchat" } }] } },
  },
])("does not send the recording when $reason", async ({ reason: _reason, ...options }) => {
  const [request] = await requestsFor({ ogg: true, ...options });
  expect(request).not.toContain("audio/ogg;base64");
});

it.each([false, true])(
  "leaves the size limit to recordings the model already accepts (earlier turn: %s)",
  async (clipFirst) => {
    const megabytes = (count: number, header: Buffer) =>
      Buffer.concat([header, Buffer.alloc(count * 1024 * 1024 - header.length)]);
    const wavHeader = Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1");
    const requests = await requestsFor({
      ogg: true,
      bytes: megabytes(8, voiceNote),
      clip: megabytes(9, wavHeader),
      clipFirst,
      ...(clipFirst ? { turns: ["keep this", "and this"] } : {}),
    });
    const request = requests.at(-1);
    expect(request).toContain(wavHeader.toString("base64").slice(0, 20));
    expect(request).not.toContain("audio/ogg;base64");
  },
);

it.each([false, true])(
  "keeps a note with its message when another message reaches the model with it (shared URI: %s)",
  async (shared) => {
    await withOpenClawTestState({ label: "ogg-batch" }, async (state) => {
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
      const note = (text: string) => ({
        role: "user" as const,
        content: text,
        timestamp: 1,
        __openclaw: {
          media: [{ url: "media://inbound/note.ogg", contentType: "audio/ogg", kind: "audio" }],
        },
      });
      const current = note("new");
      const correction = shared
        ? note("another input sharing this URI")
        : { role: "user" as const, content: "and a correction", timestamp: 2 };
      const admitted = { runtimeMessage: current, transcriptMessage: current };
      const { messages } = await materializeProviderContext({
        context: {
          messages: [
            note("answered"),
            makeAssistantMessageFixture({ content: [{ type: "text", text: "Done." }] }),
            current,
            correction,
          ],
        },
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        admittedInputs: [admitted],
      });
      const audio = messages.map(
        ({ content }) =>
          Array.isArray(content) &&
          content.some((block: { type: string }) => block.type === "audio"),
      );
      expect(audio).toEqual([false, false, true, false]);
    });
  },
);

for (const scenario of ["unanswered history", "tool continuation", "steered with image"]) {
  it(`forwards only admitted notes: ${scenario}`, async () => {
    await withOpenClawTestState({ label: "ogg-turn" }, async (state) => {
      const inbound = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      await fs.writeFile(path.join(inbound, "note.ogg"), voiceNote);
      const note = {
        role: "user" as const,
        content: "spoken words",
        timestamp: 1,
        __openclaw: {
          media: [
            {
              url: "media://inbound/note.ogg",
              contentType: "audio/ogg",
              kind: "audio",
              transcribed: true,
            },
          ],
        },
      };
      const next = { role: "user" as const, content: "next", timestamp: 2 };
      const admitted = scenario === "unanswered history" ? next : note;
      if (scenario === "steered with image") {
        attachRuntimePromptMediaFacts(note, [
          { kind: "image", url: "media://inbound/image.png", hydrationSuppressed: true },
        ]);
      }
      const continuation = makeAssistantMessageFixture({
        content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
      });
      const result = await materializeProviderContext({
        context: {
          messages:
            scenario === "tool continuation"
              ? [
                  note,
                  continuation,
                  {
                    role: "toolResult",
                    toolCallId: "call",
                    toolName: "read",
                    content: [{ type: "text", text: "ok" }],
                    isError: false,
                    timestamp: 3,
                  },
                ]
              : [note, next],
        },
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        admittedInputs: [{ runtimeMessage: admitted, transcriptMessage: admitted }],
      });
      const audio = result.messages.flatMap((m) =>
        Array.isArray(m.content) ? m.content.filter((b) => b.type === "audio") : [],
      );
      expect(audio).toHaveLength(scenario === "unanswered history" ? 0 : 1);
    });
  });
}

it.each(["escaped caption", "blocked image"])(
  "retains the admitted note after %s",
  async (mode) => {
    const { normalizeMessagesForLlmBoundary } =
      await import("../../agents/embedded-agent-runner/run/attempt-llm-boundary.js");
    const { convertToLlmWithBlockImages } = await import("../../agents/sessions/messages.js");
    await withOpenClawTestState({ label: "ogg-conversion" }, async (state) => {
      const dir = path.join(state.stateDir, "media", "inbound");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "note.ogg"), voiceNote);
      const marker = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";
      const note = {
        role: "user" as const,
        timestamp: 1,
        content: mode === "escaped caption" ? marker : "caption",
        __openclaw: {
          media: [{ url: "media://inbound/note.ogg", kind: "audio", contentType: "audio/ogg" }],
        },
      };
      if (mode === "blocked image") {
        attachRuntimePromptMediaFacts(note, [{ kind: "image", url: "media://inbound/photo.png" }]);
      }
      const inputs = [{ runtimeMessage: note, transcriptMessage: note }];
      const normalized = normalizeMessagesForLlmBoundary([note], {
        includeTimestamp: false,
        sessionVersion: 4,
        userTranscriptContexts: inputs,
      });
      const messages = convertToLlmWithBlockImages(normalized, mode === "blocked image");
      expect(messages[0]).not.toBe(note);
      const stored = JSON.stringify(messages);
      expect(stored).not.toContain(marker);
      if (mode === "blocked image") {
        expect(stored).toContain("Image reading is disabled.");
      }
      const send = (active: typeof messages) =>
        materializeProviderContext({
          context: { messages: active },
          workspaceDir: state.stateDir,
          supportsNativeAudio: true,
          sendOggVoiceNotes: true,
          admittedInputs: inputs,
        });
      expect(JSON.stringify((await send(messages)).messages)).toContain(
        voiceNote.toString("base64"),
      );
      expect(JSON.stringify((await send(JSON.parse(stored))).messages)).not.toContain(
        voiceNote.toString("base64"),
      );
    });
  },
);

it("limits Ogg to the originally authorized and still opted-in destination", async () => {
  const { mayReceiveOggVoiceNotes } = await import("../../agents/model-input.js");
  const endpoint = "http://127.0.0.1:18001/v1";
  const other = "http://127.0.0.1:18002/v1";
  const config = (baseUrl: string, ogg: boolean): OpenClawConfig => ({
    models: {
      providers: {
        hears: {
          baseUrl,
          api: "openai-responses",
          models: [
            {
              id: "voice",
              name: "voice",
              input: ["text", "audio"],
              reasoning: false,
              maxTokens: 1024,
              contextWindow: 32000,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              mediaInput: { audio: { ogg } },
            },
          ],
        },
      },
    },
  });
  const allowed = (baseUrl: string, transportConfig: OpenClawConfig) => {
    const params = {
      provider: "hears",
      modelId: "voice",
      api: "openai-responses",
      cfg: config(endpoint, true),
      baseUrl,
      transportConfig,
    };
    return mayReceiveOggVoiceNotes(params);
  };
  expect(allowed(endpoint, config(endpoint, true))).toBe(true);
  expect(allowed(other, config(other, false))).toBe(false);
  expect(allowed(other, config(other, true))).toBe(false);
  expect(allowed(endpoint, config(endpoint, false))).toBe(false);
});

it("keeps a restored queued Chat upload transcript-only alongside a fresh note", async () => {
  const { queuedChatInputAdmission } = await import("../../gateway/queued-chat-input-admission.js");
  const { createGatewayChatUserTurnController } =
    await import("../../gateway/server-methods/chat-user-turn-recorder.js");
  const { buildPersistedUserTurnMessage } = await import("../../sessions/user-turn-transcript.js");
  await withOpenClawTestState({ label: "queued-ogg" }, async (state) => {
    const dir = path.join(state.stateDir, "media", "inbound");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "note.ogg"), voiceNote);
    const makeNote = (text: string, name = "note.ogg") =>
      buildPersistedUserTurnMessage({
        text,
        media: [
          {
            url: `media://inbound/${name}`,
            kind: "audio",
            contentType: "audio/ogg",
            transcribed: true,
          },
        ],
      });
    const old = makeNote("old transcript");
    const fresh = makeNote("fresh transcript");
    const target = {
      agentId: "main",
      sessionId: "queued",
      storePath: state.stateDir,
      sessionKey: "agent:main:main",
      inputId: "input",
      runId: "queued",
      requestHash: "restore",
      message: old,
    };
    const { prepareChatAdmission } =
      await import("../../gateway/server-methods/chat-send-admission.test-support.js");
    const { createGatewayRequestContext } = await import("../../gateway/server-request-context.js");
    const { makeContextParams } =
      await import("../../gateway/server-request-context.test-support.js");
    setRuntimeConfigSnapshot({});
    const context = createGatewayRequestContext(makeContextParams());
    const create = async (idempotencyKey: string) => {
      const { request, session } = await prepareChatAdmission({
        context,
        client: null,
        params: { sessionKey: target.sessionKey, message: "voice", idempotencyKey },
      });
      try {
        return createGatewayChatUserTurnController({
          client: null,
          admission: {
            activeRunAbort: { controller: new AbortController() },
            originatingRoute: { originatingChannel: "webchat", explicitDeliverRoute: false },
          } as Parameters<typeof createGatewayChatUserTurnController>[0]["admission"],
          request,
          session,
          startedAt: 1,
          warn: () => {},
        }).recorder;
      } finally {
        session.releaseSessionStorage?.();
      }
    };
    const recovered = await queuedChatInputAdmission.run(
      { target, requestFingerprint: "restore" },
      () => create("queued"),
    );
    const current = await create("fresh");
    expect(await recovered.resolveMessage()).toMatchObject({ content: old.content });
    const result = await materializeProviderContext({
      context: { messages: [old, fresh] },
      workspaceDir: state.stateDir,
      supportsNativeAudio: true,
      sendOggVoiceNotes: true,
      admittedInputs: [
        { runtimeMessage: old, transcriptMessage: old, recorder: recovered },
        { runtimeMessage: fresh, transcriptMessage: fresh, recorder: current },
      ],
    });
    expect(JSON.stringify(result.messages[0])).toContain("old transcript");
    expect(
      result.messages.map((message) =>
        JSON.stringify(message).includes(voiceNote.toString("base64")),
      ),
    ).toEqual([false, true]);

    const { createQueueTestRun } = await import("./queue.test-helpers.js");
    const { createCollectUserTurnTranscriptRecorder } = await import("./queue/envelope.js");
    const freshBytes = Buffer.from(voiceNote);
    freshBytes[freshBytes.length - 1] = 42;
    await fs.writeFile(path.join(dir, "fresh.ogg"), freshBytes);
    const entries = [
      recovered,
      { ...current, resolveMessage: async () => makeNote("fresh transcript", "fresh.ogg") },
    ].map((recorder, index) =>
      createQueueTestRun(
        {
          prompt: index ? "fresh transcript" : "old transcript",
          messageId: String(index),
          userTurnTranscriptRecorder: recorder,
        },
        { sessionId: target.sessionId, sessionKey: target.sessionKey },
      ),
    );
    for (const pair of [entries, entries.toReversed()]) {
      const recorder = createCollectUserTurnTranscriptRecorder(pair)!;
      const message = (await recorder.resolveMessage())!;
      const combined = await materializeProviderContext({
        context: { messages: [message] },
        workspaceDir: state.stateDir,
        supportsNativeAudio: true,
        sendOggVoiceNotes: true,
        admittedInputs: [{ runtimeMessage: message, transcriptMessage: message, recorder }],
      });
      const body = JSON.stringify(combined.messages);
      expect(body).not.toContain(voiceNote.toString("base64"));
      expect(body).toContain(freshBytes.toString("base64"));
      expect(body).toContain("old transcript");
      expect(body).toContain("fresh transcript");
    }
  });
});

it("keeps sandbox-staged Ogg transcript-only when the Gateway copy still exists", async () => {
  await withOpenClawTestState({ label: "sandbox-ogg" }, async (state) => {
    const dir = path.join(state.stateDir, "media", "inbound");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "note.ogg"), voiceNote);
    const note = {
      role: "user" as const,
      content: "spoken words",
      timestamp: 1,
      __openclaw: {
        media: [
          {
            path: path.join(state.workspaceDir, "media", "note.ogg"),
            workspaceDir: state.workspaceDir,
            url: "media://inbound/note.ogg",
            kind: "audio",
            contentType: "audio/ogg",
            transcribed: true,
          },
        ],
      },
    };
    const result = await materializeProviderContext({
      context: { messages: [note] },
      workspaceDir: state.workspaceDir,
      supportsNativeAudio: true,
      sendOggVoiceNotes: true,
      admittedInputs: [{ runtimeMessage: note, transcriptMessage: note }],
    });
    expect(JSON.stringify(result.messages)).toContain("spoken words");
    expect(JSON.stringify(result.messages)).not.toContain(voiceNote.toString("base64"));
  });
});

it.each([true, false])(
  "keeps only directly uploaded audio with a quoted note (first: %s)",
  async (quoteFirst) => {
    const [request] = await requestsFor({ ogg: true, quoteFirst });
    expect(request).not.toContain(
      Buffer.concat([voiceNote, Buffer.from("quoted")]).toString("base64"),
    );
    expect(heard(request!)).toBe(1);
  },
);

it.each([false, true])(
  "mixed wire: original audio only with confirmed provenance (legacy: %s)",
  async (restoredMixed) => {
    const [request] = await requestsFor({ ogg: true, restoredMixed });
    expect(read(request!)).toBe(1);
    expect(heard(request!)).toBe(restoredMixed ? 0 : 1);
  },
);

it.each([false, true])(
  "checks Telegram original audio eligibility (forwarded: %s)",
  async (forwarded) => {
    const [request] = await requestsFor({ ogg: true, forwarded });
    expect(read(request!)).toBe(1);
    expect(heard(request!)).toBe(forwarded ? 0 : 1);
  },
);

it.each(
  [true, false].flatMap((quoteFirst) =>
    [true, false].map((directUpload) => ({ quoteFirst, directUpload })),
  ),
)(
  "checks each recording in a forwarded batch (forward first: $quoteFirst, direct evidence: $directUpload)",
  async ({ quoteFirst, directUpload }) => {
    const [request] = await requestsFor({ ogg: true, forwarded: true, quoteFirst, directUpload });
    expect(request).not.toContain(
      Buffer.concat([voiceNote, Buffer.from("quoted")]).toString("base64"),
    );
    expect(heard(request!)).toBe(directUpload ? 1 : 0);
  },
);
